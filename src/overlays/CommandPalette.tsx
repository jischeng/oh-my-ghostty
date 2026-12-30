// The Command Palette (⇧⌘P / ⌘ button): 331 pt wide, centred, its top
// 75 pt below the window's. Commands are found by name or abbreviation
// ("splr" → Split Pane Right) with the matched letters lit; rows show
// their shortcut and a chevron when they open a page of their own. Pages:
// Rename Tab, Rename Session, Rename Pane, Go to Directory / Insert Path,
// Change Theme (previewing as the selection moves), Move Pane to Tab.
// Up/Down move, Enter runs, ⌘Enter changes the keybinding, Escape goes
// back to the filtered results. A directly opened page closes immediately.

import { cleanup, computed, effect, keymap, List, signal, Text, untracked, View, type ListRef } from "nsh";
import { Nex } from "nex-native";
import * as A from "../nex/actions";
import { currentSession, focusedPaneTarget, paneInfo, sessions } from "../nex/client";
import type { PaneTarget } from "../nex/target";
import { directoryChoices, type DirectoryChoices } from "../nex/directories";
import { activeTheme, appearance, extraThemes, previewTheme } from "../state/appearance";
import { bindingsOf, openSettings, paletteCommands, type Command } from "../state/commands";
import { fuzzyFilter } from "../state/fuzzy";
import { hostKey, readSSHHosts, sshDestinations } from "../state/sshHosts";
import { setSetting, settings } from "../state/settings";
import { availableLanguages, languageDisplayName, resolveSystemLocale, setLanguage, t } from "../state/i18n";
import { newTabWithShell, shellChoices } from "../state/shell";
import { builtInThemes } from "../state/themes";
import { cancelOverlay, closeOverlay, overlay, terminalRef, type PaletteItem, type PalettePage } from "../state/ui";
import { answerPrompt, pluginPrompt } from "../state/plugins";
import { EmptyRow, Keycap, PANEL_HEADER, PanelFrame, PanelHeader, PanelRow, PanelSearch, shortcutLabel } from "../ui";
import { paneTitle, sessionTitle, shortPath, tabTitle } from "../workspace/titles";

interface Row extends PaletteItem {
  shortcut?: string | null;
  header?: string;
  command?: Command;
  onSelect?: () => void;
}

function pageTitle(kind: string): string {
  switch (kind) {
    case "commands": return t("palette.searchCommands");
    case "theme": return t("palette.selectTheme");
    case "language": return t("language.palettePlaceholder");
    case "moveToTab": return t("palette.moveToTab");
    case "moveToSession": return t("palette.moveToSession");
    case "omgSSH": return t("palette.sshDestination");
    case "newTabShell": return t("palette.newTabShell");
    case "defaultShell": return t("palette.defaultShell");
    default: return "";
  }
}

