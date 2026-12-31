// Show Activity (⌘. / the eye): what programs report about their work,
// grouped by status (Blocked, Error, Working, Done) across every session,
// right-aligned under the eye. Each row is a 44 pt card: the program, what
// it said, where it runs and how long ago; pressing one shows its pane.
// A filter narrows the list.

import { cleanup, computed, effect, keymap, platform, signal, Text, untracked, View, windowSize } from "nsh";
import { paneView, viewReport } from "../extensions/pane";
import { showActivityPane } from "../nex/activity";
import { model, sessions, tabOfPane } from "../nex/client";
import type { Activity, PaneInfo } from "../nex/types";
import { fuzzyFilter } from "../state/fuzzy";
import { t } from "../state/i18n";
import { settings } from "../state/settings";
import { cancelOverlay, closeOverlay, ownWindowControls } from "../state/ui";
import { ACTIVITY_TONE, color, Icon, PanelFrame, PanelHeader, PanelItem, PanelResults, PanelSearch, ProgramTile, size } from "../ui";
import { paneActivityOrder as ORDER, paneReports, type SourcedReport } from "../nex/paneState";
import { identifyProgram } from "../ui/program";
import { age, paneTitle, sessionTitle } from "../workspace/titles";
import { barHeight, sidebarOpen, sidebarSide, sidebarWidth } from "../workspace/Sidebar";
import { measureActivityTrigger } from "../workspace/tabMove";

const POPOVER_WIDTH = size.activityWidth;

function clampLeft(x: number): number {
  const max = Math.max(8, windowSize().width - POPOVER_WIDTH - 8);
  return Math.max(8, Math.min(Math.round(x), max));
}

function fallbackAnchor(): { left?: number; right?: number; top?: number; bottom?: number } {
  if (sidebarOpen()) {
    // 4 pt under the button (32 pt, centered in the bar).
    const top = (barHeight() + 32) / 2 + 4;
    if (sidebarSide() === "left") return { left: clampLeft(sidebarWidth() - 124), top };
    return { right: Math.max(8, sidebarWidth() - 8 - POPOVER_WIDTH), top: top + (ownWindowControls ? 32 : 0) };
  }
  if (settings().toolbarLayout === "below") return { right: 70, bottom: 43 };
  return { right: platform.os === "macos" ? 104 : 244, top: 43 };
}

interface ActivityItem extends SourcedReport {
  pane: PaneInfo;
  title: string;
  message: string;
}

function activityLabel(a: Activity): string {
  switch (a) {
    case "Working": return t("activity.working");
    case "Blocked": return t("activity.blocked");
    case "Error": return t("activity.error");
    case "Done": return t("activity.done");
    case "Idle": return t("activity.bells");
  }
}

