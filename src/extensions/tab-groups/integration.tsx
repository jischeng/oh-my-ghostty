import { cleanup, computed, effect, keymap, platform, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Button as BaseButton, Input, Popover } from "nsh/base";
import type { MenuItem } from "nsh/desktop";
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
import type { BuiltIn } from "../builtins";
import { currentTab } from "../../nex/client";
import { fuzzyFilter } from "../../state/fuzzy";
import { t } from "../../state/i18n";
import { settings } from "../../state/settings";
import { SidebarHeaderRoom, sidebarWidth } from "../../state/sidebar";
import { closeOverlay, confirmClose, dialogsOpen, openPalette, type PaletteItem } from "../../state/ui";
import {
  Button,
  color,
  colorTransition,
  EmptyRow,
  glassOn,
  Highlighted,
  Icon,
  IconButton,
  PanelFrame,
  PanelRow,
  PanelSearch,
  PanelSeparator,
  tooltip,
  translucent,
  type IconName,
} from "../../ui";
import {
  activeCapsuleSurface,
  capsuleHoverFill,
  capsulePressedFill,
  LogoCapsule,
} from "../../ui/logo-capsule";
import { activeGroup, create, cycleGroup, moveTo, previousGroup, remove, rename, running, setIcon, startTabGroups, state, switchTo } from "./controller";
import { TabGroupsSettings } from "./settings";
import {
  groupIcon,
  TAB_GROUP_ICON_LABELS,
  TAB_GROUP_ICONS,
  TAB_GROUP_SHORTCUT_BY_ID,
  validName,
  type TabGroupIconName,
} from "./model";

const owner = "tab-groups";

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

const GROUP_TONE_CLASS = {
  foreground: "text-foreground",
  "fg-secondary": "text-fg-secondary",
  "fg-muted": "text-fg-muted",
  "selection-row-foreground": "text-selection-row-foreground",
} as const;

function GroupGlyph(props: {
  icon: TabGroupIconName;
  size?: number;
  tone?: keyof typeof GROUP_TONE_CLASS;
}) {
  const s = () => props.size ?? 14;
  return (
    <NshIcon
      icon={GROUP_GLYPHS[props.icon]}
      size={s()}
      strokeWidth={s() <= 13 ? 2.1 : 1.9}
      class={GROUP_TONE_CLASS[props.tone ?? "foreground"]}
    />
  );
}

type PopoverMode = null | "list" | "new" | "rename";

const popoverMode = signal<PopoverMode>(null);
const popoverFromList = signal(false);
const popoverTargetId = signal<number | null>(null);
const mountedControls = signal(0);

function sidebarShowing() {
  const s = settings();
  return mountedControls() > 0 && s.sidebarVisible && (s.toolbarLayout === "left" || s.toolbarLayout === "right");
}

function openAnchored(mode: Exclude<PopoverMode, null>, fromList = false, targetId?: number) {
  closeOverlay();
  popoverFromList.set(fromList);
  popoverTargetId.set(targetId ?? activeGroup().id);
  popoverMode.set(mode);
}

function closeAnchored() {
  popoverMode.set(null);
  popoverFromList.set(false);
  popoverTargetId.set(null);
}

function nameGroup(options: { rename?: number; tab?: number } = {}) {
  const id = options.rename;
  if (options.tab == null && sidebarShowing()) {
    openAnchored(id != null ? "rename" : "new", false, id);
    return;
  }
  openPalette({
    kind: "builtin", owner,
    placeholder: id != null ? t("ext.tabGroups.renameGroupEllipsis") : t("ext.tabGroups.groupNamePlaceholder"),
    empty: q => !q.trim() ? t("ext.tabGroups.typeGroupName") : validName([], q) ? t("ext.tabGroups.nameInUse") : t("ext.tabGroups.singleLine"),
    rows: q => {
      const name = q.trim();
      if (!validName(state().groups, name, id)) return [];
      return [{
        key: "group-save", trailingReturn: true,
        label: id != null ? t("palette.renameTo", { name }) : options.tab != null ? `${t("ext.tabGroups.moveToGroup")} “${name}”` : `${t("common.create")} “${name}”`,
        run() {
          closeOverlay();
          if (id != null) rename(id, name);
          else create(name, options.tab);
        },
      }];
    },
  });
}

