// Rex-inspired persistent Left Sidebar Inbox view for OMG 1.0.
//
// Starts directly with quiet section headings (`Needs Attention`, `Working`,
// `Done`) and zero bloated chrome. Clicking any row jumps straight to that
// session/tab/pane (revealing hidden Tab Groups) without closing Inbox mode.
// Keyboard navigation (`↑`/`↓`, `Enter`, `Esc`, `/`) is strictly focus-scoped
// so terminal typing is never intercepted while Inbox stays open in the rail.

import { cleanup, computed, effect, keymap, Scroll, signal, Text, untracked, View, type InputRef, type ViewRef } from "nsh";
import { appearance } from "../state/appearance";
import { sidebarSide } from "../state/sidebar";
import {
  defaultInboxStore,
  formatInboxAge,
  holdInboxOrder,
  INBOX_TICK_MS,
  startInbox,
  type InboxBucket,
  type InboxItem,
  type InboxOrderGroup,
  type InboxSection,
  type InboxStore,
} from "../state/inbox";
import { confirmClose, dialogsOpen, find, overlay } from "../state/ui";
import {
  color,
  colorTransition,
  Count,
  glassOn,
  IconButton,
  ProgramTile,
  rowFill,
  SearchField,
  tooltip,
  translucent,
  type ColorToken,
} from "../ui";
import { shortPath } from "./titles";
import { selectedGlassSurface, subtleHoverFill } from "./tabMove";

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

const SECTION_TITLES: Record<InboxBucket, string> = {
  attention: "Needs Attention",
  working: "Working",
  done: "Done",
};

function statusDotTone(item: InboxItem): ColorToken | null {
  if (item.state === "Blocked" || item.state === "Bell") return "status-blocked";
  if (item.state === "Error") return "status-error";
  if (item.state === "Working") return "status-working";
  if (item.state === "Done" && item.unread) return "status-done";
  return null;
}

function stateLabel(item: InboxItem): string {
  switch (item.state) {
    case "Blocked": return "Needs Attention";
    case "Error": return "Error";
    case "Bell": return "Notification";
    case "Working": return item.progress != null ? `Working · ${item.progress}%` : "Working";
    case "Done": return item.unread ? "Done · Unread" : "Done";
  }
}

function rowSubtitle(item: InboxItem): string {
  if (item.bucket === "done") return item.subtitle;
  const parts: string[] = [];
  if (item.subtitle) parts.push(item.subtitle);
  if (item.message && item.message !== item.title) {
    parts.push(item.message);
  }
  return parts.join(" · ") || item.subtitle;
}

function rowTooltipText(item: InboxItem): string {
  const location = item.remote
    ? item.pane.cwd || item.remoteHost || ""
    : item.pane.cwd
      ? shortPath(item.pane.cwd)
      : "";
  const splitNote = item.paneCount > 1 ? `${item.paneCount} panes in tab` : "";
  const lines = [
    item.title,
    stateLabel(item),
    splitNote,
    item.message && item.message !== item.title ? item.message : "",
    item.subtitle,
    location && location !== item.subtitle && location !== item.title ? location : "",
  ].filter(Boolean);
  return lines.join("\n");
}