export function ActivityPopover() {
  const filter = signal("");
  // Two reports may share a pane. Keep the exact source selected.
  const cursor = signal<string | null>(null);
  const measured = signal<{ x: number; y: number; w: number; h: number } | null>(null);

  // Measure the live Eye button so the popover tracks OMG's variable toolbar/sidebar buttons.
  effect(() => {
    windowSize();
    sidebarOpen();
    sidebarSide();
    sidebarWidth();
    settings().toolbarLayout;
    let live = true;
    cleanup(() => { live = false; });
    untracked(() => {
      void measureActivityTrigger().then((m) => {
        if (!live) return;
        measured.set(m ? { x: m.pagePosition.x, y: m.pagePosition.y, w: m.bounds.size.width, h: m.bounds.size.height } : null);
      });
    });
  });

  const position = computed<{ left?: number; right?: number; top?: number; bottom?: number }>(() => {
    const m = measured();
    if (!m) return fallbackAnchor();
    const below = !sidebarOpen() && settings().toolbarLayout === "below";
    const leftEdge = sidebarOpen() && sidebarSide() === "left"
      ? clampLeft(m.x)
      : clampLeft(m.x + m.w - POPOVER_WIDTH);
    if (below) {
      return { left: leftEdge, bottom: Math.max(8, Math.round(windowSize().height - m.y + 4)) };
    }
    return { left: leftEdge, top: Math.round(m.y + m.h + 4) };
  });

  const groups = computed(() => {
    const items: ActivityItem[] = [];
    for (const p of model().panes) {
      for (const item of paneReports(p, viewReport(p.id))) {
        if (item.report.activity === "Idle" && !(settings().includeIdle && item.report.bell)) continue;
        items.push({ ...item, pane: p, title: paneTitle(p, undefined, item.source), message: item.report.message?.trim() ?? "" });
      }
    }
    const visible = fuzzyFilter(filter(), items, i => [i.title, i.message, sessionTitle(tabOfPane(i.pane.id)?.session)].join(" ")).map(x => x.item);
    return ORDER.map(activity => ({ activity, items: visible.filter(i => i.report.activity === activity) })).filter(g => g.items.length > 0);
  });
  const flat = computed(() => groups().flatMap(g => g.items));
  const selected = computed(() => flat().find(i => i.key === cursor()) ?? flat()[0]);
  const move = (delta: number) => {
    const rows = flat();
    const at = rows.indexOf(selected());
    cursor.set(rows[Math.max(0, Math.min(rows.length - 1, at + delta))]?.key ?? null);
  };

  const show = (item: ActivityItem) => {
    if (item.source === "view" && paneView(item.pane.id)?.key !== item.viewKey) return;
    closeOverlay();
    showActivityPane(item.pane.id, item.source);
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
            <PanelSearch testID="activity-filter" placeholder={t("activity.filterPlaceholder")} icon="filter" value={filter()}
              onChange={value => { filter.set(value); cursor.set(null); }} />
            <View class="mt-1.5">
              <PanelResults testID="activity-list" edge={position().top ?? position().bottom!} query={filter()}>
                {groups().length === 0 ? (
                  <View class="justify-center px-3" style={{ height: size.activityRow }}>
                    <Text class="text-[13px] text-fg-secondary">
                      {filter().trim() ? t("activity.noMatching") : t("activity.empty")}
                    </Text>
                  </View>
                ) : (
                  <Each of={groups()} key={g => g.activity}>
                    {g => (
                      <View class="mb-1">
                        <PanelHeader title={activityLabel(g().activity)} />
                        <Each of={g().items} key={item => item.key}>
                          {item => <ActivityRow item={item()} selected={selected()?.key === item().key} onPress={() => show(item())} />}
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

function ActivityRow(props: { item: ActivityItem; selected: boolean; onPress: () => void }) {
  const session = computed(() => sessionTitle(tabOfPane(props.item.pane.id)?.session));
  const title = () => props.item.title;
  const act = () => props.item.report.activity;
  const msg = () => props.item.message;
  const showSession = () => sessions().length > 1 && !!msg() && session() && session() !== title();
  const tone = () => ACTIVITY_TONE[act()];
  const sub = () => (props.selected ? "text-shortcut-selected" : "text-fg-secondary");
  return (
    <PanelItem testID={`activity-${props.item.source}-${props.item.pane.id}`} role="button" height={size.activityRow}
      label={`${title()}, ${act() === "Idle" ? t("activity.bell") : activityLabel(act())}, ${session()}`}
      hint={[title(), session(), msg()].filter(Boolean).join("\n")}
      selected={props.selected} onPress={props.onPress}>
      <ProgramTile pane={props.item.pane} size={22}
        kind={props.item.source === "view" ? paneView(props.item.pane.id)?.program() : identifyProgram(props.item.pane)} />
      <View class="flex-1 min-w-0 gap-0.5">
        <View class="flex-row items-baseline gap-1.5 min-w-0">
          <Text class={`flex-1 line-clamp-1 text-[13px] font-medium ${props.selected ? "text-selection-row-foreground" : "text-foreground"}`}>{title()}</Text>
          {showSession() ? (
            <Text class={`max-w-[42%] line-clamp-1 text-[11px] ${sub()}`} style={{ textOverflow: "ellipsis-middle" }}>
              {session()}
            </Text>
          ) : null}
        </View>
        <Text class={`line-clamp-1 text-[11px] ${sub()}`}>{msg() || session()}</Text>
      </View>
      <View class="items-end gap-1 shrink-0">
        {act() === "Idle" ? <Icon name="bell" size={12} tone={props.selected ? "selection-row-foreground" : "fg-secondary"} /> : act() === "Working" ? (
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
          <View class="w-2 h-2 rounded-full" style={{ backgroundColor: color(tone()) }} />
        )}
        {props.item.report.ageMs != null ? (
          <Text class={`text-[11px] ${sub()}`} style={{ fontVariant: ["tabular-nums"] }}>{age(props.item.report.ageMs)}</Text>
        ) : null}
      </View>
    </PanelItem>
  );
}
