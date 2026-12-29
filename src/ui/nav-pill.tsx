// Rex's back/forward capsule (Settings' title bar): a 35 pt pill in the
// search field's colours, two 29 pt circles inside it, each lit on hover.
// The circles sit the same 2 pt in from the capsule's edge all round, and
// 2 pt apart, so the lit one nests in it. A half with nowhere to go keeps
// its place and dims its chevron.

import { platform, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { glassControl, glassOn } from "./glass";
import { Icon } from "./icon";
import type { IconName } from "./icons";
import { colorTransition } from "./tokens";
import { tooltip } from "./tooltip";

function Half(props: { icon: IconName; label: string; disabled: boolean; onPress: () => void; side: "l" | "r"; testID?: string }) {
  // Each half lights a circle of its own when hovered or pressed, inset in
  // the capsule, as Rex's.
  return (
    <BaseButton
        testID={props.testID}
        accessibilityLabel={props.label}
        tooltip={props.disabled ? undefined : tooltip(props.label)}
        disabled={props.disabled}
        onPress={props.onPress}
        class={`w-[29px] h-[29px] rounded-full items-center justify-center ${props.disabled ? "" : "hover:bg-segment-selected active:bg-segment-track"}`}
        style={colorTransition()}
      >
        <Icon name={props.icon} size={15} strokeWidth={2} tone={props.disabled ? "nav-pill-icon-disabled" : "nav-pill-icon"} />
      </BaseButton>
  );
}

export function NavPill(props: { canBack: boolean; canForward: boolean; onBack: () => void; onForward: () => void }) {
  const glass = () => platform.os === "macos" && glassOn();
  return (
    <View
      class={`flex-row items-center h-[35px] p-[2px] gap-[2px] rounded-full ${glass() ? "" : "bg-field border border-field-border"}`}
      style={glass() ? glassControl(true) : undefined}
    >
      <Half side="l" icon="chevronLeft" label="Back" testID="settings-back" disabled={!props.canBack} onPress={props.onBack} />
      <Half side="r" icon="chevronRight" label="Forward" testID="settings-forward" disabled={!props.canForward} onPress={props.onForward} />
    </View>
  );
}
