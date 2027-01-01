// Rex-inspired persistent Left Sidebar Inbox view for OMG 1.0.
//
// Shows each open tab once. Status is the default view. Group and Host
// are alternate views. The icon menu handles grouping within sections,
// sorting, flat mode and filtering. Clicking any row jumps straight to that
// session/tab/pane (revealing hidden Tab Groups) without closing Inbox mode.
// Keyboard navigation (`↑`/`↓`, `Enter`, `Esc`, `/`) is strictly focus-scoped
// so terminal typing is never intercepted while Inbox stays open in the rail.

import { cleanup, computed, effect, keymap, Scroll, signal, Text, untracked, View, type InputRef, type ViewRef } from "nsh";
import { Toolbar, type OpenChangeReason } from "nsh/base";
import { Icon as NshIcon } from "nsh-icon";
import {
  Briefcase,
  Code2,
  Cpu,
  Flame,
  Folder,
  Globe,
  House,
  Layers,
  Rocket,
  Sparkles,
  Star,
  Terminal,
} from "nsh-icon-lucide";
import { identifyProgram } from "../ui/program";
import { paneView } from "../extensions/pane";
import type { TabGroupIconName } from "../extensions/tab-groups/model";
import { appearance } from "../state/appearance";
import { t } from "../state/i18n";
import { hostKey } from "../state/sshHosts";
import { sidebarSide } from "../state/sidebar";
import {
  defaultInboxStore,
  formatInboxAge,
  holdInboxOrder,
  INBOX_TICK_MS,
  startInbox,
  type InboxGrouping,
  type InboxItem,
  type InboxOrderGroup,
  type InboxSection,
  type InboxSectionIcon,
  type InboxSortBy,
  type InboxStore,
} from "../state/inbox";
import { confirmClose, dialogsOpen, find, overlay } from "../state/ui";
import {
  color,
  colorTransition,
  Count,
  glassOn,
  Icon,
  IconButton,
  SidebarSortMenu,
  SidebarViewSwitch,
  ProgramTile,
  rowFill,
  SearchField,
  tooltip,
  translucent,
  type ColorToken,
} from "../ui";
import { shortPath } from "./titles";

export interface InboxSidebarProps {
  /** Reactive inbox store (defaults to the app-wide `defaultInboxStore`). */
  store?: InboxStore;
  /** Optional clock override for deterministic relative age formatting in tests. */
  now?: () => number;
  /** Override row activation (defaults to `store.jumpTo`). */
  onSelectPane?: (paneId: number) => void;
  /** Override Esc close (defaults to `store.closeInbox`). */
  onClose?: () => void;
  /** Reports when Inbox owns keyboard focus so the host can defer PTY refocus. */
  onFocusChange?: (focused: boolean) => void;
  /** Suspends Inbox keyboard shortcuts while an overlay or modal covers it. */
  keyboardSuspended?: boolean;
  /** Force the quiet inline filter bar visible (otherwise revealed via `/` or active query). */
  showFilter?: boolean;
  /** Focus the Inbox list on mount (also follows `store.focusRequest()`). */
  autoFocus?: boolean;
  testID?: string;
}

const GROUP_OPTIONS = [
  { value: "group", get label() { return t("inbox.groupGroup"); }, get accessibilityLabel() { return t("inbox.groupByGroup"); } },
  { value: "host", get label() { return t("inbox.groupHost"); }, get accessibilityLabel() { return t("inbox.groupByHost"); } },
] as const;

const SORT_OPTIONS = [
  { value: "updated", get label() { return t("inbox.sortUpdated"); } },
  { value: "created", get label() { return t("inbox.sortCreated"); } },
] as const;

const GROUP_GLYPHS: Readonly<Record<TabGroupIconName, string>> = {
  home: House,
  sparkles: Sparkles,
  code: Code2,
  rocket: Rocket,
  terminal: Terminal,
  layers: Layers,
  flame: Flame,
  globe: Globe,
  briefcase: Briefcase,
  folder: Folder,
  cpu: Cpu,
  star: Star,
};

