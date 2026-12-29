import { Text } from "nsh";
import { Tooltip } from "nsh/base";

/** Open towards the terminal so a long title never covers adjacent tabs. */
export function sidebarHint(title: string, side: "left" | "right") {
  return (
    <Tooltip placement={side === "left" ? "right" : "left"} align="center" offset={5}
      class="rounded-(--radius-row) border border-panel-border bg-panel px-2 py-1" style={{ maxWidth: 400 }}>
      <Text class="text-[12px] text-popover-foreground line-clamp-4">{title}</Text>
    </Tooltip>
  );
}
