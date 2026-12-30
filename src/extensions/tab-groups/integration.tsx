import { cleanup, computed, effect, keymap, platform, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Button as BaseButton, Input, Popover } from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import type { BuiltIn } from "../builtins";
import { currentTab } from "../../nex/client";
import { appearance } from "../../state/appearance";
import { fuzzyFilter } from "../../state/fuzzy";
import { settings } from "../../state/settings";
import { SidebarHeaderRoom, sidebarWidth } from "../../state/sidebar";
import { closeOverlay, confirmClose, dialogsOpen, openPalette, type PaletteItem } from "../../state/ui";
import {
  Button,
  color,
  colorTransition,
  EmptyRow,
  glassOn,
  Icon,
  IconButton,
  PanelFrame,
  PanelRow,
  PanelSearch,
  PanelSeparator,
  PickerButton,
  tooltip,
  translucent,
} from "../../ui";
import type { IconName } from "../../ui";
import { activeGroup, create, moveTo, previousGroup, remove, rename, running, startTabGroups, state, switchTo } from "./controller";
import { validName } from "./model";

const owner = "tab-groups";

type PopoverMode = null | "list" | "new" | "rename";

const popoverMode = signal<PopoverMode>(null);
const popoverFromList = signal(false);
const mountedControls = signal(0);

function sidebarShowing() {
  const s = settings();
  return mountedControls() > 0 && s.sidebarVisible && (s.toolbarLayout === "left" || s.toolbarLayout === "right");
}

function openAnchored(mode: Exclude<PopoverMode, null>, fromList = false) {
  closeOverlay();
  popoverFromList.set(fromList);
  popoverMode.set(mode);
}

function closeAnchored() {
  popoverMode.set(null);
  popoverFromList.set(false);
}

function nameGroup(options: { rename?: number; tab?: number } = {}) {
  const id = options.rename;
  if (options.tab == null && sidebarShowing()) {
    openAnchored(id != null ? "rename" : "new", false);
    return;
  }
  openPalette({
    kind: "builtin", owner,
    placeholder: id != null ? "Rename tab group…" : "New tab group name…",
    empty: q => !q.trim() ? "Type a group name" : validName([], q) ? "That name is already in use" : "Use a single line",
    rows: q => {
      const name = q.trim();
      if (!validName(state().groups, name, id)) return [];
      return [{
        key: "group-save", trailingReturn: true,
        label: id != null ? `Rename to “${name}”` : options.tab != null ? `Move tab to “${name}”` : `Create “${name}”`,
        run() {
          closeOverlay();
          if (id != null) rename(id, name);
          else create(name, options.tab);
        },
      }];
    },
  });
}

function askRemove() {
  const { id, name } = activeGroup();
  if (!id) return;
  closeAnchored();
  closeOverlay();
  confirmClose.set({
    title: `Remove tab group “${name}”?`,
    body: `Its tabs will move to “${state().groups[0].name}”. All programs will keep running.`,
    valid: () => running() && activeGroup().id === id && activeGroup().name === name,
    confirm: "Remove Group", run: () => remove(id),
  });
}

function pickGroup(tab?: number) {
  if (tab == null && sidebarShowing()) {
    openAnchored("list", false);
    return;
  }
  openPalette({
    kind: "builtin", owner,
    placeholder: tab == null ? "Switch tab group…" : "Move tab to group…",
    rows(q) {
      const { groups, active, membership } = state();
      const counts = new Map<number, number>();
      for (const id of Object.values(membership)) counts.set(id, (counts.get(id) ?? 0) + 1);
      const choices = tab == null ? groups : groups.filter(g => g.id !== membership[tab]);
      const rows: PaletteItem[] = fuzzyFilter(q, choices, g => g.name).map(({ item, match }) => {
        const n = counts.get(item.id) ?? 0;
        return {
          key: `group-${item.id}`, label: item.name, matches: match.indices, icon: "layers",
          check: item.id === active, detail: n === 1 ? "1 tab" : `${n} tabs`,
          run() {
            closeOverlay();
            if (tab == null) switchTo(item.id);
            else moveTo(tab, item.id);
          },
        };
      });
      const name = q.trim();
      if (!name || validName(groups, name)) {
        rows.push({
          key: "group-new", label: name ? `New Tab Group “${name}”` : "New Tab Group…",
          icon: "folderPlus", chevron: !name,
          run() {
            if (!name) return nameGroup({ tab });
            closeOverlay();
            create(name, tab);
          },
        });
      }
      if (!name && tab == null) {
        rows.push({ key: "group-rename", label: "Rename Tab Group…", icon: "pencil", chevron: true, run: () => nameGroup({ rename: active }) });
        if (active !== 0) rows.push({ key: "group-remove", label: "Remove Tab Group…", icon: "trash", run: askRemove });
      }
      return rows;
    },
  });
}