export function CommandPalette() {
  const page = computed((): PalettePage => {
    const o = overlay();
    return (o?.kind === "palette" && o.page) || { kind: "commands" };
  });
  const query = signal("");
  const selected = signal(0);
  const aliases = signal<string[]>([]);
  effect(() => {
    if (page().kind !== "omgSSH") return;
    let active = true;
    cleanup(() => { active = false; });
    void readSSHHosts().then((value) => { if (active) aliases.set(value.aliases); });
  });
  // Only the command list creates a parent page. A shortcut, context menu
  // or double click opens a standalone operation with no palette behind it.
  let parent: { query: string; command: string } | undefined;
  type Lookup = { target: PaneTarget; path: string };
  const dir = signal<{ lookup: Lookup; choices: DirectoryChoices } | null>(null);

  // Subpages start clean. Returning restores the command by ID so a change
  // to availability cannot silently select an unrelated command by index.
  effect(() => {
    const p = page();
    untracked(() => {
      if (p.kind === "commands" && parent) {
        const previous = parent;
        parent = undefined;
        query.set(previous.query);
        selected.set(Math.max(0, rows().findIndex(row => row.key === previous.command)));
        return;
      }
      selected.set(0);
      if (p.kind === "plugin") {
        const pr = pluginPrompt();
        query.set(pr?.value ?? "");
      }
      else if (p.kind === "goToDirectory") {
        const target = focusedPaneTarget();
        const cwd = target?.pane === p.pane ? target.cwd : "";
        query.set(p.insert ? "" : withSlash(target?.location === "Local" ? shortPath(cwd) : cwd));
      } else query.set("");
    });
  });

  // Only changes to the parent directory need I/O. Keep the exact lookup
  // object across filtering, and drop late replies even after A → B → A.
  const lookup = computed<Lookup | null>((last) => {
    const p = page();
    if (p.kind !== "goToDirectory") return null;
    const target = focusedPaneTarget();
    if (!target || target.pane !== p.pane) return null;
    const q = query();
    const local = target.location === "Local";
    const slash = local ? Math.max(q.lastIndexOf("/"), q.lastIndexOf("\\")) : q.lastIndexOf("/");
    const parent = q.slice(0, slash + 1);
    const path = parent ? (local ? expand(parent) : parent) : target.cwd;
    return last?.target === target && last.path === path ? last : { target, path };
  });
  effect(() => {
    const request = lookup();
    if (!request) return;
    void directoryChoices(request.target, request.path).then((choices) => {
      if (choices && lookup() === request) dir.set({ lookup: request, choices });
    }).catch(() => {
      if (lookup() === request) dir.set(null);
    });
  });

  const rows = computed<Row[]>(() => {
    const p = page();
    const q = query();
    switch (p.kind) {
      case "commands":
        return commandRows(q);
      case "builtin":
        return p.rows(q);
      case "omgSSH": {
        const host = q.trim();
        if (host && !A.isSSHDestination(host)) return [];
        const connect = (name: string) => {
          closeOverlay();
          void A.newRemoteTab(p.session, name);
        };
        const out: Row[] = host ? [{
          key: "omg-ssh-connect", label: t("palette.connectTo", { host }), detail: "omgd", trailingReturn: true,
          run: () => connect(host),
        }] : [];
        for (const item of sshDestinations(settings().sshFavorites, settings().sshRecent, aliases(), host)) {
          if (host && hostKey(host) === hostKey(item.host)) continue;
          out.push({
            key: "ssh-host-" + item.host, label: item.host,
            detail: item.favorite ? t("palette.favorite") : item.recent ? t("palette.recent") : t("palette.sshConfig"),
            run: () => connect(item.host),
          });
        }
        return out;
      }
      case "renameTab": {
        const name = q.trim();
        const out: Row[] = [];
        if (name) out.push({ key: "rename", label: t("palette.renameTo", { name }), trailingReturn: true, run: () => A.renameTab(p.tab, name).then(closeOverlay) });
        out.push({ key: "restore", label: t("palette.restoreDefaultTitle"), trailingReturn: !name, run: () => A.renameTab(p.tab, null).then(closeOverlay) });
        return out;
      }
      case "renameSession": {
        const name = q.trim();
        return name
          ? [{ key: "rename", label: t("palette.renameTo", { name }), trailingReturn: true, run: () => A.renameSession(p.session, name).then(closeOverlay) }]
          : [];
      }
      case "renamePane": {
        const name = q.trim();
        const out: Row[] = [];
        if (name) out.push({ key: "rename", label: t("palette.renameTo", { name }), trailingReturn: true, run: () => A.renamePane(p.pane, name).then(closeOverlay) });
        out.push({ key: "restore", label: t("palette.restoreDefaultTitle"), trailingReturn: !name, run: () => A.renamePane(p.pane, null).then(closeOverlay) });
        return out;
      }
      case "goToDirectory":
        return dirRows(p.insert, q);
      case "plugin": {
        // A plugin's rex.ui.pick or rex.ui.input.
        const pr = pluginPrompt();
        if (!pr || pr.id !== p.id) return [];
        if (pr.kind === "input") {
          return [{ key: "submit", label: q ? `“${q}”` : pr.title, trailingReturn: true, run: () => answerPrompt(q) }];
        }
        const picks: Row[] = fuzzyFilter(q, pr.items, (it) => `${it.title} ${it.subtitle ?? ""}`).map(({ item, match }) => ({
          key: `p-${item.id}`,
          label: item.title,
          matches: match.indices.filter((i) => i < item.title.length),
          detail: item.subtitle,
          run: () => answerPrompt(pr.multiple ? [item.value] : item.value),
        }));
        // rex.ui.pick{ allow_other = true }: what was typed is an answer too.
        if (pr.other && q) picks.push({ key: "p-other", label: `“${q}”`, trailingReturn: picks.length === 0, run: () => answerPrompt({ text: q }) });
        return picks;
      }
      case "theme":
        return themeRows(q);
      case "language": {
        const sysName = languageDisplayName(resolveSystemLocale());
        const currentPref = settings().language || "auto";
        const choices = [
          {
            id: "auto",
            label: t("language.systemDefault", { name: sysName }),
            search: `auto system default 跟随系统 ${sysName}`,
          },
          ...availableLanguages().map((lang) => ({
            id: lang.locale,
            label: lang.label,
            search: `${lang.label} ${lang.englishLabel} ${lang.locale}`,
          })),
        ];
        return fuzzyFilter(q, choices, (c) => c.search).map(({ item, match }) => ({
          key: `lang-${item.id}`,
          label: item.label,
          matches: match.indices.filter((i) => i < item.label.length),
          icon: "globe" as const,
          check: currentPref === item.id,
          run: () => {
            setLanguage(item.id);
            closeOverlay();
          },
        }));
      }
      case "newTabShell":
        return fuzzyFilter(q, shellChoices(), (c) => c.name).map(({ item, match }) => ({
          key: `shell-${item.id}`,
          label: item.name,
          matches: match.indices,
          icon: "terminal" as const,
          detail: item.id === settings().shell || (settings().shell === "auto" && item === shellChoices()[0]) ? t("common.default") : undefined,
          run: () => {
            closeOverlay();
            newTabWithShell(item.id);
          },
        }));
      case "defaultShell": {
        const choices = [{ id: "auto", name: t("settings.terminal.automaticShell", { name: shellChoices()[0]?.name ?? "PowerShell" }) }, ...shellChoices()];
        return fuzzyFilter(q, choices, (c) => c.name).map(({ item, match }) => ({
          key: `default-${item.id}`,
          label: item.name,
          matches: match.indices,
          check: settings().shell === item.id,
          run: () => {
            setSetting("shell", item.id);
            closeOverlay();
          },
        }));
      }
      case "moveToTab": {
        const s = currentSession();
        const tabs = (s?.tabs ?? []).filter((t_) => !t_.layout || true);
        const filtered = fuzzyFilter(q, tabs, (t_) => tabTitle(t_));
        return [
          { key: "new", label: t("palette.newTab"), icon: "plus" as const, run: () => A.movePaneToTab(p.pane, null).then(closeOverlay) },
          ...filtered.map(({ item, match }) => ({
            key: `t${item.id}`,
            label: tabTitle(item),
            matches: match.indices,
            icon: "terminal" as const,
            run: () => A.movePaneToTab(p.pane, item.id).then(closeOverlay),
          })),
        ];
      }
      case "moveToSession": {
        const others = sessions().filter((s) => !s.tabs.some((t) => t.id === p.tab));
        return fuzzyFilter(q, others, sessionTitle).map(({ item, match }) => ({
          key: `s${item.id}`,
          label: sessionTitle(item),
          matches: match.indices,
          icon: "stack" as const,
          run: () => A.moveTabToSession(p.tab, item.id).then(closeOverlay),
        }));
      }
      default:
        return [];
    }
  });

  function commandRows(q: string): Row[] {
    const cmds = paletteCommands();
    const list = fuzzyFilter(q, cmds, (c) => c.title.replace("...", "…") + (c.keywords ? ` ${c.keywords}` : ""));
    const out: Row[] = list.map(({ item, match }) => ({
      key: item.id,
      label: item.title.replace("...", "…"),
      matches: match.indices.filter((i) => i < item.title.length),
      shortcut: shortcutLabel(bindingsOf(item)[0]),
      chevron: item.page,
      command: item,
      run: () => {
        if (item.page) parent = { query: q, command: item.id };
        else closeOverlay();
        item.run();
      },
    }));
    // Sessions and tabs are found here too.
    if (q.trim()) {
      for (const { item, match } of fuzzyFilter(q, sessions(), sessionTitle)) {
        out.push({
          key: `s${item.id}`,
          label: sessionTitle(item),
          matches: match.indices,
          icon: "stack",
          detail: t("palette.session"),
          run: () => {
            closeOverlay();
            import("../nex/client").then((m) => m.currentSessionId.set(item.id));
          },
        });
      }
      const tabs = sessions().flatMap((s) => s.tabs.map((t) => ({ s, t })));
      for (const { item, match } of fuzzyFilter(q, tabs, (x) => tabTitle(x.t))) {
        out.push({
          key: `t${item.t.id}`,
          label: tabTitle(item.t),
          matches: match.indices,
          icon: "terminal",
          detail: sessionTitle(item.s),
          run: () => {
            closeOverlay();
            import("../nex/client").then((m) => m.currentSessionId.set(item.s.id));
            A.selectTab(item.t.id);
          },
        });
      }
    }
    return out;
  }

  function dirRows(insert: boolean, q: string): Row[] {
    const loaded = dir();
    if (!loaded || loaded.lookup !== lookup()) return [];
    const d = loaded.choices;
    const local = loaded.lookup.target.location === "Local";
    const display = (path: string) => local ? shortPath(path) : path;
    const slash = local ? Math.max(q.lastIndexOf("/"), q.lastIndexOf("\\")) : q.lastIndexOf("/");
    const filter = q.slice(slash + 1);
    const base = (local ? d.path.replace(/\\/g, "/") : d.path).replace(/\/$/, "");
    const here: Row = {
      key: "here",
      header: t("palette.goTo"),
      label: baseNameOf(base) || base || "/",
      icon: "folder",
      detail: display(base || "/"),
      run: () => choosePath(loaded.lookup, insert, base || "/"),
    };
    const entries = (d.entries ?? []).filter((e) => e.is_dir || insert);
    const filtered = fuzzyFilter(filter, entries, (e) => e.name)
      .filter(({ item }) => filter.startsWith(".") || !item.name.startsWith("."))
      .slice(0, 400);
    const list = filtered.map(({ item, match }) => ({
      key: item.name,
      label: item.name,
      matches: match.indices,
      icon: (item.is_dir ? "folder" : "file") as "folder" | "file",
      chevron: item.is_dir,
      run: () => choosePath(loaded.lookup, insert, `${base}/${item.name}`),
      // Tab or → descends.
      onSelect: item.is_dir ? () => query.set(withSlash(display(`${base}/${item.name}`))) : undefined,
    }));
    return filter ? list : [here, ...list];
  }

  function themeRows(q: string): Row[] {
    const want = appearance();
    const all = [...extraThemes(), ...builtInThemes];
    const current = activeTheme();
    const ordered = [current, ...all.filter((t) => t.id !== current.id).sort((a, b) => a.name.localeCompare(b.name))];
    return fuzzyFilter(q, ordered, (t) => t.name).map(({ item, match }) => ({
      key: item.id,
      label: item.name,
      matches: match.indices,
      icon: item.appearance === "dark" ? ("moon" as const) : ("sun" as const),
      check: item.id === current.id && previewTheme() == null,
      detail: item.appearance !== want ? (item.appearance === "dark" ? t("settings.interface.schemeDark") : t("settings.interface.schemeLight")) : undefined,
      run: () => {
        previewTheme.set(null);
        setSetting(item.appearance === "dark" ? "darkTheme" : "lightTheme", item.id);
        if (item.appearance !== want) setSetting("colorScheme", item.appearance);
        closeOverlay();
      },
      onSelect: () => previewTheme.set(item.id),
    }));
  }

  // Preview the selected theme as the selection moves.
  effect(() => {
    const p = page();
    const r = rows()[selected()];
    if (p.kind === "theme" && r) untracked(() => previewTheme.set(r.key));
  });
  cleanup(() => previewTheme.set(null));

  function choosePath(request: Lookup, insert: boolean, path: string) {
    if (lookup() !== request || /[\x00-\x1f\x7f]/.test(path)) return;
    const { pane, location } = request.target;
    closeOverlay();
    const native = location === "Local" && path.match(/^\/[A-Za-z]:\//) ? path.slice(1) : path;
    const quoted = location === "Local" ? quotePath(native) : "'" + native.replace(/'/g, "'\\''") + "'";
    // Typed without Enter: the person sees it and decides.
    if (insert) Nex.sendText(pane, quoted);
    else Nex.sendText(pane, `cd ${quoted}`);
    setTimeout(() => terminalRef(pane)?.focus(), 0);
  }

  const move = (d: number) => {
    const n = rows().length;
    if (n === 0) return;
    selected.set((selected() + d + n) % n);
  };
  // Enter reaches both the field's submit and the overlay's key binding;
  // run the row once per key press.
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    queueMicrotask(() => (running = false));
    rows()[selected()]?.run();
  };
  const back = () => {
    const p = page();
    if (p.kind === "theme") previewTheme.set(null);
    if (p.kind !== "commands" && parent) overlay.set({ kind: "palette" });
    else cancelOverlay();
  };
  // Over the focused view: the terminal binds these keys itself while it
  // has the keyboard, and its bindings would otherwise win.
  const off = keymap.bind(
    {
      up: () => move(-1),
      down: () => move(1),
      pageup: () => move(-10),
      pagedown: () => move(10),
      escape: back,
      enter: run,
      tab: () => rows()[selected()]?.onSelect?.(),
      "mod+enter": () => {
        const c = rows()[selected()]?.command;
        if (c) openSettings("shortcuts");
      },
    },
    { when: "always", repeat: true, overFocused: true },
  );
  cleanup(off);
  effect(() => {
    // Keep the selection on the list when it shrinks.
    const n = rows().length;
    if (selected() >= n) untracked(() => selected.set(Math.max(0, n - 1)));
  });

  const placeholder = () => {
    const p = page();
    if (p.kind === "renameTab") {
      const tab = currentSession()?.tabs.find((x) => x.id === p.tab);
      return tab ? tabTitle(tab) : t("palette.tabName");
    }
    if (p.kind === "builtin") return p.placeholder;
    if (p.kind === "renameSession") return sessionTitle(sessions().find((s) => s.id === p.session)) || t("palette.sessionName");
    if (p.kind === "renamePane") return paneTitle(paneInfo(p.pane)) || t("palette.paneName");
    if (p.kind === "goToDirectory") return "~/";
    if (p.kind === "plugin") {
      const pr = pluginPrompt();
      return pr?.placeholder ?? pr?.title ?? "";
    }
    return pageTitle(p.kind);
  };

  // Whether there are no rows, apart from the rows themselves: the list is
  // made again only when this flips, not each time the rows are rebuilt
  // (a new list would start back at its top).
  const empty = computed(() => rows().length === 0);
  const emptyText = () => {
    const p = page();
    if (p.kind === "builtin" && p.empty) return p.empty(query());
    if (p.kind === "omgSSH") return t("palette.enterSshHost");
    return p.kind === "renameSession" ? t("palette.typeNewName") : t("common.noMatches");
  };

  // Up to 15 rows, never past the window: 75 above, the field, the footer
  // and a margin below.
  const room = signal(15 * 28);
  const listHeight = () => Math.max(28, Math.min(Math.min(rows().length, 15) * 28, Math.floor(room() / 28) * 28));

  return (
    <View
      class="absolute inset-0"
      onPress={cancelOverlay}
      testID="palette-backdrop"
      onLayout={(e) => {
        const h = e?.bounds?.size?.height;
        if (h) room.set(h - 75 - 30 - 6 - 34 - 24);
      }}
    >
      <View class="absolute left-0 right-0 items-center" style={{ top: 75 }}>
        <PanelFrame width={331} testID="command-palette">
          <View onPress={() => {}}>
            <PanelSearch
              testID="palette-input"
              placeholder={placeholder()}
              value={query()}
              onChange={(v) => {
                query.set(v);
                selected.set(0);
              }}
              onSubmit={run}
            />
            <View class="mt-1.5" style={{ height: empty() ? 28 : listHeight(), overflow: "hidden" }}>
              {empty() ? (
                <EmptyRow text={emptyText()} />
              ) : (
                <ScrollList
                  rows={rows()}
                  selected={selected()}
                  search={`${page().kind}\n${query()}`}
                  onRun={(i) => rows()[i]?.run()}
                />
              )}
            </View>
            {page().kind === "commands" ? (
              <View class="-mx-1.5 -mb-1.5 mt-1.5 h-[34px] border-t border-panel-separator flex-row items-center justify-end gap-3 px-3">
                <Text class="text-[11px] text-panel-glyph">{t("palette.changeKeybinding")}</Text>
                <Keycap label={shortcutLabel("mod+enter") ?? "⌘↩"} />
                <Text class="text-[11px] text-panel-glyph">{t("palette.action")}</Text>
                <Keycap label="Return" icon="returnKey" />
              </View>
            ) : null}
          </View>
        </PanelFrame>
      </View>
    </View>
  );
}

/** A row's height. */
const ROW = 28;

function ScrollList(props: {
  rows: Row[];
  selected: number;
  /** The page and query the rows answer; a new search reveals the selection. */
  search: string;
  onRun: (i: number) => void;
}) {
  let list: ListRef | undefined;
  // The rows again, each the object it was while it looks the same: they are
  // made anew whenever the model behind them changes (a pane's title, a
  // session's activity), and a list given new objects binds all its cells.
  const rows = computed((last: Row[] | undefined): Row[] => {
    const was = new Map(last?.map((r) => [r.key, r]));
    const now = props.rows.map((r) => {
      const old = was.get(r.key);
      return old && looksSame(old, r) ? old : r;
    });
    return last && now.length === last.length && now.every((r, i) => r === last[i]) ? last : now;
  });
  let height = 0;
  // Scroll only when the selection leaves the list, and only as far as it
  // must: moving down past the last visible row pages the list on one row at
  // a time, as lists do (the row's group header shows with the first).
  const reveal = async (i: number) => {
    const start = await list?.measureScrollPosition();
    // Another row was selected meanwhile: it is revealed in its own turn.
    if (!start || i !== untracked(() => props.selected)) return;
    const all = untracked(rows);
    const tall = (n: number) => ROW + (all[n]?.header ? PANEL_HEADER : 0);
    if (i < start.index || (i === start.index && start.offset > 0)) {
      list?.scrollToIndex({ index: i, viewPosition: 0, animated: false });
      return;
    }
    let bottom = -start.offset;
    for (let n = start.index; n <= i; n++) bottom += tall(n);
    if (height > 0 && bottom > height) list?.scrollToIndex({ index: i, viewPosition: 1, animated: false });
  };
  // What was last revealed. With the rows made anew and the same selection,
  // revealing it again would pull a list scrolled away with the wheel back
  // to the selected row, seconds later.
  let shown = "";
  effect(() => {
    const i = props.selected;
    const key = rows()[i]?.key;
    const now = `${props.search}\n${i}\n${key}`;
    if (key == null || now === shown) return;
    shown = now;
    void reveal(i);
  });
  return (
    <List
      class="flex-1"
      testID="palette-list"
      ref={(l: ListRef) => (list = l)}
      each={rows()}
      keyExtractor={(r) => r.key}
      estimatedItemSize={ROW}
      onLayout={(e) => (height = e.bounds.size.height)}
    >
      {(r, i) => {
        const header = computed(() => r().header);
        // Only the rows the selection leaves and reaches change.
        const selected = computed(() => i() === props.selected);
        return (
          <View>
            {header() ? <PanelHeader title={header()!} /> : null}
            <PanelRow
              testID={`palette-row-${r().key}`}
              label={r().label}
              matches={r().matches}
              icon={r().icon}
              detail={r().detail}
              shortcut={r().shortcut}
              chevron={r().chevron}
              check={r().check}
              checkColumn={r().check !== undefined}
              trailingReturn={r().trailingReturn}
              selected={selected()}
              onPress={() => props.onRun(i())}
            />
          </View>
        );
      }}
    </List>
  );
}

/** Whether two rows of one key draw the same. What they do is read from the
 * newest (`onRun`). */
function looksSame(a: Row, b: Row): boolean {
  return (
    a.label === b.label &&
    a.detail === b.detail &&
    a.icon === b.icon &&
    a.shortcut === b.shortcut &&
    a.chevron === b.chevron &&
    a.check === b.check &&
    a.trailingReturn === b.trailingReturn &&
    a.header === b.header &&
    (a.matches?.length ?? 0) === (b.matches?.length ?? 0) &&
    (a.matches ?? []).every((m, i) => m === b.matches![i])
  );
}

function withSlash(p: string): string {
  return p && !p.endsWith("/") ? p + "/" : p;
}

function baseNameOf(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

import { homedir } from "os";
function expand(p: string): string {
  if (p.startsWith("~")) {
    let home = "";
    try {
      home = homedir().replace(/\\/g, "/");
    } catch {}
    return home + p.slice(1);
  }
  return p;
}

import { platform } from "nsh";
/** A path quoted for the shell: double quotes on Windows (PowerShell and
 * cmd both take them), single quotes elsewhere. */
function quotePath(p: string): string {
  if (!/[\s'"$`()&;|<>*?#]/.test(p)) return p;
  if (platform.os === "windows") return `"${p.replace(/"/g, '""')}"`;
  return `'${p.replace(/'/g, "'\\''")}'`;
}
