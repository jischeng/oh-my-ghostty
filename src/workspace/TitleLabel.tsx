// A title as Rex sets it: the name, then where it is in a muted tone
// ("zsh ~/work/nex"), on one line that clips the path first.

import { Text, View } from "nsh";
import { sidebarDetail, type TitleParts } from "./titles";

/** `fit`: as wide as the title (in a box that hugs it), clipping only when
 * out of room; else it fills its row and the path gives way first. */
export function TitleLabel(props: {
  parts: TitleParts;
  strong?: boolean;
  muted?: boolean;
  class?: string;
  fit?: boolean;
  sidebar?: "inactive" | "highlighted";
}) {
  const detail = () => (props.sidebar ? sidebarDetail(props.parts.detail, props.parts.main) : props.parts.detail);
  const mainColor = () =>
    props.sidebar === "inactive"
      ? "text-tab-foreground-inactive"
      : props.muted
        ? "text-fg-secondary"
        : "text-foreground";
  return (
    <View class={`flex-row items-baseline gap-1.5 min-w-0 overflow-hidden ${props.class ?? ""}`}>
      <Text
        class={`line-clamp-1 text-[13px] ${mainColor()} ${props.strong ? "font-medium" : ""}`}
        style={{ flexShrink: props.fit ? 1 : 0, maxWidth: detail().length <= 1 ? "100%" : props.sidebar ? "82%" : "70%" }}
      >
        {props.parts.main}
      </Text>
      {detail() ? (
        <Text
          class={`line-clamp-1 text-[12px] ${props.sidebar === "inactive" || props.muted ? "text-fg-muted" : "text-fg-secondary"} ${props.fit ? "shrink" : "flex-1"}`}
          style={{ textOverflow: props.sidebar ? "ellipsis" : "ellipsis-start" }}
        >
          {detail()}
        </Text>
      ) : null}
    </View>
  );
}