function SectionGlyph(props: { icon: InboxSectionIcon }) {
  if (props.icon.kind === "group") {
    return (
      <NshIcon
        icon={GROUP_GLYPHS[props.icon.name]}
        size={12}
        strokeWidth={2.1}
        class="text-sidebar-label"
      />
    );
  }
  return <Icon name={props.icon.name} size={12} tone="sidebar-label" />;
}

function statusDotTone(item: InboxItem): ColorToken | null {
  if (item.state === "Blocked" || item.state === "Bell") return "status-blocked";
  if (item.state === "Error") return "status-error";
  if (item.state === "Working") return "status-working";
  if (item.state === "Done" && item.unread) return "status-done";
  return null;
}

function stateLabel(item: InboxItem, compact = false): string {
  switch (item.state) {
    case "Blocked": return t("inbox.needsAttention");
    case "Error": return t("activity.error");
    case "Bell": return t("inbox.notification");
    case "Working": return !compact && item.progress != null ? t("inbox.workingProgress", { progress: item.progress }) : t("activity.working");
    case "Done": return !compact && item.unread ? t("inbox.doneUnread") : t("activity.done");
    case "Idle": return t("activity.idle");
  }
}

function rowTitle(item: InboxItem): string {
  return item.titleHint ? [item.title, item.titleHint].join(" · ") : item.title;
}

/** Share common context in the one heading. Compute it after filtering and
 * hover stabilization, so it always describes the rows actually on screen. */
function labelSection(section: InboxSection, fields: InboxGrouping): InboxSection {
  if (fields.length < 2) return section;
  const { items } = section;
  const first = items[0]!;
  const group = fields.indexOf("group") > 0;
  const host = fields.indexOf("host") > 0;
  const sameGroup = group && items.every(i => i.groupId === first.groupId);
  const firstHost = hostKey(first.remoteHost ?? "");
  const sameHost = host && items.every(i => hostKey(i.remoteHost ?? "") === firstHost);
  const hostName = (item: InboxItem) => item.remoteHost ? item.hostLabel : t("common.local");
  const join = (...parts: string[]) => parts.filter((v, i) => v && parts.indexOf(v) === i).join(" · ");
  const title = join(section.title, sameGroup ? first.groupName : "", sameHost ? hostName(first) : "");
  const rowGroup = group && !sameGroup;
  const rowHost = host && !sameHost;
  if (!rowGroup && !rowHost) return { ...section, title };
  return {
    ...section, title,
    items: items.map(item => ({
      ...item,
      subtitle: join(rowGroup ? item.groupName : "", rowHost ? hostName(item) : "", item.subtitle),
    })),
  };
}

function rowSubtitle(item: InboxItem, inlineStatus: boolean): string {
  // A group, host or flat view has no status headings. Keep progress in its
  // dedicated slot and the unread indicator on the program tile.
  const status = inlineStatus ? stateLabel(item, true) : "";
  const detail = item.bucket === "attention" || item.bucket === "working" ? item.message : "";
  return [status, item.subtitle, detail !== item.title ? detail : ""]
    .filter((part, i, parts) => part && parts.indexOf(part) === i).join(" · ");
}

function rowTooltipText(item: InboxItem): string {
  const location = item.remote
    ? item.pane.cwd || item.remoteHost || ""
    : item.pane.cwd
      ? shortPath(item.pane.cwd)
      : "";
  const splitNote = item.paneCount > 1 ? t("inbox.panesInTab", { count: item.paneCount }) : "";
  const groupNote = item.groupName ? t("inbox.groupNote", { name: item.groupName }) : "";
  const lines = [
    rowTitle(item),
    stateLabel(item),
    splitNote,
    item.message && item.message !== item.title ? item.message : "",
    groupNote,
    item.subtitle,
    location && location !== item.subtitle && location !== item.title ? location : "",
  ].filter(Boolean);
  return lines.join("\n");
}