function moveMenu(tab: number): MenuItem {
  const { groups, membership } = state();
  return {
    label: "Move to Tab Group",
    submenu: [
      ...groups.filter(g => g.id !== membership[tab]).map(g => ({ label: g.name, onSelect: () => moveTo(tab, g.id) })),
      { label: "New Tab Group…", onSelect: () => nameGroup({ tab }) },
    ],
  };
}

function switchBack() {
  const previous = previousGroup();
  if (previous && !dialogsOpen()) switchTo(previous.id);
}

interface PopoverEntry {
  key: string;
  testID: string;
  label: string;
  matches?: number[];
  icon?: IconName;
  check?: boolean;
  detail?: string;
  destructive?: boolean;
  run: () => void;
}

function GroupPopoverContent() {
  const query = signal("");
  const draft = signal(popoverMode() === "rename" ? activeGroup().name : "");
  const selected = signal(0);

  const showSearch = computed(() => state().groups.length >= 6);

  // Sync draft when switching into inline new/rename mode.
  effect(() => {
    const mode = popoverMode();
    untracked(() => {
      if (mode === "rename") draft.set(activeGroup().name);
      else if (mode === "new") draft.set("");
      else if (mode === "list") {
        query.set("");
        const idx = state().groups.findIndex(g => g.id === state().active);
        selected.set(Math.max(0, idx));
      }
    });
  });

  const groupRows = computed<PopoverEntry[]>(() => {
    const { groups, active, membership } = state();
    const counts = new Map<number, number>();
    for (const id of Object.values(membership)) counts.set(id, (counts.get(id) ?? 0) + 1);
    const q = showSearch() ? query() : "";
    const list = q.trim()
      ? fuzzyFilter(q, groups, g => g.name)
      : groups.map(item => ({ item, match: { indices: [] as number[] } }));
    return list.map(({ item, match }) => ({
      key: `group-${item.id}`,
      testID: `tab-group-row-${item.id}`,
      label: item.name,
      matches: match.indices.length ? match.indices : undefined,
      check: item.id === active,
      detail: String(counts.get(item.id) ?? 0),
      run() {
        closeAnchored();
        switchTo(item.id);
      },
    }));
  });

  const actionRows = computed<PopoverEntry[]>(() => {
    const active = activeGroup();
    const rows: PopoverEntry[] = [
      {
        key: "new",
        testID: "tab-group-new",
        label: "New Tab Group…",
        icon: "folderPlus",
        run() {
          popoverFromList.set(true);
          draft.set("");
          popoverMode.set("new");
        },
      },
      {
        key: "rename",
        testID: "tab-group-rename",
        label: `Rename “${active.name}”…`,
        icon: "pencil",
        run() {
          popoverFromList.set(true);
          draft.set(active.name);
          popoverMode.set("rename");
        },
      },
    ];
    if (active.id !== 0) {
      rows.push({
        key: "remove",
        testID: "tab-group-remove",
        label: `Remove “${active.name}”…`,
        icon: "trash",
        destructive: true,
        run: askRemove,
      });
    }
    return rows;
  });

  const allEntries = computed(() => [...groupRows(), ...actionRows()]);

  effect(() => {
    const n = allEntries().length;
    if (selected() >= n) untracked(() => selected.set(Math.max(0, n - 1)));
  });

  const inlineValid = computed(() => {
    const mode = popoverMode();
    if (mode !== "new" && mode !== "rename") return false;
    return validName(state().groups, draft(), mode === "rename" ? activeGroup().id : undefined);
  });

  const inlineError = computed(() => {
    const raw = draft();
    if (!raw.trim()) return "";
    if (inlineValid()) return "";
    return validName([], raw) ? "That name is already in use" : "Use a single line";
  });

  let activating = false;
  const runSelected = () => {
    if (activating) return;
    activating = true;
    queueMicrotask(() => (activating = false));
    allEntries()[selected()]?.run();
  };

  const submitInline = () => {
    if (activating || !inlineValid()) return;
    activating = true;
    queueMicrotask(() => (activating = false));
    const mode = popoverMode();
    const name = draft().trim();
    const id = activeGroup().id;
    closeAnchored();
    if (mode === "rename") rename(id, name);
    else if (mode === "new") create(name);
  };

  const cancelInline = () => {
    if (popoverFromList()) popoverMode.set("list");
    else closeAnchored();
  };

  const move = (delta: number) => {
    const n = allEntries().length;
    if (!n) return;
    selected.set((selected() + delta + n) % n);
  };

  effect(() => {
    const mode = popoverMode();
    if (mode === "list") {
      cleanup(
        keymap.bind(
          {
            up: () => move(-1),
            down: () => move(1),
            enter: runSelected,
            escape: closeAnchored,
          },
          { when: "always", repeat: true, overFocused: true },
        ),
      );
    } else if (mode === "new" || mode === "rename") {
      cleanup(
        keymap.bind(
          {
            enter: submitInline,
            escape: cancelInline,
          },
          { when: "always", overFocused: true },
        ),
      );
    }
  });

  return (
    <PanelFrame width={232} enter="none" testID="tab-group-popover">
      {popoverMode() === "list" ? (
        <View>
          {showSearch() ? (
            <View class="mb-1.5">
              <PanelSearch
                testID="tab-group-search"
                placeholder="Filter tab groups…"
                value={query()}
                onChange={(v) => {
                  query.set(v);
                  selected.set(0);
                }}
                onSubmit={runSelected}
              />
            </View>
          ) : null}
          {groupRows().length === 0 ? (
            <EmptyRow text="No matching groups" />
          ) : (
            <Scroll style={{ maxHeight: 224 }}>
              <View>
                {groupRows().map((row, idx) => (
                  <PanelRow
                    testID={row.testID}
                    label={row.label}
                    matches={row.matches}
                    check={row.check}
                    checkColumn
                    bold={row.check}
                    detail={row.detail}
                    selected={selected() === idx}
                    onHover={() => selected.set(idx)}
                    onPress={row.run}
                  />
                ))}
              </View>
            </Scroll>
          )}
          <PanelSeparator />
          {actionRows().map((row, i) => {
            const idx = () => groupRows().length + i;
            return (
              <PanelRow
                testID={row.testID}
                label={row.label}
                icon={row.icon}
                destructive={row.destructive}
                checkColumn
                selected={selected() === idx()}
                onHover={() => selected.set(idx())}
                onPress={row.run}
              />
            );
          })}
        </View>
      ) : (
        <View class="p-1 gap-2">
          <View class="flex-row items-center gap-1">
            {popoverFromList() ? (
              <IconButton
                testID="tab-group-back"
                variant="plain"
                icon="chevronLeft"
                size={13}
                label="Back to Tab Groups"
                onPress={() => popoverMode.set("list")}
              />
            ) : null}
            <Text class="text-[12px] font-semibold text-foreground px-1">
              {popoverMode() === "rename" ? "Rename Tab Group" : "New Tab Group"}
            </Text>
          </View>
          <View
            class={`h-[30px] flex-row items-center px-2.5 rounded-[8px] border border-field-border focus-within:border-ring ${
              glassOn() ? "" : "bg-panel-field"
            }`}
            style={glassOn() ? { backgroundColor: translucent(color("panel-field"), 0.55) } : undefined}
          >
            <Input
              testID="tab-group-inline-input"
              accessibilityLabel={popoverMode() === "rename" ? "Tab group name" : "New tab group name"}
              class="flex-1 min-w-0 text-[13px] text-foreground placeholder:text-panel-placeholder"
              style={{ backgroundColor: "transparent", borderWidth: 0, padding: 0 }}
              placeholder={popoverMode() === "rename" ? activeGroup().name : "Group name…"}
              value={draft()}
              autoFocus
              selectTextOnFocus={popoverMode() === "rename"}
              autoCorrect={false}
              autoCapitalize="none"
              submitBehavior="submit"
              onChange={(e) => draft.set(e.value)}
              onSubmit={submitInline}
            />
          </View>
          {inlineError() ? (
            <Text testID="tab-group-inline-error" class="text-[11px] text-destructive px-1">
              {inlineError()}
            </Text>
          ) : null}
          <View class="flex-row items-center justify-end gap-1.5 pt-0.5">
            <Button size="sm" variant="quiet" label="Cancel" onPress={cancelInline} />
            <Button
              testID="tab-group-save"
              size="sm"
              variant="primary"
              label={popoverMode() === "rename" ? "Rename" : "Create"}
              disabled={!inlineValid()}
              onPress={submitInline}
            />
          </View>
        </View>
      )}
    </PanelFrame>
  );
}

