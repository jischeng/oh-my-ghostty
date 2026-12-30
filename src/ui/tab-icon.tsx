// One tab presentation for both bars, the lifted tab and Settings.
// Core OMG ships pure original Rex stacked ceramic cards (`TabIconStack`) and
// delegates to any active plugin renderer registered via `registerTabIconRenderer`.
import { Text } from "nsh";
import { Tooltip, type Placement } from "nsh/base";
import { paneInfo } from "../nex/client";
import { layoutPanes, type Activity, type Layout, type TabInfo } from "../nex/types";
import { visibleTabActivity } from "../state/settings";
import { activeCustomTabIconRenderer, type TabIconRenderContext } from "../state/tabIcons";
import { ACTIVITY_TONE } from "./marks";
import { type ProgramPane } from "./program";
import { ProgramTile, TabIconStack, tileColored } from "./program-icon";
import { type ColorToken } from "./tokens";

export function paneMarkTone(activity: Activity, focused: boolean, active: boolean): ColorToken {
  const colored = tileColored(focused ? 0 : 1, active);
  const shown = visibleTabActivity(activity);
  if (colored && shown !== "Idle") return ACTIVITY_TONE[shown];
  if (focused) return colored && active ? "link" : "foreground";
  return "fg-secondary";
}

interface TabIconProps {
  tab?: TabInfo;
  /** Preview layouts refer to the supplied panes by index. Index 0 has focus. */
  preview?: { layout: Layout; panes: ProgramPane[] };
  active: boolean;
  /** Room available in a tab, in points. */
  tabWidth?: number;
}

const ICON_FOOTPRINT = 22;

function orderedTabPanes(
  tab: TabInfo | undefined,
  preview: TabIconProps["preview"],
): readonly (ProgramPane | undefined)[] {
  if (preview) return preview.panes;
  if (!tab) return [undefined];
  const ids = layoutPanes(tab.layout);
  const floatIds = (tab.floats ?? []).map((f) => f.pane).filter((id) => !ids.includes(id));
  const all = [...ids, ...floatIds];
  const ordered = all.includes(tab.focused)
    ? [tab.focused, ...all.filter((id) => id !== tab.focused)]
    : all.length > 0
      ? all
      : [tab.focused];
  return ordered.map((id) => paneInfo(id));
}

export function TabIcon(props: TabIconProps) {
  const renderDefaultStack: TabIconRenderContext["renderDefaultStack"] = (opts) => (
    <TabIconStack
      tab={opts?.panes ? undefined : props.tab}
      panes={opts?.panes ?? props.preview?.panes}
      active={opts?.active ?? props.active}
      size={opts?.size ?? ICON_FOOTPRINT}
    />
  );

  const renderProgramTile: TabIconRenderContext["renderProgramTile"] = (opts) => (
    <ProgramTile
      pane={opts.pane}
      kind={opts.kind}
      size={opts.size}
      width={opts.width}
      height={opts.height}
      radius={opts.radius}
      depth={opts.depth}
      colored={opts.colored}
    />
  );

  const render = () => {
    const custom = activeCustomTabIconRenderer();
    if (!custom) return renderDefaultStack();
    return custom.render({
      tab: props.tab,
      preview: props.preview,
      panes: orderedTabPanes(props.tab, props.preview),
      focused: props.tab?.focused ?? 0,
      active: props.active,
      footprint: ICON_FOOTPRINT,
      tabWidth: props.tabWidth,
      renderDefaultStack,
      renderProgramTile,
    });
  };

  return <>{render()}</>;
}

/** Keep a single overlay per tab. Replacing the element on every title or
 * status change restarts the hover delay and can hide busy agents forever. */
export function tabIconTooltip(
  title: () => string,
  summary: () => string | undefined,
  placement: () => Placement,
) {
  return (
    <Tooltip placement={placement()} class="rounded-[6px] border border-panel-border bg-panel px-2 py-1.5 gap-1" style={{ maxWidth: 360 }}>
      <Text testID="tab-icon-title" class="text-[12px] font-medium text-popover-foreground">{title()}</Text>
      {summary() ? <Text testID="tab-icon-details" class="text-[11px] text-popover-foreground">{summary()}</Text> : null}
    </Tooltip>
  );
}