function InboxHeaderBar(props: {
  groupBy: InboxGrouping;
  sortBy: InboxSortBy;
  onGroupBy: (next: InboxGrouping) => void;
  onSortBy: (next: InboxSortBy) => void;
  onOpenFilter: () => void;
  menuOpen: boolean;
  onMenuChange: (open: boolean, reason: OpenChangeReason) => void;
  onToolbarFocus: (focused: boolean) => void;
}) {
  // Only the outer field controls the capsule, including for saved combinations.
  const selectedView = () => GROUP_OPTIONS.find(o => o.value === props.groupBy[0])?.value;
  const viewOptions = computed(() => {
    const fields = props.groupBy;
    const outer = fields[0];
    const inside = GROUP_OPTIONS.filter(o => outer === "status" || (outer === "group" && o.value === "host"));
    return [
      ...inside.map(({ value }) => ({
        id: value,
        label: value === "group" ? t("inbox.clusterGroup") : t("inbox.clusterHost"),
        checked: fields.includes(value),
        onSelect: () => props.onGroupBy(fields.includes(value)
          ? fields.filter(f => f !== value) : [...fields, value]),
      })),
      {
        id: "flat", label: t("inbox.flat"), checked: !outer, closeOnSelect: true,
        onSelect: () => props.onGroupBy(outer ? [] : ["status"]),
      },
    ];
  });
  const field = () => props.sortBy === "updated" ? t("inbox.sortUpdated") : t("inbox.sortCreated");
  cleanup(() => props.onToolbarFocus(false));
  return (
    <Toolbar
      accessibilityLabel={t("inbox.groupBy")}
      class="h-8 px-2.5 flex-row items-center justify-between shrink-0"
      onFocusIn={() => props.onToolbarFocus(true)}
      onFocusOut={() => props.onToolbarFocus(false)}
    >
      <SidebarViewSwitch
        testID="inbox-group"
        label={t("inbox.groupBy")}
        options={GROUP_OPTIONS}
        value={selectedView()}
        resetLabel={t("inbox.resetView")}
        onChange={view => props.onGroupBy([view ?? "status"])}
      />
      <SidebarSortMenu
        testID="inbox-sort"
        label={t("inbox.sortBy", { field: field() })}
        filterLabel={t("inbox.filterPlaceholder")}
        value={props.sortBy}
        options={SORT_OPTIONS}
        viewOptions={viewOptions()}
        onChange={props.onSortBy}
        onFilter={props.onOpenFilter}
        open={props.menuOpen}
        onOpenChange={props.onMenuChange}
      />
    </Toolbar>
  );
}

