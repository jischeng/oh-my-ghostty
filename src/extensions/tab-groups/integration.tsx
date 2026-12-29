import { View } from "nsh";
import type { MenuItem } from "nsh/desktop";
import type { BuiltIn } from "../builtins";
import { currentTab } from "../../nex/client";
import { fuzzyFilter } from "../../state/fuzzy";
import { settings } from "../../state/settings";
import { closeOverlay, confirmClose, dialogsOpen, openPalette, type PaletteItem } from "../../state/ui";
import { IconButton, PickerButton } from "../../ui";
import { activeGroup, create, moveTo, previousGroup, remove, rename, running, startTabGroups, state, switchTo } from "./controller";
import { validName } from "./model";

const owner = "tab-groups";

function nameGroup(options: { rename?: number; tab?: number } = {}) {
  const id = options.rename;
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
  closeOverlay();
  confirmClose.set({
    title: `Remove tab group “${name}”?`,
    body: `Its tabs will move to “${state().groups[0].name}”. All programs will keep running.`,
    valid: () => running() && activeGroup().id === id && activeGroup().name === name,
    confirm: "Remove Group", run: () => remove(id),
  });
}

function pickGroup(tab?: number) {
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
          key: `group-${item.id}`, label: item.name, matches: match.indices, icon: "folder",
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

function GroupHeader(props: { hint: (id: string) => string }) {
  return (
    <View class="flex-row h-8 items-center pl-2 pr-1 gap-0.5" testID="tab-group-header">
      <PickerButton testID="tab-group-picker" icon="folder" value={activeGroup().name}
        align={settings().toolbarLayout === "right" ? "end" : "start"}
        label={`Tab group: ${activeGroup().name}`} hint={props.hint("tabGroups.switch")} onPress={() => pickGroup()} />
      {previousGroup() ? (
        <IconButton testID="tab-group-last" variant="tab" icon="switchGroup" label={props.hint("tabGroups.last")} onPress={switchBack} />
      ) : null}
      <IconButton testID="tab-group-new" variant="tab" icon="folderPlus" label={props.hint("tabGroups.new")} onPress={() => nameGroup()} />
    </View>
  );
}

export const tabGroups: BuiltIn = {
  id: owner, title: "Tab Groups", setting: "tabGroupsEnabled",
  description: "Switch between sets of tabs without stopping their programs.",
  activate: startTabGroups,
  sidebarHeader: hint => <If when={running()}><GroupHeader hint={hint} /></If>,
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