function InboxRow(props: {
  item: InboxItem;
  cursor: boolean;
  nowMs: number;
  onSelect: (item: InboxItem) => void;
  onDismiss: (item: InboxItem) => void;
}) {
  const hovered = signal(false);
  let el: ViewRef | undefined;
  let initialized = false;

  effect(() => {
    const selected = props.cursor || props.item.active;
    if (!initialized) {
      initialized = true;
      return;
    }
    if (selected) {
      el?.reveal({ vertical: "nearest", animated: false });
    }
  });

  const lit = () => props.item.active;
  const dotTone = () => statusDotTone(props.item);
  const subtitle = () => rowSubtitle(props.item);
  const ageText = () => formatInboxAge(props.item.timestamp, props.nowMs);
  const hintSide = () => (sidebarSide() === "left" ? "right" : "left");
  const showProgress = () => props.item.bucket === "working" && props.item.progress != null;

  const rowStyle = () => {
    if (lit()) {
      return glassOn()
        ? { ...colorTransition(), ...selectedGlassSurface() }
        : { ...colorTransition(), backgroundColor: color("tab"), borderColor: color("tab-border") };
    }
    if (props.cursor) {
      return {
        ...colorTransition(),
        backgroundColor: rowFill(true),
        borderColor: "transparent",
      };
    }
    return {
      ...colorTransition(),
      backgroundColor: hovered() ? subtleHoverFill() : "transparent",
      borderColor: "transparent",
    };
  };

  return (
    <View
      testID={`inbox-row-${props.item.tabId}`}
      ref={(r) => { el = r; }}
      role="button"
      accessibilityLabel={`${props.item.title}, ${stateLabel(props.item)}, ${props.item.subtitle}`}
      accessibilityDescription={props.item.message || undefined}
      accessibilityState={{ selected: lit() || props.cursor }}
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
          size={22}
          radius={6}
          colored={lit() || props.item.bucket !== "done" || props.item.unread}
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
            style={{ opacity: lit() || hovered() || props.item.unread || props.item.bucket !== "done" ? 1 : 0.85 }}
          >
            {props.item.title}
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
                class="text-[10px] font-medium text-fg-muted"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {String(props.item.paneCount)}
              </Text>
            </View>
          ) : null}
        </View>
        <Text
          testID={`inbox-subtitle-${props.item.tabId}`}
          class="line-clamp-1 text-[11px] text-fg-muted"
        >
          {subtitle()}
        </Text>
      </View>

      {/* Right: fixed trailing column for age + dedicated non-truncating Working % (or hover dismiss x) */}
      <View class="min-w-7 items-end justify-center shrink-0 gap-[1px]">
        {hovered() && props.item.dismissible ? (
          <IconButton
            testID={`inbox-dismiss-${props.item.tabId}`}
            variant="pane"
            icon="close"
            size={12}
            focusable={false}
            hintAlign={sidebarSide() === "right" ? "end" : "start"}
            label={`Dismiss ${props.item.title}`}
            tooltip="Dismiss"
            onPress={() => props.onDismiss(props.item)}
          />
        ) : (
          <>
            <Text
              testID={`inbox-age-${props.item.tabId}`}
              class="text-[11px] text-fg-muted"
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

  let rootRef: ViewRef | undefined;
  let filterInputRef: InputRef | undefined;
  let heldOrder: InboxOrderGroup[] = [];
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

  // OMG 0.x pointer-hold stability: keep surviving tab rows stationary while hovered.
  const displayedSections = computed<InboxSection[]>(() => {
    const fresh = store.sections();
    const query = store.filter().trim();
    const freshOrder: InboxOrderGroup[] = fresh.map((s) => ({
      id: s.id,
      tabIds: s.items.map((i) => i.tabId),
    }));

    if (!listHovered() || heldOrder.length === 0 || query.length > 0) {
      heldOrder = freshOrder;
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
        out.push({ id: group.id, title: SECTION_TITLES[group.id], items });
      }
    }
    return out;
  });

  const flatItems = computed<InboxItem[]>(() => displayedSections().flatMap((s) => s.items));

  const showFilterBar = computed(
    () => !!props.showFilter || filterOpen() || store.filter().length > 0,
  );

  const suspended = computed(
    () =>
      !!props.keyboardSuspended ||
      overlay() !== null ||
      find() !== null ||
      dialogsOpen() > 0 ||
      confirmClose() !== null,
  );

  const activateItem = (item: InboxItem) => {
    cursor.set(item.tabId);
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
    store.dismissTab(item.tabId);
    if (untracked(cursor) === item.tabId) {
      const next = rows[idx + 1] ?? rows[idx - 1] ?? null;
      cursor.set(next ? next.tabId : null);
    }
  };

  const clearDone = () => {
    store.clearDone();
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
    filterOpen.set(true);
    setTimeout(() => filterInputRef?.focus(), 0);
  };

  const closeInlineFilter = () => {
    // Keep panel focus steady across the filter input unmount so the async
    // `onFocusOut` from the departing `<Input>` does not cause `Panes.tsx` to
    // steal focus into the background terminal before `rootRef.focus()` lands.
    restoringFocus = true;
    if (restoreTimer) clearTimeout(restoreTimer);
    store.setFilter("");
    filterOpen.set(false);
    filterFocused.set(false);
    setFocused(true);
    rootRef?.focus();
    restoreTimer = setTimeout(() => {
      restoreTimer = null;
      restoringFocus = false;
    }, 100);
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
      bind("down", () => moveCursor(1), { when: "always", overFocused: true, repeat: true });
      bind("up", () => moveCursor(-1), { when: "always", overFocused: true, repeat: true });
      bind("enter", () => {
        const rows = untracked(flatItems);
        const cur = untracked(cursor);
        const target = rows.find((r) => r.tabId === cur) ?? rows.find((r) => r.active) ?? rows[0];
        if (target) activateItem(target);
      }, { when: "always", overFocused: true });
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
      bind("backspace", () => {
        const cur = untracked(cursor);
        if (cur == null) return;
        const target = untracked(flatItems).find((r) => r.tabId === cur);
        if (target?.dismissible) dismissItem(target);
      }, { when: "notEditing", overFocused: true });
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
      accessibilityLabel="Inbox"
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
        if (restoringFocus) return;
        setFocused(false);
      }}
    >
      <If when={showFilterBar()}>
        <View class="px-2 pt-1 pb-1.5 shrink-0">
          <SearchField
            testID="inbox-filter"
            variant="sidebar"
            placeholder="Filter inbox"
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
                    <View class="h-7 flex-row items-center px-2 gap-1.5">
                      <Text role="header" class="flex-1 text-[11.5px] font-medium text-fg-muted">
                        {s().title}
                      </Text>
                      {s().id === "done" ? (
                        <View
                          testID="inbox-clear-done"
                          role="button"
                          accessibilityLabel="Clear Done"
                          class={`px-1.5 py-0.5 rounded-[4px] ${glassOn() ? "hover:bg-glass-hover" : "hover:bg-tab-hover"}`}
                          style={colorTransition()}
                          onPress={clearDone}
                        >
                          <Text class="text-[11px] font-medium text-fg-muted">Clear</Text>
                        </View>
                      ) : s().id === "attention" ? (
                        <Count testID="inbox-attention-count" value={s().items.length} />
                      ) : null}
                    </View>
                    <View class="gap-0.5">
                      <Each of={s().items} key={(item) => item.tabId}>
                        {(item) => (
                          <InboxRow
                            item={item()}
                            cursor={cursor() === item().tabId}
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
                {hasFilterQuery() ? "No matching inbox items" : "No inbox activity"}
              </Text>
              <Text testID="inbox-empty-subtitle" class="text-[11.5px] text-fg-muted text-center">
                {hasFilterQuery()
                  ? "Try a different search term or press Esc to clear."
                  : "Working, waiting, and recently finished tabs appear here."}
              </Text>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