function InboxRow(props: {
  item: InboxItem;
  inlineStatus: boolean;
  cursor: boolean;
  nowMs: number;
  onSelect: (item: InboxItem) => void;
  onDismiss: (item: InboxItem) => void;
}) {
  const hovered = signal(false);
  let el: ViewRef | undefined;
  const lit = computed(() => props.item.active);
  let wasActive = untracked(lit);
  let hadCursor = untracked(() => props.cursor);

  // Reports rebuild the row data. Only a change of selection should scroll
  // the list, even if the cursor moves onto an already active tab.
  effect(() => {
    const active = lit();
    const cursor = props.cursor;
    if ((active && !wasActive) || (cursor && !hadCursor)) {
      el?.reveal({ vertical: "nearest", animated: false });
    }
    wasActive = active;
    hadCursor = cursor;
  });

  const dotTone = () => statusDotTone(props.item);
  const subtitle = () => rowSubtitle(props.item, props.inlineStatus);
  const ageText = () => formatInboxAge(props.item.timestamp, props.nowMs);
  const hintSide = () => (sidebarSide() === "left" ? "right" : "left");
  const showProgress = () => props.item.bucket === "working" && props.item.progress != null;
  const emphasized = () =>
    lit() ||
    hovered() ||
    props.item.unread ||
    props.item.bucket === "attention" ||
    props.item.bucket === "working";

  const labelTone = () => lit() ? "text-sidebar-label-selected" : "text-sidebar-label";
  const rowStyle = () => ({
    ...colorTransition(),
    backgroundColor: rowFill(lit(), hovered()),
    borderColor: props.cursor ? color("ring") : "transparent",
  });

  return (
    <View
      testID={`inbox-row-${props.item.tabId}`}
      ref={(r) => { el = r; }}
      role="button"
      accessibilityLabel={`${rowTitle(props.item)}, ${stateLabel(props.item)}, ${props.item.subtitle}`}
      accessibilityDescription={props.item.message || undefined}
      accessibilityState={{ selected: lit() }}
      tooltip={tooltip(rowTooltipText(props.item), hintSide(), "start")}
      class="h-[44px] flex-row items-center gap-2.5 px-2 rounded-[8px] border"
      style={rowStyle()}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onPress={() => props.onSelect(props.item)}
    >
      {/* Left: 22x22 urgent/primary program tile + subtle status/unread dot */}
      <View class="w-[22px] h-[22px] shrink-0 items-center justify-center relative">
        <ProgramTile
          pane={props.item.pane}
          kind={props.item.source === "terminal" ? identifyProgram(props.item.pane)
            : props.item.source === "view" ? paneView(props.item.pane.id)?.program() : undefined}
          size={22}
          radius={6}
          colored={
            lit() ||
            props.item.bucket === "attention" ||
            props.item.bucket === "working" ||
            props.item.unread
          }
        />
        {dotTone() ? (
          <View
            testID={`inbox-dot-${props.item.tabId}`}
            class="absolute -right-[2px] -bottom-[2px] rounded-full"
            style={{
              width: 8,
              height: 8,
              backgroundColor: color(dotTone()!),
              borderWidth: 1.5,
              borderColor: color("sidebar"),
              animationName: props.item.state === "Working" ? "pulse" : undefined,
              animationDuration: 1400,
              animationIterationCount: "infinite",
            }}
          />
        ) : null}
      </View>

      {/* Middle: concise tab title (+ quiet split count) + session/host/message subtitle */}
      <View class="flex-1 min-w-0 justify-center gap-[1px]">
        <View class="flex-row items-center gap-1 min-w-0">
          <Text
            testID={`inbox-title-${props.item.tabId}`}
            class="flex-1 min-w-0 line-clamp-1 text-[12.5px] font-medium text-foreground"
            style={{ opacity: emphasized() ? 1 : 0.85, textOverflow: props.item.titleHint ? "ellipsis-middle" : "ellipsis" }}
          >
            {rowTitle(props.item)}
          </Text>
          {props.item.paneCount > 1 ? (
            <View
              testID={`inbox-panes-${props.item.tabId}`}
              class="px-1 h-[15px] rounded-[4px] items-center justify-center shrink-0"
              style={{
                backgroundColor: translucent(color("foreground"), appearance() === "dark" ? 0.065 : 0.055),
              }}
            >
              <Text
                class={`text-[10px] font-medium ${labelTone()}`}
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {String(props.item.paneCount)}
              </Text>
            </View>
          ) : null}
        </View>
        <Text
          testID={`inbox-subtitle-${props.item.tabId}`}
          class={`line-clamp-1 text-[11px] ${labelTone()}`}
        >
          {subtitle()}
        </Text>
      </View>

      {/* Right: fixed trailing column for age + dedicated non-truncating Working % (or hover dismiss x) */}
      <View class="min-w-7 items-end justify-center shrink-0 gap-[1px]">
        {hovered() && props.item.dismissible ? (
          <IconButton
            testID={`inbox-dismiss-${props.item.tabId}`}
            variant="tab"
            icon="close"
            size={12}
            focusable={false}
            hintAlign={sidebarSide() === "right" ? "end" : "start"}
            label={t("inbox.dismissItem", { title: rowTitle(props.item) })}
            tooltip={t("inbox.clearStatus")}
            onPress={() => props.onDismiss(props.item)}
          />
        ) : (
          <>
            <Text
              testID={`inbox-age-${props.item.tabId}`}
              class={`text-[11px] ${labelTone()}`}
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {ageText()}
            </Text>
            {showProgress() ? (
              <Text
                testID={`inbox-progress-${props.item.tabId}`}
                class="text-[10.5px] font-medium text-status-working"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {`${props.item.progress}%`}
              </Text>
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}

interface SectionMeta {
  kind: InboxSection["kind"];
  bucket?: InboxSection["bucket"];
  title: string;
  icon?: InboxSectionIcon;
}

export function InboxSidebar(props: InboxSidebarProps) {
  const store = props.store ?? defaultInboxStore;
  const clock = props.now ?? (() => Date.now());

  // If mounting the default app store directly without App.tsx having called
  // `startInbox()` yet, ensure live reconciliation is running.
  if (!props.store) {
    startInbox();
  }

  const nowMs = signal(clock());
  const timer = setInterval(() => nowMs.set(clock()), INBOX_TICK_MS);
  cleanup(() => clearInterval(timer));
  const currentNow = () => (nowMs(), clock());

  const cursor = signal<number | null>(null);
  const listHovered = signal(false);
  const panelFocused = signal(false);
  const filterOpen = signal(false);
  const filterFocused = signal(false);
  const menuOpen = signal(false);
  const toolbarFocused = signal(false);

  let rootRef: ViewRef | undefined;
  let filterInputRef: InputRef | undefined;
  let heldOrder: InboxOrderGroup[] = [];
  let heldMeta = new Map<string, SectionMeta>();
  let lastGroupBy = untracked(store.groupBy);
  let lastSortBy = untracked(store.sortBy);
  let restoringFocus = false;
  let restoreTimer: ReturnType<typeof setTimeout> | null = null;

  const setFocused = (next: boolean) => {
    if (untracked(panelFocused) === next) return;
    panelFocused.set(next);
    props.onFocusChange?.(next);
  };

  cleanup(() => {
    if (restoreTimer) clearTimeout(restoreTimer);
    if (untracked(panelFocused)) props.onFocusChange?.(false);
  });

  // Focus the list on explicit open requests (`toggleInbox()` / `openInbox()`) or `autoFocus`.
  let lastFocusReq = untracked(store.focusRequest);
  if (props.autoFocus) {
    const focusTimer = setTimeout(() => rootRef?.focus(), 0);
    cleanup(() => clearTimeout(focusTimer));
  }
  effect(() => {
    const req = store.focusRequest();
    if (req <= lastFocusReq) return;
    lastFocusReq = req;
    const focusTimer = setTimeout(() => rootRef?.focus(), 0);
    cleanup(() => clearTimeout(focusTimer));
  });

  // OMG 0.x pointer-hold stability: keep surviving tab rows stationary while
  // hovered, while immediately re-laying out when grouping or sorting changes.
  const orderedSections = computed<InboxSection[]>(() => {
    const fresh = store.sections();
    const query = store.filter().trim();
    const curGroupBy = store.groupBy();
    const curSortBy = store.sortBy();
    const viewChanged = curGroupBy !== lastGroupBy || curSortBy !== lastSortBy;
    lastGroupBy = curGroupBy;
    lastSortBy = curSortBy;

    const freshOrder: InboxOrderGroup[] = fresh.map((s) => ({
      id: s.id,
      tabIds: s.items.map((i) => i.tabId),
    }));
    const freshMeta = new Map<string, SectionMeta>();
    for (const s of fresh) {
      freshMeta.set(s.id, { kind: s.kind, bucket: s.bucket, title: s.title, icon: s.icon });
    }

    if (!listHovered() || heldOrder.length === 0 || query.length > 0 || viewChanged) {
      heldOrder = freshOrder;
      heldMeta = freshMeta;
      return fresh;
    }

    const byTabId = new Map<number, InboxItem>();
    for (const s of fresh) {
      for (const item of s.items) byTabId.set(item.tabId, item);
    }

    const merged = holdInboxOrder(freshOrder, heldOrder);
    heldOrder = merged;
    const out: InboxSection[] = [];
    for (const group of merged) {
      const items = group.tabIds
        .map((id) => byTabId.get(id))
        .filter((item): item is InboxItem => item != null);
      if (items.length > 0) {
        const meta = freshMeta.get(group.id) ?? heldMeta.get(group.id);
        const sectionMeta: SectionMeta = meta ?? { kind: curGroupBy[0] ?? "flat", title: group.id };
        heldMeta.set(group.id, sectionMeta);
        out.push({
          id: group.id,
          kind: sectionMeta.kind,
          bucket: sectionMeta.bucket,
          title: sectionMeta.title,
          icon: sectionMeta.icon,
          items,
        });
      }
    }
    return out;
  });

  const displayedSections = computed(() => orderedSections().map(s => labelSection(s, store.groupBy())));
  const flatItems = computed<InboxItem[]>(() => displayedSections().flatMap((s) => s.items));

  const showFilterBar = computed(
    () => !!props.showFilter || filterOpen() || store.filter().length > 0,
  );

  const suspended = computed(
    () =>
      menuOpen() ||
      !!props.keyboardSuspended ||
      overlay() !== null ||
      find() !== null ||
      dialogsOpen() > 0 ||
      confirmClose() !== null,
  );

  const activateItem = (item: InboxItem) => {
    cursor.set(null);
    if (props.onSelectPane) {
      props.onSelectPane(item.paneId);
      store.markTabRead(item.tabId);
    } else {
      store.jumpTo(item.paneId);
    }
  };

  const dismissItem = (item: InboxItem) => {
    const rows = untracked(flatItems);
    const idx = rows.findIndex((r) => r.tabId === item.tabId);
    // Allow the explicitly dismissed tab to relocate immediately from Done -> Idle
    // even while the pointer hovers the list; all other rows stay stationary.
    heldOrder = heldOrder
      .map((g) => ({ id: g.id, tabIds: g.tabIds.filter((id) => id !== item.tabId) }))
      .filter((g) => g.tabIds.length > 0);
    store.dismissTab(item.tabId);
    if (untracked(cursor) === item.tabId) {
      const next = rows[idx + 1] ?? rows[idx - 1] ?? null;
      cursor.set(next ? next.tabId : null);
    }
  };

  const clearDone = (visible: InboxItem[]) => {
    // Filtered-out or newly regrouped tabs are outside this header's scope.
    const clearedIds = new Set(visible.filter(i => i.bucket === "done").map(i => i.tabId));
    heldOrder = heldOrder
      .map((g) => ({ id: g.id, tabIds: g.tabIds.filter((id) => !clearedIds.has(id)) }))
      .filter((g) => g.tabIds.length > 0);
    store.clearDone(clearedIds);
    const cur = untracked(cursor);
    if (cur != null && !untracked(flatItems).some((r) => r.tabId === cur)) {
      cursor.set(untracked(flatItems)[0]?.tabId ?? null);
    }
  };

  const closeInboxView = () => {
    filterOpen.set(false);
    store.setFilter("");
    cursor.set(null);
    if (props.onClose) props.onClose();
    else store.closeInbox();
  };

  const moveCursor = (delta: number) => {
    const rows = untracked(flatItems);
    if (rows.length === 0) {
      cursor.set(null);
      return;
    }
    const cur = untracked(cursor);
    let index = cur == null ? rows.findIndex((r) => r.active) : rows.findIndex((r) => r.tabId === cur);
    if (index === -1) {
      index = delta > 0 ? 0 : rows.length - 1;
    } else {
      index = Math.max(0, Math.min(rows.length - 1, index + delta));
    }
    cursor.set(rows[index]!.tabId);
  };

  const openInlineFilter = () => {
    // Keep focus in the sidebar as the filter replaces its menu trigger.
    // The menu may unmount before it can report its own close event.
    if (untracked(menuOpen)) prepareFocusRestore();
    menuOpen.set(false);
    filterOpen.set(true);
    setTimeout(() => filterInputRef?.focus(), 0);
  };

  // Closing the popup can report focus-out before the list, trigger or
  // filter receives focus. Avoid refocusing the terminal in between.
  const prepareFocusRestore = () => {
    restoringFocus = true;
    if (restoreTimer) clearTimeout(restoreTimer);
    setFocused(true);
    restoreTimer = setTimeout(() => {
      restoreTimer = null;
      restoringFocus = false;
    }, 100);
  };

  const focusList = () => {
    prepareFocusRestore();
    rootRef?.focus();
  };

  const closeInlineFilter = () => {
    store.setFilter("");
    filterOpen.set(false);
    filterFocused.set(false);
    focusList();
  };

  let keyboardMenu = false;
  const changeMenu = (open: boolean, reason: OpenChangeReason) => {
    menuOpen.set(open);
    if (open) {
      keyboardMenu = untracked(toolbarFocused);
      setFocused(true);
      // A pointer opens the menu without focusing an item. Move the native
      // focus off the terminal so its key bindings can't consume menu keys.
      if (!keyboardMenu) rootRef?.focus();
    } else if (reason === "focus") {
      // Tab can land within the toolbar. The root reports an actual exit.
      return;
    } else if (reason === "pressOutside" || reason === "backdropPress") {
      setFocused(false);
    } else if (keyboardMenu) {
      // NSH moves focus from the closing popup back to its trigger.
      prepareFocusRestore();
    } else {
      focusList();
    }
  };

  const activateFilteredOrSelected = () => {
    const rows = untracked(flatItems);
    const cur = untracked(cursor);
    const target = rows.find((r) => r.tabId === cur) ?? rows[0];
    if (target) activateItem(target);
  };

  // Focus-scoped keyboard navigation: zero bindings active when focus is in a terminal.
  effect(() => {
    if (suspended()) return;
    const inFilter = filterFocused();
    const inPanel = panelFocused();
    if (!inFilter && !inPanel) return;

    const offs: Array<() => void> = [];
    const bind = (
      key: string,
      fn: () => void,
      opts: { when?: "always" | "notEditing"; repeat?: boolean; overFocused?: boolean } = {},
    ) => {
      try {
        offs.push(keymap.bind(key, fn, opts));
      } catch {
        // Ignore platform-reserved keys safely.
      }
    };

    if (inFilter) {
      bind("escape", () => {
        if (untracked(store.filter).length > 0) {
          store.setFilter("");
        } else {
          closeInlineFilter();
        }
      }, { when: "always", overFocused: true });
      bind("down", () => {
        moveCursor(1);
        rootRef?.focus();
      }, { when: "always", overFocused: true, repeat: true });
      bind("up", () => {
        moveCursor(-1);
        rootRef?.focus();
      }, { when: "always", overFocused: true, repeat: true });
      bind("enter", activateFilteredOrSelected, { when: "always", overFocused: true });
    } else {
      // The focused toolbar owns arrows and Enter, including the sort trigger.
      if (!toolbarFocused()) {
        bind("down", () => moveCursor(1), { when: "always", overFocused: true, repeat: true });
        bind("up", () => moveCursor(-1), { when: "always", overFocused: true, repeat: true });
        bind("enter", () => {
          const rows = untracked(flatItems);
          const cur = untracked(cursor);
          const target = rows.find((r) => r.tabId === cur) ?? rows.find((r) => r.active) ?? rows[0];
          if (target) activateItem(target);
        }, { when: "always", overFocused: true });
        bind("backspace", () => {
          const cur = untracked(cursor);
          if (cur == null) return;
          const target = untracked(flatItems).find((r) => r.tabId === cur);
          if (target?.dismissible) dismissItem(target);
        }, { when: "notEditing", overFocused: true });
      }
      bind("escape", () => {
        if (untracked(store.filter).length > 0) {
          store.setFilter("");
        } else if (untracked(filterOpen) && !props.showFilter) {
          closeInlineFilter();
        } else {
          closeInboxView();
        }
      }, { when: "always", overFocused: true });
      bind("/", openInlineFilter, { when: "notEditing", overFocused: true });
    }

    cleanup(() => {
      for (const off of offs) off();
    });
  });

  const isEmpty = computed(() => displayedSections().length === 0);
  const hasFilterQuery = computed(() => store.filter().trim().length > 0);

  return (
    <View
      testID={props.testID ?? "inbox-sidebar"}
      ref={(r) => { rootRef = r; }}
      focusable
      accessibilityLabel={t("inbox.title")}
      class="flex-1 min-h-0 min-w-0"
      onFocusIn={() => {
        if (restoringFocus) {
          restoringFocus = false;
          if (restoreTimer) {
            clearTimeout(restoreTimer);
            restoreTimer = null;
          }
        }
        setFocused(true);
      }}
      onFocusOut={() => {
        filterFocused.set(false);
        if (restoringFocus || untracked(menuOpen)) return;
        cursor.set(null);
        setFocused(false);
      }}
    >
      <View testID="inbox-header" class="h-8 shrink-0 justify-center">
        <If when={showFilterBar()} else={
          <InboxHeaderBar
            groupBy={store.groupBy()}
            sortBy={store.sortBy()}
            onGroupBy={(next) => {
              store.setGroupBy(next);
              if (!untracked(toolbarFocused) && !untracked(menuOpen)) focusList();
            }}
            onSortBy={(next) => store.setSortBy(next)}
            onOpenFilter={openInlineFilter}
            menuOpen={menuOpen()}
            onMenuChange={changeMenu}
            onToolbarFocus={toolbarFocused.set}
          />
        }>
          <View class="px-2.5 shrink-0">
            <SearchField
              testID="inbox-filter"
              variant="toolbar"
              placeholder={t("inbox.filterPlaceholder")}
              value={store.filter()}
              inputRef={(r) => { filterInputRef = r; }}
              onChange={(value) => {
                store.setFilter(value);
                cursor.set(null);
              }}
              onSubmit={activateFilteredOrSelected}
              onClear={() => {
                store.setFilter("");
                cursor.set(null);
                filterInputRef?.focus();
              }}
              onDismiss={props.showFilter ? undefined : closeInlineFilter}
              clearTestID="inbox-filter-clear"
              dismissTestID="inbox-filter-dismiss"
              onFocus={() => {
                setFocused(true);
                filterFocused.set(true);
              }}
              onBlur={() => filterFocused.set(false)}
            />
          </View>
        </If>
      </View>

      <Scroll
        testID="inbox-list"
        class="flex-1 mx-1 rounded-[12px]"
        onMouseEnter={() => listHovered.set(true)}
        onMouseLeave={() => listHovered.set(false)}
      >
        <View class="px-[3px] pt-0.5 pb-2">
          <If
            when={isEmpty()}
            else={
              <Each of={displayedSections()} key={(s) => s.id}>
                {(s, sectionIdx) => (
                  <View testID={`inbox-section-${s().id}`} class={sectionIdx() > 0 ? "mt-3" : "mt-0.5"}>
                    <If when={s().kind !== "flat"}>
                      <View class="h-7 flex-row items-center px-2 gap-1.5">
                        {s().icon ? (
                          <View class="w-3.5 h-3.5 items-center justify-center shrink-0">
                            <SectionGlyph icon={s().icon!} />
                          </View>
                        ) : null}
                        <Text
                          testID={`inbox-section-title-${s().id}`}
                          role="header"
                          tooltip={tooltip(s().title, "bottom", "start")}
                          class="flex-1 min-w-0 line-clamp-1 text-[11.5px] font-medium text-sidebar-label"
                        >
                          {s().title}
                        </Text>
                        {s().id === "done" ? (
                          <View
                            testID="inbox-clear-done"
                            role="button"
                            accessibilityLabel={t("inbox.clearDone")}
                            class={`px-1.5 py-0.5 rounded-[4px] ${glassOn() ? "hover:bg-glass-hover" : "hover:bg-tab-hover"}`}
                            style={colorTransition()}
                            onPress={() => clearDone(s().items)}
                          >
                            <Text class="text-[11px] font-medium text-sidebar-label">{t("common.clear")}</Text>
                          </View>
                        ) : s().id === "attention" ? (
                          <Count tone="sidebar-label" testID="inbox-attention-count" value={s().items.length} />
                        ) : s().id === "idle" ? (
                          <Count tone="sidebar-label" testID="inbox-idle-count" value={s().items.length} />
                        ) : s().kind !== "status" ? (
                          <Count tone="sidebar-label" testID={`inbox-section-count-${s().id}`} value={s().items.length} />
                        ) : null}
                      </View>
                    </If>
                    <View class="gap-0.5">
                      <Each of={s().items} key={(item) => item.tabId}>
                        {(item) => (
                          <InboxRow
                            item={item()}
                            inlineStatus={s().kind !== "status"}
                            cursor={panelFocused() && !filterFocused() && cursor() === item().tabId}
                            nowMs={currentNow()}
                            onSelect={activateItem}
                            onDismiss={dismissItem}
                          />
                        )}
                      </Each>
                    </View>
                  </View>
                )}
              </Each>
            }
          >
            <View testID="inbox-empty" class="px-4 pt-12 pb-6 items-center gap-1.5">
              <Text testID="inbox-empty-title" class="text-[13px] font-medium text-fg-secondary text-center">
                {hasFilterQuery() ? t("inbox.noMatching") : t("inbox.empty")}
              </Text>
              <Text testID="inbox-empty-subtitle" class="text-[11.5px] text-sidebar-label text-center">
                {hasFilterQuery()
                  ? t("inbox.noMatchingSubtitle")
                  : t("inbox.emptySubtitle")}
              </Text>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
