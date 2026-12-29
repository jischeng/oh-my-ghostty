// A title as Rex sets it: the name, then where it is in a muted tone
// ("zsh ~/work/nex"), on one line that clips the path first.

import { Text, View } from "nsh";
import type { TitleParts } from "./titles";

/** `fit`: as wide as the title (in a box that hugs it), clipping only when
 * out of room; else it fills its row and the path gives way first. */
export function TitleLabel(props: { parts: TitleParts; size?: number; strong?: boolean; class?: string; mainClass?: string; fit?: boolean }) {
  const size = () => props.size ?? 13;
  // A home/root marker needs no reserved third of a narrow tab.
  const titleWidth = () => props.parts.detail.length <= 1 ? "100%" : "70%";
  return (
    <View class={`flex-row items-baseline gap-1.5 overflow-hidden ${props.class ?? ""}`}>
      <Text class={`line-clamp-1 ${props.mainClass ?? "text-foreground"} ${props.strong ? "font-medium" : ""}`} style={props.fit ? { fontSize: size(), flexShrink: 1 } : { fontSize: size(), flexShrink: 0, maxWidth: titleWidth() }}>
        {props.parts.main}
      </Text>
      {props.parts.detail ? (
        <Text class={`line-clamp-1 text-fg-muted ${props.fit ? "" : "flex-1"}`} style={props.fit ? { fontSize: size(), flexShrink: 1 } : { fontSize: size() }}>
          {props.parts.detail}
        </Text>
      ) : null}
    </View>
  );
}
