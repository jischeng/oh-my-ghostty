// One tab presentation for both bars, the lifted tab and Settings.
// Every tab keeps a fixed 22 × 22 pt icon column so split panes never shift
// titles horizontally across the sidebar or tab bar.
import { computed, Text, View } from "nsh";
import { Tooltip, type Placement } from "nsh/base";
import { paneTabActivity } from "../extensions/pane";
import { paneInfo } from "../nex/client";
import { layoutPanes, type Activity, type Layout, type TabInfo } from "../nex/types";
import { appearance } from "../state/appearance";
import { settings, visibleTabActivity } from "../state/settings";
import { translucent } from "./glass";
import { ACTIVITY_TONE } from "./marks";
import { type ProgramPane } from "./program";
import { paneProgramKind, primaryTabProgram, ProgramGlyph, ProgramTile, TabIconStack, tileColored } from "./program-icon";
import { paneWireframeCells, WIREFRAME_HEIGHT, WIREFRAME_WIDTH } from "./tab-icon-layout";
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

const ICON_FOOTPRINT = 22;

function PaneMap(props: TabIconProps) {
  const tree = computed(() => props.tab?.layout ?? props.preview!.layout);
  const focused = () => props.tab?.focused ?? 0;
  const lookup = (id: number) => props.preview ? props.preview.panes[id] : paneInfo(id);
  const ids = computed(() => layoutPanes(tree()));
  const inTree = () => ids().includes(focused());
  const single = () => ids().length === 1 && inTree() && !(props.tab?.floats?.length);
  const cells = computed(() => paneWireframeCells(tree(), WIREFRAME_WIDTH, WIREFRAME_HEIGHT));
  const dark = () => appearance() === "dark";

  const cellColors = (id: number, isFocused: boolean) => {
    const pane = lookup(id);
    const activity = pane?.id != null ? paneTabActivity(pane.id, pane.activity) : pane?.activity ?? "Idle";
    const shown = visibleTabActivity(activity);
    const colored = tileColored(isFocused ? 0 : 1, props.active);
    if (colored && shown !== "Idle") {
      return {
        fill: translucent(color(ACTIVITY_TONE[shown]), isFocused ? 0.28 : 0.18),
        border: isFocused ? translucent(color(ACTIVITY_TONE[shown]), 0.62) : "transparent",
      };
    }
    if (isFocused) {
      return colored && props.active
        ? {
            fill: translucent(color("link"), dark() ? 0.26 : 0.20),
            border: translucent(color("link"), dark() ? 0.58 : 0.46),
          }
        : {
            fill: translucent(color("foreground"), dark() ? 0.16 : 0.13),
            border: translucent(color("foreground"), dark() ? 0.28 : 0.22),
          };
    }
    return {
      fill: translucent(color("foreground"), dark() ? 0.08 : 0.07),
      border: "transparent",
    };
  };

  const singleKind = computed(() => paneProgramKind(lookup(focused())));

  // Ordered candidate panes (focused first, then remaining layout/float panes)
  // so multi-pane wireframe tiles always keep the primary program/agent logo visible.
  const primary = computed(() => {
    const allIds = ids();
    const floatIds = (props.tab?.floats ?? []).map((f) => f.pane).filter((id) => !allIds.includes(id));
    const combined = [...allIds, ...floatIds];
    const focusId = focused();
    const orderedIds = combined.includes(focusId)
      ? [focusId, ...combined.filter((id) => id !== focusId)]
      : combined.length > 0
        ? [focusId, ...combined]
        : [focusId];
    return primaryTabProgram(orderedIds.map((id) => lookup(id)));
  });

  const glyphTone = (): ColorToken => (tileColored(0, props.active) ? "foreground" : "fg-secondary");

  return (
    <View
      testID="tab-icon-map"
      class="items-center justify-center"
      style={{ width: ICON_FOOTPRINT, height: ICON_FOOTPRINT, flexShrink: 0, pointerEvents: "none" }}
    >
      {single() ? (
        <ProgramTile
          pane={lookup(focused())}
          kind={singleKind()}
          width={20}
          height={16}
          colored={tileColored(0, props.active)}
        />
      ) : (
        <View
          class="overflow-hidden"
          style={{
            width: WIREFRAME_WIDTH,
            height: WIREFRAME_HEIGHT,
            borderRadius: 5,
            backgroundColor: color("tab-icon"),
            borderWidth: dark() ? 1 : 1.25,
            borderColor: dark() ? "rgba(255,255,255,0.24)" : "rgba(0,0,0,0.16)",
            boxShadow: dark() ? "0 0 0 0.5px rgba(0,0,0,0.5)" : "0 0 0 0.5px rgba(0,0,0,0.12)",
          }}
        >
          <Each of={cells()} key={cell => cell.id}>
            {cell => {
              const isFocused = () => inTree() && focused() === cell().id;
              const style = () => cellColors(cell().id, isFocused());
              return (
                <View
                  testID={`tab-pane-icon-${cell().id}`}
                  class="absolute rounded-[1.5px] overflow-hidden"
                  style={{
                    left: cell().left,
                    top: cell().top,
                    width: cell().width,
                    height: cell().height,
                    backgroundColor: style().fill,
                    borderWidth: isFocused() ? 1 : 0,
                    borderColor: style().border,
                  }}
                >
                  {isFocused() ? <View testID="tab-icon-focus" class="absolute inset-0" /> : null}
                </View>
              );
            }}
          </Each>
          {!inTree() ? (
            <View
              testID="tab-icon-focus"
              class="absolute rounded-[2px]"
              style={{
                left: 5,
                right: 5,
                top: 4,
                bottom: 4,
                backgroundColor: cellColors(focused(), true).fill,
                borderWidth: 1,
                borderColor: cellColors(focused(), true).border,
              }}
            />
          ) : null}
          <View
            testID={`pane-mark-${primary().kind}`}
            class="absolute inset-0 items-center justify-center"
            style={{ pointerEvents: "none" }}
          >
            <ProgramGlyph pane={primary().pane} kind={primary().kind} size={13} tone={glyphTone()} />
          </View>
        </View>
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
