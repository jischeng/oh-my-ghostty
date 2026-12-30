// A title as Rex sets it: the name, then where it is in a muted tone
// ("zsh ~/work/nex"), on one line that clips the path first.

import { Text, View } from "nsh";
import type { TitleParts } from "./titles";

/** `fit`: as wide as the title (in a box that hugs it), clipping only when
 * out of room; else it fills its row and the path gives way first. */
export function TitleLabel(props: { parts: TitleParts; strong?: boolean; class?: string; fit?: boolean; sidebar?: "inactive" | "highlighted" }) {
  return (
    <View class={`flex-row items-baseline gap-1.5 min-w-0 overflow-hidden ${props.class ?? ""}`}>
      <Text
        class={`line-clamp-1 text-[13px] ${props.sidebar === "inactive" ? "text-tab-foreground-inactive" : "text-foreground"} ${props.strong ? "font-medium" : ""}`}
        style={{ flexShrink: 0, maxWidth: props.parts.detail.length <= 1 ? "100%" : props.sidebar ? "80%" : "70%" }}
      >
        {props.parts.main}
      </Text>
      {props.parts.detail ? (
        <Text
          class={`line-clamp-1 text-[12px] ${props.sidebar === "inactive" ? "text-fg-muted" : "text-fg-secondary"} ${props.fit ? "shrink" : "flex-1"}`}
          style={{ textOverflow: "ellipsis-start" }}
        >
          {props.parts.detail}
        </Text>
      ) : null}
    </View>
  );
}