/** Borderless tonal fills shared by the 2–3 group inline pill strip, matched
 * to `InspectorPillSwitch` so dark and light modes stay crisp without outlines. */
function stripTrackFill(): string {
  return translucent(color("foreground"), appearance() === "dark" ? 0.045 : 0.04);
}

function stripHoverFill(): string {
  return translucent(color("foreground"), appearance() === "dark" ? 0.055 : 0.045);
}

function stripPressedFill(): string {
  return translucent(color("foreground"), appearance() === "dark" ? 0.095 : 0.075);
}

function activePillSurface() {
  if (appearance() === "dark") {
    return { backgroundColor: translucent(color("foreground"), 0.11) };
  }
  return {
    backgroundColor: "#ffffff",
    boxShadow: "0 1px 2px rgba(0,0,0,0.06)",
  };
}

/** Calm, borderless tonal workspace switcher:
 * - 1 group (`Main`): compact tonal pill (`[layers] Main ⌃⌄`) opening an upward
 *   management popover.
 * - 2–3 groups (with `>= 210px` sidebar room): Arc-style borderless inline pill
 *   strip for 1-click switching + compact `22×22` `⌃⌄` management popover trigger.
 * - 4+ groups or narrow (`< 210px`): compact tonal pill with full list + search
 *   (`>= 6` groups) in the upward popover. */
