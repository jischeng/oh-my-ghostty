// One tab presentation for both bars, the lifted tab and Settings.
// Reading the existing split tree never moves or focuses an actual pane.
import { computed, Text, View } from "nsh";
import { Tooltip, type Placement } from "nsh/base";
import { paneTabActivity, visibleView } from "../extensions/pane";
import { paneInfo, sessions } from "../nex/client";
import { layoutPanes, type Activity, type Layout, type TabInfo } from "../nex/types";
import { settings, visibleTabActivity } from "../state/settings";
import { translucent } from "./glass";
import { ACTIVITY_TONE } from "./marks";
import { identifyProgram, type ProgramPane } from "./program";
import { agentMark, ProgramGlyph, ProgramTile, TabIconStack, tileColored } from "./program-icon";
import { MAP_HEIGHT, MAP_WIDTH, paneIconSlots, paneMapWidth } from "./tab-icon-layout";
import { color, type ColorToken } from "./tokens";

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

function PaneMark(props: { pane?: ProgramPane; focused: boolean; active: boolean; size: number; single?: boolean }) {
  const kind = computed(() => (props.pane?.id != null ? visibleView(props.pane.id)?.program() : undefined) ?? identifyProgram(props.pane));
  const activity = () => props.pane?.id != null ? paneTabActivity(props.pane.id, props.pane.activity) : props.pane?.activity ?? "Idle";
  const tone = computed(() => paneMarkTone(activity(), props.focused, props.active));
  return (
    <View testID={`pane-mark-${kind()}`} class="items-center justify-center">
      {props.single && !agentMark(kind()) ? (
        <ProgramTile kind={kind()} width={20} height={16} colored={tileColored(0, props.active)} />
      ) : (
        <ProgramGlyph kind={kind()} size={props.size} tone={tone()} />
      )}
    </View>
  );
}

// Only a split/merge or session change can move the title column. Ordinary
// terminal updates reuse the server model's structurally shared layouts.
const columnWidth = computed(() => {
  let width = 22;
  for (const session of sessions()) {
    for (const tab of session.tabs) {
      if (tab.floats?.length) return MAP_WIDTH;
      width = Math.max(width, paneMapWidth(tab.layout));
      if (width === MAP_WIDTH) return width;
    }
  }
  return width;
});

function PaneMap(props: TabIconProps) {
  const tree = computed(() => props.tab?.layout ?? props.preview!.layout);
  const focused = () => props.tab?.focused ?? 0;
  const lookup = (id: number) => props.preview ? props.preview.panes[id] : paneInfo(id);
  const ids = computed(() => layoutPanes(tree()));
  const width = computed(() => {
    if (props.preview) return MAP_WIDTH;
    const limit = (props.tabWidth ?? Infinity) < 100 ? 24 : MAP_WIDTH;
    return Math.min(columnWidth(), limit);
  });
  const slots = computed(() => paneIconSlots(tree(), width()));
  // A floating pane has no slot in the split tree. Do not claim its
  // location belongs to another pane when it takes focus.
  const inTree = () => ids().includes(focused());
  const summary = () => !slots().length || !inTree();
  const more = () => ids().length + (props.tab?.floats?.length ?? 0) - 1;
  const single = () => ids().length === 1 && inTree();
  return (
    <View testID="tab-icon-map" class="items-center justify-center"
      style={{ width: width(), height: MAP_HEIGHT, flexShrink: 0, pointerEvents: "none" }}>
      {summary() ? (
        <View testID="tab-icon-summary" class="flex-row items-center gap-0.5">
          <PaneMark pane={lookup(focused())} focused active={props.active} size={width() < MAP_WIDTH ? 10 : 16} />
          <Text class="text-[10px] font-medium text-fg-secondary">+{more()}</Text>
        </View>
      ) : single() ? (
        <PaneMark pane={lookup(focused())} focused active={props.active} single size={19} />
      ) : (
        <Each of={slots()} key={slot => slot.id}>
          {slot => (
            <View testID={`tab-pane-icon-${slot().id}`} class="absolute items-center justify-center rounded-[3px]"
              style={{ left: slot().left, top: slot().top, width: slot().size, height: slot().size }}>
              {focused() === slot().id ? (
                <View testID="tab-icon-focus" class="absolute rounded-[3px]"
                  style={{ left: -1, right: -1, top: -1, bottom: -1, backgroundColor: translucent(color("foreground"), 0.13) }} />
              ) : null}
              <PaneMark pane={lookup(slot().id)} active={props.active} focused={focused() === slot().id} size={slot().size} />
            </View>
          )}
        </Each>
      )}
    </View>
  );
}

export function TabIcon(props: TabIconProps) {
  return (
    <>
      {settings().tabIconLayout === "stacked" ? (
        <TabIconStack tab={props.tab} panes={props.preview?.panes} active={props.active} />
      ) : (
        <PaneMap tab={props.tab} preview={props.preview} active={props.active} tabWidth={props.tabWidth} />
      )}
    </>
  );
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
