// Show Activity (⌘. / the eye): what programs report about their work,
// grouped by status (Blocked, Error, Working, Done) across every session,
// right-aligned under the eye. Each row is a 44 pt card: the program, what
// it said, where it runs and how long ago; pressing one shows its pane.
// A filter narrows the list.

import { cleanup, computed, keymap, platform, signal, Text, View } from "nsh";
import * as A from "../nex/actions";
import { currentSessionId, model, tabOfPane } from "../nex/client";
import type { Activity, PaneInfo } from "../nex/types";
import { fuzzyFilter } from "../state/fuzzy";
import { settings } from "../state/settings";
import { cancelOverlay, closeOverlay } from "../state/ui";
import { ACTIVITY_TONE, color, PanelFrame, PanelHeader, PanelSearch, ProgramTile } from "../ui";
import { age, paneTitle, sessionTitle } from "../workspace/titles";
import { barHeight, sidebarOpen, sidebarSide, sidebarWidth } from "../workspace/Sidebar";
import { ownWindowControls } from "../state/ui";

const POPOVER_WIDTH = 301;

function anchor() {
  if (sidebarOpen()) {
    // 4 pt under the button (32 pt, centered in the bar).
    const top = (barHeight() + 32) / 2 + 4;
    if (sidebarSide() === "left") return { left: sidebarWidth() - 124, top };
    return { right: Math.max(8, sidebarWidth() - 8 - POPOVER_WIDTH), top: top + (ownWindowControls ? 32 : 0) };
  }
  if (settings().toolbarLayout === "below") return { right: 70, bottom: 43 };
  return { right: platform.os === "macos" ? 70 : 210, top: 43 };
}

const ORDER: Activity[] = ["Blocked", "Error", "Working", "Done"];

export function ActivityPopover() {
  const filter = signal("");
  const selected = signal(0);

  const groups = computed(() => {
    const panes = model().panes.filter((p) => p.activity !== "Idle" || (settings().includeIdle && p.bell));
    const visible = fuzzyFilter(filter(), panes, (p) => `${paneTitle(p)} ${p.activity_message ?? ""} ${sessionTitle(tabOfPane(p.id)?.session)}`).map((x) => x.item);
    return ORDER.map((a) => ({ activity: a, panes: visible.filter((p) => p.activity === a) })).filter((g) => g.panes.length > 0);
  });
  const flat = computed(() => groups().flatMap((g) => g.panes));

  const show = (p: PaneInfo) => {
    const where = tabOfPane(p.id);
    closeOverlay();
    if (!where) return;
    currentSessionId.set(where.session.id);
    A.selectTab(where.tab.id);
    A.focusPane(p.id);
  };

  cleanup(
    keymap.bind(
      {
        up: () => selected.set(Math.max(0, selected() - 1)),
        down: () => selected.set(Math.min(flat().length - 1, selected() + 1)),
        enter: () => flat()[selected()] && show(flat()[selected()]),
        escape: cancelOverlay,
      },
      { when: "always", repeat: true, overFocused: true },
    ),
  );

  return (
    <View class="absolute inset-0" onPress={cancelOverlay}>
      {/* By the eye that opened it: in the sidebar's title bar (on the left,
          its left edge under the button; on the right, the buttons are at
          the sidebar's inner edge), else at the tab bar's right end, under
          it above the panes or over it below them. */}
      <View class="absolute" style={anchor()}>
        <PanelFrame width={POPOVER_WIDTH} testID="activity-popover">
          <View onPress={() => {}}>
            {groups().length === 0 ? (
              <View class="justify-center px-3" style={{ height: 44 }}>
                <Text class="text-[13px] text-fg-muted">No programs are working or waiting.</Text>
              </View>
            ) : (
              <Each of={groups()} key={(g) => g.activity}>
                {(g) => (
                  <View class="mb-1">
                    <PanelHeader title={g().activity} />
                    <Each of={g().panes} key={(p) => p.id}>
                      {(p) => <ActivityRow pane={p()} selected={flat()[selected()]?.id === p().id} onPress={() => show(p())} />}
                    </Each>
                  </View>
                )}
              </Each>
            )}
            <View class="mt-1.5">
              <PanelSearch testID="activity-filter" placeholder="Filter" icon="filter" capsule alt autoFocus={false} value={filter()} onChange={(v) => filter.set(v)} />
            </View>
          </View>
        </PanelFrame>
      </View>
    </View>
  );
}

function ActivityRow(props: { pane: PaneInfo; selected: boolean; onPress: () => void }) {
  const where = () => tabOfPane(props.pane.id);
  const tone = () => ACTIVITY_TONE[props.pane.activity];
  return (
    <View
      role="button"
      accessibilityLabel={`${paneTitle(props.pane)}, ${props.pane.activity}`}
      class={`h-[44px] flex-row items-center gap-2.5 px-2.5 rounded-[10px] ${props.selected ? "bg-selection-row" : "hover:bg-panel-field-alt"}`}
      onPress={props.onPress}
    >
      <ProgramTile pane={props.pane} size={22} />
      <View class="flex-1 gap-0.5">
        <Text class={`line-clamp-1 text-[13px] font-semibold ${props.selected ? "text-selection-row-foreground" : "text-foreground"}`}>
          {paneTitle(props.pane)}
        </Text>
        <Text class={`line-clamp-1 text-[11px] ${props.selected ? "text-shortcut-selected" : "text-fg-muted"}`}>
          {props.pane.activity_message || sessionTitle(where()?.session)}
        </Text>
      </View>
      <View class="items-end gap-1">
        {props.pane.activity === "Working" ? (
          <View class="flex-row gap-[3px]">
            {[0, 1, 2].map((i) => (
              <View
                class="w-1 h-1 rounded-full"
                style={{
                  backgroundColor: color(props.selected ? "selection-row-foreground" : tone()),
                  animationName: "pulse",
                  animationDuration: 1200,
                  animationDelay: i * 200,
                  animationIterationCount: "infinite",
                }}
              />
            ))}
          </View>
        ) : (
          <View class="w-2 h-2 rounded-full" style={{ backgroundColor: color(props.selected ? "selection-row-foreground" : tone()) }} />
        )}
        <Text class={`text-[11px] ${props.selected ? "text-shortcut-selected" : "text-fg-muted"}`}>{age(props.pane.last_output_ms)}</Text>
      </View>
    </View>
  );
}