export function GroupFooterControl(props: { hint: (id: string) => string; mode?: "dock" | "footer" }) {
  mountedControls.update((n) => n + 1);
  cleanup(() => {
    mountedControls.update((n) => Math.max(0, n - 1));
    if (untracked(mountedControls) === 0) closeAnchored();
  });
  // Close the anchored popover if the sidebar hides out from under it.
  effect(() => {
    if (!sidebarShowing() && untracked(popoverMode) !== null) closeAnchored();
  });
  const align = () => (settings().toolbarLayout === "right" ? "end" : "start") as "start" | "end";
  const footerRoom = SidebarHeaderRoom();
  const measured = signal<number | null>(null);
  const stripAnchor = signal<ViewRef | null>(null);
  let outsideClosedAt = 0;

  const isDock = () => props.mode === "dock";
  const availableRoom = () =>
    isDock()
      ? (measured() ?? Math.max(0, sidebarWidth() - 24))
      : footerRoom();
  const groups = () => state().groups;
  const useInlineStrip = () => {
    const count = groups().length;
    if (count < 2 || count > 3) return false;
    return isDock()
      ? sidebarWidth() >= 210 && availableRoom() >= 180
      : availableRoom() >= 196;
  };
  // Drop the leading workspace glyph before truncating the group name; at
  // minimum footer width collapse cleanly to a circular tonal icon pill.
  const iconOnly = () => !isDock() && availableRoom() < 44;
  const showIcon = () => iconOnly() || availableRoom() >= 78;

  const handleOpenChange = (e: { open: boolean; reason?: string }) => {
    if (e.open) {
      openAnchored("list", false);
    } else {
      if (e.reason === "pressOutside") outsideClosedAt = Date.now();
      closeAnchored();
    }
  };

  return (
    <View
      class={`min-w-0 flex-row items-center ${isDock() ? "w-full" : "shrink"}`}
      testID="tab-group-footer"
      onLayout={isDock() ? (e) => {
        if (e.bounds.size.width > 0) measured.set(e.bounds.size.width);
      } : undefined}
    >
      <If
        when={useInlineStrip()}
        else={
          <Popover
            class="min-w-0 shrink"
            open={popoverMode() !== null}
            onOpenChange={handleOpenChange}
            placement="top"
            align={align()}
            offset={6}
            margin={8}
            closeOnEscape={popoverMode() === "list"}
            closeOnPressOutside
            popupClass="rounded-(--radius-panel)"
            popupMacos={platform.os === "macos" ? { backdrop: { material: "menu", blending: "behindWindow" } } : undefined}
            trigger={
              <PickerButton
                testID="tab-group-picker"
                icon={showIcon() ? "layers" : undefined}
                chevron="chevronUpDown"
                tonal
                iconOnly={iconOnly()}
                value={activeGroup().name}
                placement="top"
                align={align()}
                expanded={popoverMode() !== null}
                label={`Tab group: ${activeGroup().name}`}
                hint={props.hint("tabGroups.switch")}
              />
            }
          >
            <GroupPopoverContent />
          </Popover>
        }
      >
        <View
          ref={(r) => stripAnchor.set(r)}
          testID="tab-group-strip"
          class="h-7 max-w-full min-w-0 p-[2px] rounded-full flex-row items-center gap-0.5"
          style={{ backgroundColor: stripTrackFill() }}
        >
          <Each of={groups()} key={(g) => g.id}>
            {(g) => {
              const active = () => g().id === state().active;
              const hovered = signal(false);
              return (
                <BaseButton
                  testID={`tab-group-pill-${g().id}`}
                  accessibilityLabel={active() ? `Manage tab group ${g().name}` : `Switch to tab group ${g().name}`}
                  selected={active()}
                  tooltip={
                    popoverMode() !== null
                      ? undefined
                      : tooltip(
                          active()
                            ? `${g().name} (${props.hint("tabGroups.switch")})`
                            : `Switch to ${g().name}`,
                          "top",
                          align(),
                        )
                  }
                  onPress={() => {
                    if (active()) {
                      if (popoverMode() !== null) closeAnchored();
                      else if (Date.now() - outsideClosedAt > 180) openAnchored("list", false);
                    } else {
                      closeAnchored();
                      switchTo(g().id);
                    }
                  }}
                  onMouseEnter={() => hovered.set(true)}
                  onMouseLeave={() => hovered.set(false)}
                  class="h-6 min-w-0 shrink px-2.5 rounded-full flex-row items-center justify-center focus-visible:outline-2 focus-visible:outline-ring"
                  style={{
                    ...colorTransition(),
                    ...(active() ? activePillSurface() : {}),
                  }}
                  hoverStyle={active() ? undefined : { backgroundColor: stripHoverFill() }}
                  activeStyle={active() ? undefined : { backgroundColor: stripPressedFill() }}
                >
                  <Text
                    class={`text-[12px] font-medium line-clamp-1 ${
                      active() ? "text-foreground" : hovered() ? "text-fg-secondary" : "text-fg-muted"
                    }`}
                  >
                    {g().name}
                  </Text>
                </BaseButton>
              );
            }}
          </Each>
          <Popover
            open={popoverMode() !== null}
            onOpenChange={handleOpenChange}
            anchor={stripAnchor()}
            placement="top"
            align={align()}
            offset={6}
            margin={8}
            closeOnEscape={popoverMode() === "list"}
            closeOnPressOutside
            popupClass="rounded-(--radius-panel)"
            popupMacos={platform.os === "macos" ? { backdrop: { material: "menu", blending: "behindWindow" } } : undefined}
            trigger={
              <BaseButton
                testID="tab-group-picker"
                accessibilityLabel={`Tab group: ${activeGroup().name}`}
                selected={popoverMode() !== null}
                tooltip={
                  popoverMode() !== null
                    ? undefined
                    : tooltip(`${activeGroup().name} · ${props.hint("tabGroups.switch")}`, "top", align())
                }
                class="w-[22px] h-[22px] rounded-full items-center justify-center shrink-0 focus-visible:outline-2 focus-visible:outline-ring"
                style={{
                  ...colorTransition(),
                  ...(popoverMode() !== null ? { backgroundColor: stripPressedFill() } : {}),
                }}
                hoverStyle={{ backgroundColor: stripHoverFill() }}
                activeStyle={{ backgroundColor: stripPressedFill() }}
              >
                <Icon
                  name="chevronUpDown"
                  size={11}
                  tone={popoverMode() !== null ? "foreground" : "fg-muted"}
                />
              </BaseButton>
            }
          >
            <GroupPopoverContent />
          </Popover>
        </View>
      </If>
    </View>
  );
}