function askRemove(targetId?: number) {
  const target = state().groups.find(g => g.id === (targetId ?? activeGroup().id));
  if (!target || !target.id) return;
  const { id, name } = target;
  closeAnchored();
  closeOverlay();
  confirmClose.set({
    title: t("ext.tabGroups.removeTitle", { name }),
    body: t("ext.tabGroups.removeBody", { fallback: state().groups[0].name }),
    valid: () => running() && state().groups.some(g => g.id === id && g.name === name),
    confirm: t("ext.tabGroups.removeConfirm"), run: () => remove(id),
  });
}

function pickGroup(tab?: number) {
  if (tab == null && sidebarShowing()) {
    openAnchored("list", false);
    return;
  }
  openPalette({
    kind: "builtin", owner,
    placeholder: tab == null ? t("ext.tabGroups.switchPlaceholder") : t("ext.tabGroups.movePlaceholder"),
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
          key: "group-new", label: name ? `${t("ext.tabGroups.newGroup")} “${name}”` : t("ext.tabGroups.newGroup"),
          icon: "folderPlus",
          run() {
            closeOverlay();
            create(name || undefined, tab);
          },
        });
      }
      if (!name && tab == null) {
        rows.push({ key: "group-rename", label: t("ext.tabGroups.renameGroupEllipsis"), icon: "pencil", chevron: true, run: () => nameGroup({ rename: active }) });
        if (active !== 0) rows.push({ key: "group-remove", label: t("ext.tabGroups.removeGroupEllipsis"), icon: "trash", run: () => askRemove(active) });
      }
      return rows;
    },
  });
}

function moveMenu(tab: number): MenuItem {
  const { groups, membership } = state();
  return {
    label: t("ext.tabGroups.moveToGroup"),
    submenu: [
      ...groups.filter(g => g.id !== membership[tab]).map(g => ({ label: g.name, onSelect: () => moveTo(tab, g.id) })),
      { label: t("ext.tabGroups.newGroup"), onSelect: () => create(undefined, tab) },
    ],
  };
}

function switchBack() {
  const previous = previousGroup();
  if (previous && !dialogsOpen()) switchTo(previous.id);
}

function stepGroup(delta: -1 | 1) {
  if (dialogsOpen()) return;
  closeAnchored();
  cycleGroup(delta);
}

/** Creates a brand-new Tab Group immediately with the next distinct logo
 * without forcing the user to type a name. */
export function createTabGroup(): void {
  closeAnchored();
  create();
}

export { running as tabGroupsRunning };

interface GroupRowEntry {
  kind: "group";
  key: string;
  testID: string;
  groupId: number;
  label: string;
  icon: TabGroupIconName;
  matches?: number[];
  check: boolean;
  detail: string;
  run: () => void;
}

interface ActionRowEntry {
  kind: "action";
  key: string;
  testID: string;
  label: string;
  icon: IconName;
  destructive?: boolean;
  run: () => void;
}

type PopoverEntry = GroupRowEntry | ActionRowEntry;

function GroupListRow(props: {
  entry: GroupRowEntry;
  selected: boolean;
  onHover: () => void;
}) {
  return (
    <View
      testID={props.entry.testID}
      role="menuitem"
      accessibilityLabel={props.entry.label}
      accessibilityState={{ selected: props.selected }}
      class={`h-[30px] px-2 rounded-[6px] flex-row items-center gap-2 ${props.selected ? "bg-selection-row" : ""}`}
      style={{ ...colorTransition(), cursor: "pointer" }}
      onMouseEnter={props.onHover}
      onPress={props.entry.run}
    >
      <View class="w-4 h-4 items-center justify-center shrink-0">
        <GroupGlyph
          icon={props.entry.icon}
          size={14}
          tone={props.selected ? "selection-row-foreground" : props.entry.check ? "foreground" : "fg-secondary"}
        />
      </View>
      <View class="flex-1 min-w-0">
        <Highlighted
          text={props.entry.label}
          matches={props.entry.matches}
          selected={props.selected}
          class={`text-[12.5px] line-clamp-1 ${
            props.selected
              ? "text-selection-row-foreground font-medium"
              : props.entry.check
                ? "text-foreground font-medium"
                : "text-foreground"
          }`}
        />
      </View>
      <View class="flex-row items-center gap-1.5 shrink-0">
        <Text
          class={`text-[11px] ${props.selected ? "text-selection-row-foreground" : "text-fg-muted"}`}
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {props.entry.detail}
        </Text>
        <View class="w-3.5 items-center justify-center">
          {props.entry.check ? (
            <Icon name="check" size={12} tone={props.selected ? "selection-row-foreground" : "foreground"} />
          ) : null}
        </View>
      </View>
    </View>
  );
}

