import { cleanup, computed, effect, keymap, List, signal, Text, untracked, View, type InputRef, type ListRef, type ViewRef } from "nsh";
import type { PaneTarget } from "../../nex/target";
import { t } from "../../state/i18n";
import { dialogsOpen, editorOpen, find, inspectorFocused, openSettings, overlay, resumeAfterPopup, settingsOpen } from "../../state/ui";
import {
  Button, Icon, IconButton, InspectorNote, InspectorPillSwitch, InspectorRefresh, InspectorRow,
  InspectorSectionHeader, SearchField, SidebarMenuButton, tooltip,
} from "../../ui";
import { closeEditor, openEditor } from "../editor";
import { itemKey, sameRepo } from "./cache";
import { ForgeDetail } from "./ForgeDetail";
import { age, failure, indicator, rowHint, statusLabel } from "./format";
import { createInbox, type Inbox, type Source } from "./inbox";
import { groupOf, groups, matches, reference, type Filter } from "./list";
import type { Item, Kind, Repository, Scope } from "./model";

function Row(props: {
  repo: Repository;
  item: Item;
  selected: boolean;
  hovered: boolean;
  onHoverChange: (hovered: boolean) => void;
  onPress: () => void;
}) {
  const item = () => props.item;
  const id = () => reference(props.repo, item());
  const status = () => indicator(item().status);
  const secondary = () => props.selected ? "text-sidebar-label-selected" : "text-sidebar-label";
  return (
    <InspectorRow testID={`forge-${item().kind}-${item().number}`} multiline
      selected={props.selected} hovered={props.hovered} onHoverChange={props.onHoverChange}
      label={[id(), item().title, statusLabel(item().status)].join(" · ")} tooltip={rowHint(item())} onPress={props.onPress}>
      <View class="flex-1 min-w-0 flex-row items-start gap-2 py-1">
        <View class="pt-0.5"><Icon name={status().icon} size={14} tone={status().tone} /></View>
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-[13px] font-medium text-sidebar-item line-clamp-2">{item().title}</Text>
          <View class="flex-row gap-1.5 items-center min-w-0">
            <Text class={`text-[11px] shrink-0 ${secondary()}`} style={{ fontVariant: ["tabular-nums"] }}>{id()}</Text>
            <Text class={`text-[11px] flex-1 min-w-0 line-clamp-1 ${secondary()}`}>
              {[item().author, age(item().updated)].filter(Boolean).join(" · ")}
            </Text>
            {item().kind === "issue" && item().status === "open" && item().labels.length ? (
              <Text class={`text-[11px] max-w-[30%] line-clamp-1 ${secondary()}`}>{item().labels[0]}</Text>
            ) : item().kind === "pr" || item().status !== "open" ? (
              <Text class={`text-[11px] font-medium shrink-0 text-${status().tone}`}>{statusLabel(item().status)}</Text>
            ) : null}
          </View>
        </View>
      </View>
    </InspectorRow>
  );
}

const filterName = (key: Filter) => key === "all" || key === "assigned" || key === "unassigned"
  ? t(`ext.forge.${key}`) : statusLabel(key);