/** Dedicated Tab Groups dock bar (`px-3 pb-1.5`) designed to mount cleanly
 * above the balanced Rex sidebar footer (`[✨ ⌨ | ⚙]     [⊞+]`). Renders
 * nothing when Tab Groups is disabled. */
export function GroupDock(props: { hint: (id: string) => string }) {
  return (
    <If when={running()}>
      <View
        testID="tab-group-dock"
        class={`px-3 pb-1.5 flex-row items-center min-w-0 ${
          settings().toolbarLayout === "right" ? "justify-end" : "justify-start"
        }`}
      >
        <GroupFooterControl hint={props.hint} mode="dock" />
      </View>
    </If>
  );
}

function GroupFooter(props: { hint: (id: string) => string }) {
  return <GroupFooterControl hint={props.hint} mode="footer" />;
}

export const tabGroups: BuiltIn = {
  id: owner, title: "Tab Groups", setting: "tabGroupsEnabled",
  description: "Switch between sets of tabs without stopping their programs.",
  activate() {
    startTabGroups();
    cleanup(closeAnchored);
  },
  sidebarFooter: hint => <If when={running()}><GroupFooter hint={hint} /></If>,
  tabMenu: moveMenu,
  commands: [
    { id: "tabGroups.switch", title: "Switch Tab Group...", group: "Tab", page: true, keywords: "folder workspace 分组 标签组",
      mac: ["cmd+alt+k"], other: ["ctrl+alt+k"], enabled: running, run: () => pickGroup() },
    { id: "tabGroups.last", title: "Switch to Last Tab Group", group: "Tab", keywords: "previous toggle",
      mac: ["cmd+shift+j"], other: ["ctrl+shift+j"], enabled: () => running() && !!previousGroup(), run: switchBack },
    { id: "tabGroups.new", title: "New Tab Group...", group: "Tab", page: true, enabled: running, run: () => nameGroup() },
    { id: "tabGroups.move", title: "Move Tab to Group...", group: "Tab", page: true, enabled: () => running() && !!currentTab(), run: () => pickGroup(currentTab()!.id) },
    { id: "tabGroups.rename", title: "Rename Tab Group...", group: "Tab", page: true, enabled: running, run: () => nameGroup({ rename: activeGroup().id }) },
    { id: "tabGroups.remove", title: "Remove Tab Group...", group: "Tab", enabled: () => running() && activeGroup().id !== 0, run: askRemove },
  ],
};
