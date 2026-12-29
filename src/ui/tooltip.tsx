import { Text } from "nsh";
import { Tooltip, type Align, type Placement } from "nsh/base";

/** NSH requires a tooltip element. Bare strings only set a warning, so
 * keep the hint separate from the control's accessible name. */
export function tooltip(text: string | null | undefined, placement: Placement = "top", align: Align = "start") {
  if (!text) return undefined;
  return (
    <Tooltip placement={placement} align={align} class="rounded-(--radius-field) border border-panel-border bg-panel px-2 py-1" style={{ maxWidth: 360 }}>
      <Text class="text-[12px] text-popover-foreground line-clamp-4">{text}</Text>
    </Tooltip>
  );
}