function Filters(props: {
  inbox: Inbox;
  width: number;
  items: Item[];
  filter: Filter;
  onFilter: (key: Filter) => void;
  select: (options: { kind?: Kind; scope?: Scope }) => void;
}) {
  const box = props.inbox;
  const gitlab = () => box.repo()?.provider === "gitlab";
  const requestLabel = () => props.width < 310 ? (gitlab() ? "MR" : "PR") : (gitlab() ? t("ext.forge.mr") : t("ext.forge.pr"));
  const states = computed(() => [
    { value: "open", label: t("ext.forge.scopeOpen") },
    { value: "closed", label: t("ext.forge.scopeClosed") },
    ...(box.kind() === "pr" ? [{ value: "merged" as const, label: t("ext.forge.status.merged") }] : []),
    { value: "all", label: t("ext.forge.scopeAll") },
  ] as const);
  const options = computed(() => groups(box.kind(), props.items, props.filter).map(({ key, count }) => ({
    value: key, label: filterName(key) + " " + count,
  })));
  const scopeTitle = () => states().find(s => s.value === box.scope())?.label ?? t("ext.forge.scopeOpen");
  const collapse = () => options().reduce((n, o) => n + 16 + o.label.replace(/[^\x00-\x7f]/g, "xx").length * 6.5, 0) > props.width - 24;
  return (
    <View class="px-3 gap-1.5 min-w-0">
      <View class="flex-row items-center min-w-0 gap-1.5">
        <InspectorPillSwitch testID="forge-kind" compact collapsed={false} label={t("ext.forge.kind")}
          options={[{ value: "pr", label: requestLabel() }, { value: "issue", label: t("ext.forge.issues") }] as const}
          value={box.kind()} onChange={kind => props.select({ kind })} />
        <View class="flex-1" />
        <SidebarMenuButton testID="forge-scope" label={t("ext.forge.scope") + " · " + scopeTitle()} title={scopeTitle()}
          items={() => states().map(s => ({ label: s.label, checked: s.value === box.scope(), onSelect: () => props.select({ scope: s.value }) }))} />
      </View>
      {options().length > 1 ? (
        <View class="flex-row items-center min-w-0" testID="forge-filters">
          <InspectorPillSwitch testID="forge-filter" value={props.filter} label={t("ext.forge.filter")} options={options()}
            compact collapsed={collapse()} onChange={props.onFilter} />
          {collapse() && !box.next() ? <>
            <View class="flex-1" />
            <Text class="text-[11px] text-sidebar-label">{t("ext.forge.total", { n: box.rows().length })}</Text>
          </> : null}
        </View>
      ) : null}
    </View>
  );
}