function GroupPopoverContent() {
  const query = signal("");
  const targetGroup = computed(() => {
    const id = popoverTargetId();
    return state().groups.find(g => g.id === id) ?? activeGroup();
  });
  const targetIndex = computed(() => {
    const id = targetGroup().id;
    return Math.max(0, state().groups.findIndex(g => g.id === id));
  });
  const targetIcon = computed(() => groupIcon(targetGroup(), targetIndex()));

  const draft = signal(popoverMode() === "rename" ? targetGroup().name : "");
  const selected = signal(0);

  const showSearch = computed(() => state().groups.length >= 6);

  // Sync draft when switching into inline new/rename mode.
  effect(() => {
    const mode = popoverMode();
    untracked(() => {
      if (mode === "rename") draft.set(targetGroup().name);
      else if (mode === "new") draft.set("");
      else if (mode === "list") {
        query.set("");
        const idx = state().groups.findIndex(g => g.id === targetGroup().id);
        selected.set(Math.max(0, idx));
      }
    });
  });

  const groupRows = computed<GroupRowEntry[]>(() => {
    const { groups, active, membership } = state();
    const counts = new Map<number, number>();
    for (const id of Object.values(membership)) counts.set(id, (counts.get(id) ?? 0) + 1);
    const q = showSearch() ? query() : "";
    const list = q.trim()
      ? fuzzyFilter(q, groups, g => g.name)
      : groups.map(item => ({ item, match: { indices: [] as number[] } }));
    return list.map(({ item, match }) => {
      const idx = groups.findIndex(g => g.id === item.id);
      return {
        kind: "group",
        key: `group-${item.id}`,
        testID: `tab-group-row-${item.id}`,
        groupId: item.id,
        label: item.name,
        icon: groupIcon(item, Math.max(0, idx)),
        matches: match.indices.length ? match.indices : undefined,
        check: item.id === active,
        detail: String(counts.get(item.id) ?? 0),
        run() {
          closeAnchored();
          switchTo(item.id);
        },
      };
    });
  });

  const actionRows = computed<ActionRowEntry[]>(() => {
    const target = targetGroup();
    const rows: ActionRowEntry[] = [
      {
        kind: "action",
        key: "new",
        testID: "tab-group-new",
        label: t("ext.tabGroups.newGroup"),
        icon: "folderPlus",
        run() {
          closeAnchored();
          create();
        },
      },
      {
        kind: "action",
        key: "rename",
        testID: "tab-group-rename",
        label: t("ext.tabGroups.renameTarget", { name: target.name }),
        icon: "pencil",
        run() {
          popoverFromList.set(true);
          draft.set(target.name);
          popoverMode.set("rename");
        },
      },
    ];
    if (target.id !== 0) {
      rows.push({
        kind: "action",
        key: "remove",
        testID: "tab-group-remove",
        label: t("ext.tabGroups.removeTarget", { name: target.name }),
        icon: "trash",
        destructive: true,
        run: () => askRemove(target.id),
      });
    }
    return rows;
  });

  const allEntries = computed<PopoverEntry[]>(() => [...groupRows(), ...actionRows()]);

  effect(() => {
    const n = allEntries().length;
    if (selected() >= n) untracked(() => selected.set(Math.max(0, n - 1)));
  });

  const inlineValid = computed(() => {
    const mode = popoverMode();
    if (mode !== "new" && mode !== "rename") return false;
    return validName(state().groups, draft(), mode === "rename" ? targetGroup().id : undefined);
  });

  const inlineError = computed(() => {
    const raw = draft();
    if (!raw.trim()) return "";
    if (inlineValid()) return "";
    return validName([], raw) ? t("ext.tabGroups.nameInUse") : t("ext.tabGroups.singleLine");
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
    const id = targetGroup().id;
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

  const iconRow1 = TAB_GROUP_ICONS.slice(0, 6);
  const iconRow2 = TAB_GROUP_ICONS.slice(6, 12);

  return (
    <PanelFrame width={224} enter="none" testID="tab-group-popover">
      {popoverMode() === "list" ? (
        <View>
          {showSearch() ? (
            <View class="mb-1.5">
              <PanelSearch
                testID="tab-group-search"
                placeholder={t("ext.tabGroups.filterPlaceholder")}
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
            <EmptyRow text={t("ext.tabGroups.noMatchingGroups")} />
          ) : (
            <Scroll style={{ maxHeight: 196 }}>
              <View>
                {groupRows().map((row, idx) => (
                  <GroupListRow
                    entry={row}
                    selected={selected() === idx}
                    onHover={() => selected.set(idx)}
                  />
                ))}
              </View>
            </Scroll>
          )}
          <PanelSeparator />
          {/* Direct visual Icon Picker grid for the targeted Tab Group */}
          <View testID="tab-group-icon-picker" class="px-1.5 py-1 gap-1">
            <Text class="text-[11px] font-medium text-fg-muted px-0.5">
              {t("ext.tabGroups.iconFor", { name: targetGroup().name })}
            </Text>
            {[iconRow1, iconRow2].map((row) => (
              <View class="flex-row items-center justify-between">
                {row.map((iconName) => {
                  const chosen = () => targetIcon() === iconName;
                  const hovered = signal(false);
                  return (
                    <BaseButton
                      testID={`tab-group-icon-${iconName}`}
                      accessibilityLabel={`Use ${TAB_GROUP_ICON_LABELS[iconName]} icon`}
                      selected={chosen()}
                      tooltip={tooltip(TAB_GROUP_ICON_LABELS[iconName], "top", "center")}
                      onPress={() => setIcon(targetGroup().id, iconName)}
                      onMouseEnter={() => hovered.set(true)}
                      onMouseLeave={() => hovered.set(false)}
                      class="w-7 h-7 rounded-full items-center justify-center focus-visible:outline-2 focus-visible:outline-ring"
                      style={{
                        ...colorTransition(),
                        ...(chosen() ? activeCapsuleSurface() : {}),
                      }}
                      hoverStyle={chosen() ? undefined : { backgroundColor: capsuleHoverFill() }}
                      activeStyle={chosen() ? undefined : { backgroundColor: capsulePressedFill() }}
                    >
                      <GroupGlyph
                        icon={iconName}
                        size={14}
                        tone={chosen() || hovered() ? "foreground" : "fg-muted"}
                      />
                    </BaseButton>
                  );
                })}
              </View>
            ))}
          </View>
          <PanelSeparator />
          {actionRows().map((row, i) => {
            const idx = () => groupRows().length + i;
            return (
              <PanelRow
                testID={row.testID}
                label={row.label}
                icon={row.icon}
                destructive={row.destructive}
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
              {popoverMode() === "rename" ? t("ext.tabGroups.renameGroup") : t("ext.tabGroups.newGroup")}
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
              accessibilityLabel={popoverMode() === "rename" ? t("ext.tabGroups.renameGroup") : t("ext.tabGroups.newGroup")}
              class="flex-1 min-w-0 text-[13px] text-foreground placeholder:text-panel-placeholder"
              style={{ backgroundColor: "transparent", borderWidth: 0, padding: 0 }}
              placeholder={popoverMode() === "rename" ? targetGroup().name : t("ext.tabGroups.groupNamePlaceholder")}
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
            <Button size="sm" variant="quiet" label={t("common.cancel")} onPress={cancelInline} />
            <Button
              testID="tab-group-save"
              size="sm"
              variant="primary"
              label={popoverMode() === "rename" ? t("common.rename") : t("common.create")}
              disabled={!inlineValid()}
              onPress={submitInline}
            />
          </View>
        </View>
      )}
    </PanelFrame>
  );
}

/** iOS Action Button-style sliding-window Tab Group logo capsule (`24×24`
 * circular icon buttons inside a `28pt` `rounded-full` pill track), visually
 * unified 1:1 with the Right Sidebar top logo capsule (`InspectorHeader`).
 * Mounts directly in the bottom-right corner of the Left Sidebar footer and
 * scales smoothly to 10–16+ groups via centered sliding focus, edge falloff,
 * click-to-glide, trackpad/wheel stepping, and Arrow Left/Right navigation. */
export function GroupFooterControl(props: { hint: (id: string) => string }) {
  mountedControls.update((n) => n + 1);
  cleanup(() => {
    mountedControls.update((n) => Math.max(0, n - 1));
    if (untracked(mountedControls) === 0) closeAnchored();
  });
  // Close the anchored popover if the sidebar hides out from under it.
  effect(() => {
    if (!sidebarShowing() && untracked(popoverMode) !== null) closeAnchored();
  });
  const footerRoom = SidebarHeaderRoom();
  const capsuleAnchor = signal<ViewRef | null>(null);

  const activeIndex = computed(() =>
    Math.max(0, state().groups.findIndex(g => g.id === state().active)),
  );
  const maxWidth = computed(() => {
    const room = footerRoom();
    return Math.max(28, room > 0 ? room : Math.max(28, sidebarWidth() - 120));
  });

  const handleOpenChange = (e: { open: boolean; reason?: string }) => {
    if (e.open) {
      openAnchored("list", false, activeGroup().id);
    } else {
      closeAnchored();
    }
  };

  return (
    <If when={running()}>
      <View testID="tab-group-footer" class="min-w-0 shrink flex-row items-center justify-end">
        <LogoCapsule
          testID="tab-group-capsule"
          viewportTestID="tab-group-capsule-viewport"
          capsuleRef={(r) => capsuleAnchor.set(r)}
          items={state().groups}
          itemKey={(g) => g.id}
          activeIndex={activeIndex()}
          maxWidth={maxWidth()}
          maxVisibleSlots={state().visibleSlots}
          arrowNavigation={popoverMode() === null}
          onStep={(nextIdx) => {
            const target = state().groups[nextIdx];
            if (target && target.id !== state().active) {
              closeAnchored();
              switchTo(target.id);
            }
          }}
          renderItem={({ item: g, index, active, visual }) => {
            const hovered = signal(false);
            const iconName = () => groupIcon(g(), index());
            const tabCount = () => {
              let n = 0;
              const m = state().membership;
              for (const id of Object.values(m)) if (id === g().id) n++;
              return n;
            };
            const tipText = () => {
              const n = tabCount();
              const countLabel = n === 1 ? "1 tab" : `${n} tabs`;
              return active()
                ? `${g().name} · ${countLabel} (${props.hint("tabGroups.switch")})`
                : `${g().name} · ${countLabel}`;
            };
            const slotOpacity = () => {
              const vis = visual();
              return hovered() && vis.peeking ? 0.9 : vis.opacity;
            };
            const slotScale = () => {
              const vis = visual();
              if (!vis.inWindow) return vis.scale;
              if (!vis.peeking) return 1;
              return hovered() ? 0.98 : vis.scale;
            };

            const buttonEl = (isPicker: boolean) => (
              <BaseButton
                testID={isPicker ? "tab-group-picker" : `tab-group-pill-${g().id}`}
                accessibilityLabel={isPicker ? `Tab group: ${g().name}` : `Switch to tab group ${g().name}`}
                selected={active()}
                focusable={visual().inWindow ? undefined : false}
                tooltip={popoverMode() !== null || !visual().inWindow ? undefined : tooltip(tipText(), "top", "end")}
                onPress={
                  isPicker
                    ? undefined
                    : () => {
                        closeAnchored();
                        switchTo(g().id);
                      }
                }
                onContextMenu={() => openAnchored("list", false, g().id)}
                onMouseEnter={() => hovered.set(true)}
                onMouseLeave={() => hovered.set(false)}
                class="w-6 h-6 rounded-full items-center justify-center shrink-0 focus-visible:outline-2 focus-visible:outline-ring"
                style={{
                  ...colorTransition(),
                  ...(active() ? activeCapsuleSurface() : {}),
                  opacity: slotOpacity(),
                  ...(slotScale() !== 1 ? { transform: `scale(${slotScale()})` } : {}),
                }}
                hoverStyle={active() ? undefined : { backgroundColor: capsuleHoverFill() }}
                activeStyle={active() ? undefined : { backgroundColor: capsulePressedFill() }}
              >
                <GroupGlyph
                  icon={iconName()}
                  size={14}
                  tone={active() || hovered() ? "foreground" : "fg-muted"}
                />
              </BaseButton>
            );

            return (
              <If when={active()} else={buttonEl(false)}>
                <View
                  testID={`tab-group-pill-${g().id}`}
                  class="w-6 h-6 shrink-0"
                  onContextMenu={() => openAnchored("list", false, g().id)}
                >
                  <Popover
                    open={popoverMode() !== null}
                    onOpenChange={handleOpenChange}
                    anchor={capsuleAnchor()}
                    placement="top"
                    align="end"
                    offset={6}
                    margin={8}
                    closeOnEscape={popoverMode() === "list"}
                    closeOnPressOutside
                    popupClass="rounded-(--radius-panel)"
                    popupMacos={platform.os === "macos" ? { backdrop: { material: "menu", blending: "behindWindow" } } : undefined}
                    trigger={buttonEl(true)}
                  >
                    <GroupPopoverContent />
                  </Popover>
                </View>
              </If>
            );
          }}
        />
      </View>
    </If>
  );
}

export { TabGroupsSettings };

export const tabGroups: BuiltIn = {
  id: owner, get title() { return t("ext.tabGroups.title"); }, setting: "tabGroupsEnabled",
  get description() { return t("ext.tabGroups.description"); },
  icon: "layers",
  keywords: "workspace tab groups capsule icons shortcuts 分组 标签组 工作区",
  preferences: TabGroupsSettings,
  activate() {
    startTabGroups();
    cleanup(closeAnchored);
  },
  tabMenu: moveMenu,
  commands: [
    { id: "group.prev", get title() { return t("ext.tabGroups.prevGroup"); }, group: "Tab", palette: true,
      keywords: "workspace previous left prev cycle tab group 上一个 分组 工作区",
      mac: [...TAB_GROUP_SHORTCUT_BY_ID["group.prev"].mac],
      other: [...TAB_GROUP_SHORTCUT_BY_ID["group.prev"].other],
      enabled: () => running() && state().groups.length > 1, run: () => stepGroup(-1) },
    { id: "group.next", get title() { return t("ext.tabGroups.nextGroup"); }, group: "Tab", palette: true,
      keywords: "workspace next right cycle tab group 下一个 分组 工作区",
      mac: [...TAB_GROUP_SHORTCUT_BY_ID["group.next"].mac],
      other: [...TAB_GROUP_SHORTCUT_BY_ID["group.next"].other],
      enabled: () => running() && state().groups.length > 1, run: () => stepGroup(1) },
    { id: "tabGroups.switch", get title() { return t("ext.tabGroups.switchGroup"); }, group: "Tab", page: true, keywords: "switch tab group folder workspace 分组 标签组",
      mac: [...TAB_GROUP_SHORTCUT_BY_ID["tabGroups.switch"].mac],
      other: [...TAB_GROUP_SHORTCUT_BY_ID["tabGroups.switch"].other],
      enabled: running, run: () => pickGroup() },
    { id: "tabGroups.last", get title() { return t("ext.tabGroups.lastGroup"); }, group: "Tab", keywords: "switch to last tab group previous toggle",
      mac: [...TAB_GROUP_SHORTCUT_BY_ID["tabGroups.last"].mac],
      other: [...TAB_GROUP_SHORTCUT_BY_ID["tabGroups.last"].other],
      enabled: () => running() && !!previousGroup(), run: switchBack },
    { id: "tabGroups.new", get title() { return t("ext.tabGroups.newGroup"); }, group: "Tab", keywords: "new tab group workspace 新建分组", enabled: running, run: createTabGroup },
    { id: "tabGroups.move", get title() { return t("ext.tabGroups.moveTabToGroup"); }, group: "Tab", page: true, keywords: "move tab to group", enabled: () => running() && !!currentTab(), run: () => pickGroup(currentTab()!.id) },
    { id: "tabGroups.rename", get title() { return t("ext.tabGroups.renameGroupEllipsis"); }, group: "Tab", page: true, keywords: "rename tab group", enabled: running, run: () => nameGroup({ rename: activeGroup().id }) },
    { id: "tabGroups.remove", get title() { return t("ext.tabGroups.removeGroupEllipsis"); }, group: "Tab", keywords: "remove tab group", enabled: () => running() && activeGroup().id !== 0, run: () => askRemove() },
  ],
};
