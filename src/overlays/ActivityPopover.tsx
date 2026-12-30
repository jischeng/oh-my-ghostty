// Show Activity (⌘. / the eye): what programs report about their work,
// grouped by status (Blocked, Error, Working, Done) across every session,
// right-aligned under the eye. Each row is a 44 pt card: the program, what
// it said, where it runs and how long ago; pressing one shows its pane.
// A filter narrows the list.

import { cleanup, computed, keymap, platform, signal, Text, View } from "nsh";
import * as A from "../nex/actions";
import { currentSessionId, model, sessions, tabOfPane } from "../nex/client";
import type { Activity, PaneInfo } from "../nex/types";
import { fuzzyFilter } from "../state/fuzzy";
import { settings } from "../state/settings";
import { cancelOverlay, closeOverlay, ownWindowControls } from "../state/ui";
import { ACTIVITY_TONE, color, Icon, PanelFrame, PanelHeader, PanelItem, PanelResults, PanelSearch, ProgramTile, size } from "../ui";
import { age, paneTitle, sessionTitle } from "../workspace/titles";
import { barHeight, sidebarOpen, sidebarSide, sidebarWidth } from "../workspace/Sidebar";

const POPOVER_WIDTH = size.activityWidth;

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

const ORDER: Activity[] = ["Blocked", "Error", "Working", "Done", "Idle"];

export function ActivityPopover() {
  const filter = signal("");
  // Keep the keyboard selection on the same pane as reports arrive.
  const cursor = signal<number | null>(null);
  const position = computed(anchor);

  const groups = computed(() => {
    const panes = model().panes.filter((p) => p.activity !== "Idle" || (settings().includeIdle && p.bell));
    const visible = fuzzyFilter(filter(), panes, (p) => `${paneTitle(p)} ${p.activity_message ?? ""} ${sessionTitle(tabOfPane(p.id)?.session)}`).map((x) => x.item);
    return ORDER.map((a) => ({ activity: a, panes: visible.filter((p) => p.activity === a) })).filter((g) => g.panes.length > 0);
  });
  const flat = computed(() => groups().flatMap((g) => g.panes));

  const selected = computed(() => flat().find(p => p.id === cursor()) ?? flat()[0]);
  const move = (delta: number) => {
    const rows = flat();
    const at = rows.indexOf(selected());
    cursor.set(rows[Math.max(0, Math.min(rows.length - 1, at + delta))]?.id ?? null);
  };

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
        up: () => move(-1),
        down: () => move(1),
        enter: () => selected() && show(selected()),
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
      <View class="absolute" style={position()}>
        <PanelFrame width={POPOVER_WIDTH} testID="activity-popover">
          <View onPress={() => {}}>
            <PanelSearch testID="activity-filter" placeholder="Filter activity" icon="filter" value={filter()}
              onChange={value => { filter.set(value); cursor.set(null); }} />
            <View class="mt-1.5">
              <PanelResults testID="activity-list" edge={position().top ?? position().bottom!} query={filter()}>
                {groups().length === 0 ? (
                  <View class="justify-center px-3" style={{ height: size.activityRow }}>
                    <Text class="text-[13px] text-fg-secondary">
                      {filter().trim() ? "No matching activity" : "No programs are working or waiting."}
                    </Text>
                  </View>
                ) : (
                  <Each of={groups()} key={g => g.activity}>
                    {g => (
                      <View class="mb-1">
                        <PanelHeader title={g().activity === "Idle" ? "Bells" : g().activity} />
                        <Each of={g().panes} key={p => p.id}>
                          {p => <ActivityRow pane={p()} selected={selected()?.id === p().id} onPress={() => show(p())} />}
                        </Each>
                      </View>
                    )}
                  </Each>
                )}
              </PanelResults>
            </View>
          </View>
        </PanelFrame>
      </View>
    </View>
  );
}

function ActivityRow(props: { pane: PaneInfo; selected: boolean; onPress: () => void }) {
  const session = computed(() => sessionTitle(tabOfPane(props.pane.id)?.session));
  const title = computed(() => paneTitle(props.pane));
  const showSession = () => sessions().length > 1 && !!props.pane.activity_message && session() && session() !== title();
  const tone = () => ACTIVITY_TONE[props.pane.activity];
  return (
    <PanelItem testID={`activity-pane-${props.pane.id}`} role="button" height={size.activityRow}
      label={`${title()}, ${props.pane.activity === "Idle" ? "Bell" : props.pane.activity}, ${session()}`}
      hint={[title(), session(), props.pane.activity_message].filter(Boolean).join("\n")}
      selected={props.selected} onPress={props.onPress}>
      <ProgramTile pane={props.pane} size={22} />
      <View class="flex-1 min-w-0 gap-0.5">
        <View class="flex-row items-baseline gap-1.5 min-w-0">
          <Text class="flex-1 line-clamp-1 text-[13px] font-medium text-foreground">{title()}</Text>
          {showSession() ? (
            <Text class="max-w-[42%] line-clamp-1 text-[11px] text-fg-secondary" style={{ textOverflow: "ellipsis-middle" }}>
              {session()}
            </Text>
          ) : null}
        </View>
        <Text class="line-clamp-1 text-[11px] text-fg-secondary">{props.pane.activity_message || session()}</Text>
      </View>
      <View class="items-end gap-1 shrink-0">
        {props.pane.activity === "Idle" ? <Icon name="bell" size={12} tone="fg-secondary" /> : props.pane.activity === "Working" ? (
          <View class="flex-row gap-[3px]">
            {[0, 1, 2].map((i) => (
              <View
                class="w-1 h-1 rounded-full"
                style={{
                  backgroundColor: color(tone()),
                  animationName: "pulse",
                  animationDuration: 1200,
                  animationDelay: i * 200,
                  animationIterationCount: "infinite",
                }}
              />
            ))}
          </View>
        ) : (
          <View class="w-2 h-2 rounded-full" style={{ backgroundColor: color(tone()) }} />
        )}
        <Text class="text-[11px] text-fg-secondary" style={{ fontVariant: ["tabular-nums"] }}>{age(props.pane.last_output_ms)}</Text>
      </View>
    </PanelItem>
  );
}