export function ForgeInspector(props: { target: PaneTarget; source: Source; register: (fn: () => void) => void }) {
  const { target, source } = props;
  const box = createInbox(source);
  const width = signal(348);
  const filter = signal<Filter>("all");
  const search = signal(false);
  const query = signal("");
  const cursorKey = signal<string | null>(null);
  const hoveredKey = signal<string | null>(null);
  const opened = signal<{ repo: Repository; item: Item } | null>(null);
  const focused = signal(false);
  const listFocused = signal(false);
  const searchFocused = signal(false);
  const returning = signal(false);
  const matchesQuery = computed(() => box.rows().filter(item => matches(item, query())));
  const visible = computed(() => matchesQuery().filter(item => filter() === "all" || groupOf(item) === filter()));
  const activeKey = computed(() => {
    const cursor = cursorKey();
    if (cursor) return cursor;
    const currentDoc = opened();
    if (currentDoc && sameRepo(currentDoc.repo, box.repo())) {
      return itemKey(currentDoc.item.kind, currentDoc.item.number);
    }
    return null;
  });
  const activeHover = computed(() => {
    const k = hoveredKey();
    return k && visible().some(item => itemKey(item.kind, item.number) === k) ? k : null;
  });
  let root: ViewRef | undefined;
  let list: ListRef | undefined;
  let input: InputRef | undefined;
  let disposed = false;

  function close() {
    if (!untracked(opened)) return;
    opened.set(null);
    closeEditor();
  }
  function show(item: Item) {
    const repo = box.repo();
    if (!repo || disposed || !source.current() || !visible().includes(item)) return;
    const key = itemKey(item.kind, item.number);
    cursorKey.set(key);
    const prev = untracked(opened);
    if (prev && sameRepo(prev.repo, repo) && itemKey(prev.item.kind, prev.item.number) === key) return;
    const doc = { repo, item };
    opened.set(doc);
    openEditor(target, () => (
      <ForgeDetail
        repo={repo}
        item={item}
        provider={source.provider(repo)}
        patch={() => source.patch(repo, item)}
        cache={source.caching?.cache}
        scope={source.caching?.scope}
        current={() => !disposed && source.current() && sameRepo(box.repo(), repo) && untracked(opened) === doc}
        onClose={() => {
          if (untracked(opened) !== doc) return;
          opened.set(null);
          if (!disposed && source.current() && !editorOpen() && !settingsOpen() && !overlay() && !dialogsOpen() && !find()) {
            // Claim focus before the terminal schedules its own restoration.
            inspectorFocused.set(true);
            returning.set(true);
          }
        }}
      />
    ));
  }
  // Schedule from the surviving panel. The editor has been unmounted and
  // the overlay drawer may need a layout pass before its input is focusable.
  effect(() => {
    if (!returning()) return;
    const timer = setTimeout(() => {
      returning.set(false);
      if (disposed || untracked(opened) || !source.current() || editorOpen() || settingsOpen() || overlay() || dialogsOpen() || find()) {
        if (!focused()) inspectorFocused.set(false);
        return;
      }
      if (search()) input?.focus();
      else root?.focus();
    }, 0);
    cleanup(() => clearTimeout(timer));
  });
  function resetFilter() {
    filter.set("all");
    query.set("");
    cursorKey.set(null);
    hoveredKey.set(null);
  }
  function select(options: { kind?: Kind; scope?: Scope; repo?: Repository }) {
    if (disposed || !source.current()) return;
    const currentDoc = untracked(opened);
    if (options.repo && currentDoc && !sameRepo(options.repo, currentDoc.repo)) close();
    resetFilter();
    void box.select(options);
  }
  function refresh() {
    if (disposed || !source.current() || box.loading()) return;
    hoveredKey.set(null);
    void box.refresh();
  }
  function move(delta: number) {
    const rows = visible();
    if (!rows.length) return;
    const current = activeKey();
    const index = rows.findIndex(item => itemKey(item.kind, item.number) === current);
    const next = index < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, index + delta));
    const targetItem = rows[next]!;
    cursorKey.set(itemKey(targetItem.kind, targetItem.number));
    list?.scrollToIndex({ index: next, viewPosition: 0.5, animated: false });
  }
  function submit() {
    const current = activeKey();
    const item = visible().find(row => itemKey(row.kind, row.number) === current) ?? visible()[0];
    if (item) show(item);
  }
  function startSearch() {
    if (search()) input?.focus();
    else search.set(true);
  }
  function endSearch() {
    search.set(false);
    query.set("");
    root?.focus();
  }
  resumeAfterPopup(searchFocused, () => {
    if (!disposed && source.current() && search() && !editorOpen()) {
      inspectorFocused.set(true);
      input?.focus();
    }
  });
  // Only claim keys while this list or its search input is focused. The
  // editor owns Escape until it closes. No global terminal text shortcuts.
  effect(() => {
    if (!focused() || editorOpen() || overlay() || dialogsOpen() || find()) return;
    const always = { when: "always" as const, overFocused: true };
    cleanup(keymap.bind("mod+f", startSearch, always));
    cleanup(keymap.bind("escape", () => search() ? endSearch() : root?.blur(), always));
    if (!listFocused()) return;
    cleanup(keymap.bind("down", () => move(1), { ...always, repeat: true }));
    cleanup(keymap.bind("up", () => move(-1), { ...always, repeat: true }));
    cleanup(keymap.bind("enter", submit));
  });
  props.register(refresh);
  cleanup(() => {
    disposed = true;
    box.dispose();
    close();
    if (untracked(focused) || untracked(returning)) inspectorFocused.set(false);
  });
  untracked(() => void box.init());
  const remote = target.location === "Local" ? undefined : target.location.Ssh.host;
  const repoName = () => box.repo()?.path ?? t("ext.forge.title");
  const hint = () => box.repo() ? box.repo()!.host + "/" + box.repo()!.path : undefined;
  const failed = () => box.error() && !box.rows().length;
  const filtered = () => !!query().trim() || filter() !== "all";
  return (
    <View class="flex-1 min-w-0 min-h-0 overflow-hidden" testID="forge-inbox" focusable ref={ref => { root = ref; }}
      onLayout={e => width.set(e.bounds.size.width)}
      onFocus={() => listFocused.set(true)} onBlur={() => listFocused.set(false)}
      onFocusIn={() => { focused.set(true); inspectorFocused.set(true); }}
      onFocusOut={() => { focused.set(false); inspectorFocused.set(false); }}>
      <InspectorSectionHeader testID="forge-header" titleID="forge-title" titleHint={hint()} host={remote} hostID="forge-host"
        title={box.repos().length > 1 ? undefined : repoName()}
        leading={box.repos().length > 1 ? <SidebarMenuButton testID="forge-remote" labelID="forge-title" align="start"
          title={repoName()} label={t("ext.forge.remote") + " · " + hint()} hint={hint()}
          items={() => box.repos().map(repo => ({ label: repo.remote + " · " + repo.host + "/" + repo.path,
            checked: sameRepo(box.repo(), repo), onSelect: () => select({ repo }) }))} /> : undefined}
        trailing={<>
          {box.repo() ? <IconButton icon="search" size={14} variant="pane" testID="forge-find" label={t("ext.forge.search")}
            active={search()} onPress={() => search() ? endSearch() : startSearch()} /> : null}
          <InspectorRefresh buttonTestID="forge-refresh" label={t("ext.forge.refresh")} isRefreshing={box.loading()} onPress={refresh} />
        </>}
        below={box.repo() ? <Filters inbox={box} items={matchesQuery()} width={width()} filter={filter()}
          onFilter={value => { filter.set(value); cursorKey.set(null); hoveredKey.set(null); root?.focus(); }} select={select} /> : null} />
      {search() ? <View class="px-3 pb-2">
        <SearchField variant="sidebar" testID="forge-search" inputRef={ref => { input = ref; }} autoFocus
          value={query()} placeholder={t("ext.forge.search")} onChange={v => { query.set(v); cursorKey.set(null); }}
          onFocus={() => searchFocused.set(true)} onBlur={() => searchFocused.set(false)} onSubmit={submit}
          onClear={() => query.set("")} clearLabel={t("common.clear")} onDismiss={endSearch} />
      </View> : null}
      {failed() ? (
        <InspectorNote testID="forge-error" icon="gitPullRequest" error={box.error() !== "notRepo" && box.error() !== "noRemote"}
          text={failure(box.error()!, box.repo())} action={box.error() === "noRemote" ? {
            label: t("ext.forge.settings"), onPress: () => openSettings("forge"), testID: "forge-settings",
          } : { label: t("common.retry"), onPress: refresh, testID: "forge-retry" }} />
      ) : box.loading() && !box.rows().length ? (
        <InspectorNote testID="forge-loading" icon="spinner" text={t("common.loading")} />
      ) : visible().length ? (
        <View class="flex-1 min-h-0" onMouseLeave={() => hoveredKey.set(null)}>
          <List class="flex-1 min-h-0" testID="forge-list" contentClass="pb-2" each={visible()} ref={ref => { list = ref; }}
            keyExtractor={item => itemKey(item.kind, item.number)} estimatedItemSize={66}>
            {item => {
              const key = () => itemKey(item().kind, item().number);
              return (
                <Row
                  repo={box.repo()!}
                  item={item()}
                  selected={key() === activeKey()}
                  hovered={activeHover() === key()}
                  onHoverChange={over => {
                    const k = key();
                    hoveredKey.set(over ? k : untracked(hoveredKey) === k ? null : untracked(hoveredKey));
                  }}
                  onPress={() => show(item())}
                />
              );
            }}
          </List>
        </View>
      ) : (
        <InspectorNote testID="forge-empty" icon={box.kind() === "pr" ? "gitPullRequest" : "issue"}
          text={filtered() ? t("ext.forge.noMatch") : box.kind() === "pr" ? t("ext.forge.emptyPr") : t("ext.forge.emptyIssues")}
          action={filtered() ? { label: t("ext.forge.clear"), onPress: resetFilter, testID: "forge-clear" } : undefined} />
      )}
      {box.error() && box.rows().length && !box.next() ? (
        <View class="px-3 py-1.5 border-t border-separator/50 min-w-0">
          <Text class="text-[11px] text-destructive line-clamp-2">{failure(box.error()!, box.repo())}</Text>
        </View>
      ) : null}
      {box.next() ? (
        <View class="px-3 py-2 border-t border-separator/50 gap-1 min-w-0">
          {box.error() ? <Text class="text-[11px] text-destructive">{failure(box.error()!, box.repo())}</Text> : null}
          <View class="flex-row items-center gap-2">
            <Text class="text-[11px] text-sidebar-label flex-1 line-clamp-1">{t("ext.forge.total", { n: box.rows().length })}</Text>
            <Button testID="forge-more" size="sm" variant="link" label={box.error() ? t("common.retry") : t("ext.forge.more")}
              disabled={box.loading()} onPress={() => void box.more()} />
          </View>
        </View>
      ) : null}
    </View>
  );
}
