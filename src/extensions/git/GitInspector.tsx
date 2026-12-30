import { cleanup, computed, effect, List, Scroll, signal, Text, untracked, View, type ListRef } from "nsh";
import { onPaneEvent, focusedPaneId } from "../../nex/client";
import { inspectorOpen } from "../../inspector/state";
import { GitActions } from "./GitActions";
import { windowFocused } from "../../state/ui";
import {
  color, colorTransition, Icon, IconButton, InspectorHeading,
  InspectorNote, InspectorRefresh, Pressable, rowFill, tooltip, translucent,
  type IconName,
} from "../../ui";
import { InspectorPillSwitch, InspectorRemoteBadge, InspectorSectionHeader } from "../../ui/inspector";
import { reviewable, type CheckedRepository } from "./actions";
import { gitModel, type GitSource, type GitState } from "./model";
import { sanitizeGitError, type Change, type Commit, type PatchLine, type Repository } from "./repository";

const areas = { staged: "Staged", working: "Unstaged", untracked: "Untracked", conflict: "Conflicts" };
const tabs = [{ value: "changes", label: "Changes" }, { value: "history", label: "History" }] as const;
type Page = typeof tabs[number]["value"];
const readable = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, (c) => JSON.stringify(c).slice(1, -1));
const filename = (file: string) => file.slice(file.lastIndexOf("/") + 1);
const dirBasename = (path: string) => {
  const clean = path.replace(/\/+$/, "");
  if (!clean) return path || "Git";
  return readable(clean.slice(clean.lastIndexOf("/") + 1) || "/");
};
const tone = (code: string) => code === "D" || code === "U" ? "text-destructive" : code === "A" || code === "?" ? "text-success" : "text-status-blocked";

const COLD_LOADING_DELAY_MS = 150;
const MAX_CACHE_ENTRIES = 6;

interface CachedGitEntry {
  repo?: CheckedRepository;
  history?: Commit[];
  readOnly?: string;
  error?: string;
  notGitRepo?: boolean;
  page: Page;
  scrollChanges: number;
  scrollHistory: number;
}

/** Target-keyed in-memory snapshot cache (strictly scoped by serverGen:pane:gen:location:cwd)
 * so switching Inspector tabs renders the last verified state on Frame 1 with zero flash. */
const gitSnapshotCache = new Map<string, CachedGitEntry>();

function readGitCache(key?: string): CachedGitEntry | undefined {
  if (!key) return undefined;
  const hit = gitSnapshotCache.get(key);
  if (!hit) return undefined;
  gitSnapshotCache.delete(key);
  gitSnapshotCache.set(key, hit);
  return hit;
}

function writeGitCache(key: string | undefined, entry: CachedGitEntry) {
  if (!key) return;
  gitSnapshotCache.delete(key);
  gitSnapshotCache.set(key, entry);
  while (gitSnapshotCache.size > MAX_CACHE_ENTRIES) {
    const oldest = gitSnapshotCache.keys().next().value;
    if (oldest === undefined) break;
    gitSnapshotCache.delete(oldest);
  }
}

export interface GitUnavailable {
  icon?: IconName;
  title?: string;
  text: string;
  action?: { label: string; onPress: () => void; testID?: string };
}

function Note(props: {
  icon?: IconName;
  title?: string;
  text: string;
  error?: boolean;
  action?: { label: string; onPress: () => void; testID?: string };
}) {
  return (
    <InspectorNote
      icon={props.icon ?? "gitBranch"}
      testID="git-note"
      title={props.title}
      text={props.text}
      error={props.error}
      action={props.action}
    />
  );
}

function UnavailableNote(props: { value: string | GitUnavailable }) {
  if (typeof props.value === "string") return <Note text={props.value} />;
  return (
    <Note
      icon={props.value.icon}
      title={props.value.title}
      text={props.value.text}
      action={props.value.action}
    />
  );
}

type ListPosition = { y: number };

function resumeList(position: ListPosition, onSave?: () => void) {
  const y = position.y;
  let pending = y > 0;
  let list: ListRef | undefined;
  return {
    ref: (r: ListRef) => { list = r; },
    onLayout: () => {
      if (!pending) return;
      pending = false;
      list?.scrollToOffset({ offset: y, animated: false });
    },
    onScroll: (event: { offset: { y: number } }) => {
      position.y = Math.max(0, event.offset.y);
      onSave?.();
    },
  };
}

function Changes(props: {
  files: Change[];
  select: (item: Change) => void;
  canQuickStage?: boolean;
  onQuickStage?: (item: Change) => void;
  position: ListPosition;
  onScrollSave?: () => void;
}) {
  const scroll = resumeList(props.position, props.onScrollSave);
  const rows = computed(() => (Object.keys(areas) as Change["area"][]).flatMap((area) => {
    const files = props.files.filter((f) => f.area === area);
    return files.map((file, index) => ({ file, count: index === 0 ? files.length : 0 }));
  }));
  return (
    <List class="flex-1" contentClass="py-1" testID="git-changes" each={rows()} keyExtractor={(r) => r.file.id} estimatedItemSize={34}
      ref={scroll.ref} onLayout={scroll.onLayout} onScroll={scroll.onScroll}>
      {(r, i) => {
        const f = () => r().file;
        const dir = () => f().path.slice(0, f().path.lastIndexOf("/") + 1);
        const path = () => readable(f().path) + (f().directory ? "/" : "");
        const hovered = signal(false);
        const canStage = () => !!props.canQuickStage && !!props.onQuickStage && reviewable(f());
        const staged = () => f().area === "staged";
        return (
          <View>
            {r().count ? <InspectorHeading title={areas[f().area]} count={r().count} /> : null}
            <View
              class="mx-1 rounded-[6px] flex-row items-center h-[30px]"
              style={{ ...colorTransition(), backgroundColor: rowFill(false, hovered()) }}
              onMouseEnter={() => hovered.set(true)}
              onMouseLeave={() => hovered.set(false)}
            >
              <Pressable
                testID={`git-file-${i()}`}
                label={`${areas[f().area]} ${path()}`}
                tooltip={path()}
                hintAlign="end"
                onPress={() => props.select(f())}
                class="flex-1 h-full px-2 flex-row gap-2 items-center min-w-0 rounded-[6px] focus-visible:outline-2 focus-visible:outline-ring"
              >
                <Icon name={f().directory ? "folder" : "file"} tone="fg-secondary" size={14} />
                <View class="flex-1 min-w-0 flex-row items-baseline gap-1.5 overflow-hidden">
                  <Text class="text-[13px] text-foreground line-clamp-1"
                    style={{ maxWidth: dir() ? "75%" : "100%", textOverflow: "ellipsis-middle" }}>
                    {readable(filename(f().path))}{f().directory ? "/" : ""}
                  </Text>
                  {dir() ? <Text class="flex-1 text-[11px] text-fg-secondary line-clamp-1"
                    style={{ textOverflow: "ellipsis-start" }}>{readable(dir())}</Text> : null}
                </View>
                {!(hovered() && canStage()) ? (
                  <Text class={`w-4 text-center font-mono font-semibold text-[12px] shrink-0 ${tone(f().status)}`}>{f().status}</Text>
                ) : null}
              </Pressable>
              {hovered() && canStage() ? (
                <View class="flex-row items-center pr-1 gap-0.5 shrink-0">
                  <IconButton
                    testID={`git-quick-${staged() ? "unstage" : "stage"}-${i()}`}
                    variant="tab"
                    size={12}
                    icon={staged() ? "minus" : "plus"}
                    label={staged() ? `Unstage ${path()}` : `Stage ${path()}`}
                    hintAlign="end"
                    onPress={() => props.onQuickStage?.(f())}
                  />
                  <Text class={`w-4 text-center font-mono font-semibold text-[12px] shrink-0 ${tone(f().status)}`}>{f().status}</Text>
                </View>
              ) : null}
            </View>
          </View>
        );
      }}
    </List>
  );
}

function History(props: {
  commits: Commit[];
  select: (item: Commit) => void;
  position: ListPosition;
  onScrollSave?: () => void;
}) {
  const scroll = resumeList(props.position, props.onScrollSave);
  return (
    <List class="flex-1" contentClass="py-1" testID="git-history" each={props.commits} keyExtractor={(c) => c.id} estimatedItemSize={52}
      ref={scroll.ref} onLayout={scroll.onLayout} onScroll={scroll.onScroll}>
      {(c, i) => {
        // Preserve Git order even when adjacent author dates aren't monotonic.
        const first = () => props.commits[i() - 1]?.date !== c().date;
        const last = () => props.commits[i() + 1]?.date !== c().date;
        const hovered = signal(false);
        return (
          <View>
            {first() ? <InspectorHeading testID={`git-date-${i()}`} title={c().date} /> : null}
            <View
              class="mx-1 rounded-[6px]"
              style={{ ...colorTransition(), backgroundColor: rowFill(false, hovered()) }}
              onMouseEnter={() => hovered.set(true)}
              onMouseLeave={() => hovered.set(false)}
            >
              <Pressable
                testID={`git-commit-${i()}`}
                label={c().subject}
                tooltip={`${c().subject}\n${c().id.slice(0, 8)} · ${c().author} · ${c().date}`}
                hintAlign="end"
                onPress={() => props.select(c())}
                class="px-2 py-1.5 flex-row gap-2 items-center rounded-[6px] focus-visible:outline-2 focus-visible:outline-ring"
              >
                <View class="self-stretch w-3.5 items-center">
                  {!first() ? <View class="absolute -top-1.5 w-px h-3 bg-pane-border-active" /> : null}
                  <View class={`mt-1.5 w-2 h-2 rounded-full ${i() === 0 ? "bg-status-working" : "border border-fg-secondary"}`} />
                  {!last() ? <View class="absolute top-3.5 -bottom-1.5 w-px bg-pane-border-active" /> : null}
                </View>
                <View class="flex-1 gap-1 min-w-0">
                  <Text class="text-[13px] text-foreground line-clamp-2">{c().subject}</Text>
                  <View class="flex-row gap-2 items-center">
                    <Text class="font-mono text-[11px] text-fg-secondary">{c().id.slice(0, 8)}</Text>
                    <Text class="flex-1 text-[11px] text-fg-secondary line-clamp-1">{c().author}</Text>
                  </View>
                </View>
              </Pressable>
            </View>
          </View>
        );
      }}
    </List>
  );
}

function Patch(props: { lines: PatchLine[] }) {
  return (
    <List testID="git-patch" class="flex-1" each={props.lines} keyExtractor={(_, i) => String(i)} estimatedItemSize={20}>
      {(row) => {
        const kind = () => row().kind;
        const rowStyle = () => {
          const k = kind();
          if (k === "add") return { backgroundColor: translucent(color("success"), 0.12), borderLeftWidth: 2, borderLeftColor: color("success") };
          if (k === "remove") return { backgroundColor: translucent(color("destructive"), 0.12), borderLeftWidth: 2, borderLeftColor: color("destructive") };
          if (k === "hunk") return { backgroundColor: translucent(color("link"), 0.1), borderLeftWidth: 2, borderLeftColor: color("link") };
          return { borderLeftWidth: 2, borderLeftColor: "transparent" };
        };
        return (
          <View class="flex-row py-0.5 pl-1.5 pr-2 gap-1.5 items-start" style={rowStyle()}>
            {row().number ? <Text class="w-8 text-right text-[11px] font-mono text-fg-muted shrink-0" style={{ fontVariant: ["tabular-nums"] }}>{row().number}</Text> : null}
            <Scroll horizontal scrollbar={false} class="flex-1 min-w-0">
              <Text
                class={`font-mono text-[12px] ${kind() === "meta" ? "text-fg-secondary" : kind() === "hunk" ? "text-link" : "text-foreground"}`}
                style={{ userSelect: "text" }}
              >{row().text}</Text>
            </Scroll>
          </View>
        );
      }}
    </List>
  );
}

export function GitInspector(props: {
  source: GitSource | null;
  unavailable: string | GitUnavailable;
  openDiff?: (owner: GitSource, repo: Repository, item: Change | Commit) => void;
}) {
  const initialSource = untracked(() => props.source);
  const initialCached = readGitCache(initialSource?.cacheKey);
  const page = signal<Page>(initialCached?.page ?? "changes");
  const data = signal<GitState & { owner?: GitSource }>(
    initialSource && initialCached
      ? {
          owner: initialSource,
          repo: initialCached.repo,
          history: initialCached.history,
          readOnly: initialCached.readOnly,
          error: initialCached.error,
          notGitRepo: initialCached.notGitRepo,
        }
      : {},
  );
  // Keep scroll positions only for this panel and this exact pane target.
  let position = {
    changes: { y: initialCached?.scrollChanges ?? 0 },
    history: { y: initialCached?.scrollHistory ?? 0 },
  };
  const showColdLoading = signal(false);
  const repoPath = () => readable(data().repo?.root ?? props.source?.cwd ?? "");
  let controller: ReturnType<typeof gitModel> | undefined;
  const editingMessage = signal(false);
  const availableHeight = signal(600);
  const availableWidth = signal(348);
  // The narrow floating Inspector can be shorter than the combined list,
  // composer and send controls. Give an open editor the full body there.
  const compactComposer = computed(() => editingMessage() && availableHeight() < 490);
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let coldLoadingTimer: ReturnType<typeof setTimeout> | undefined;
  const reload = () => controller?.refresh(page() === "history");
  const schedule = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      if (!editingMessage() && !data().selection && windowFocused()) void reload();
    }, 220);
  };
  const saveCache = (target: GitSource | null | undefined, state: GitState, pageOverride?: Page) => {
    if (!target?.cacheKey) return;
    if (!state.repo && !state.notGitRepo) return;
    writeGitCache(target.cacheKey, {
      repo: state.repo,
      history: state.history,
      readOnly: state.readOnly,
      error: state.notGitRepo ? state.error : undefined,
      notGitRepo: state.notGitRepo,
      page: pageOverride ?? untracked(page),
      scrollChanges: position.changes.y,
      scrollHistory: position.history.y,
    });
  };
  const armColdLoadingTimer = (hasWarmData: boolean) => {
    clearTimeout(coldLoadingTimer);
    showColdLoading.set(false);
    if (hasWarmData) return;
    coldLoadingTimer = setTimeout(() => {
      showColdLoading.set(true);
    }, COLD_LOADING_DELAY_MS);
  };

  effect(() => {
    const target = props.source;
    untracked(() => {
      controller?.close();
      clearTimeout(refreshTimer);
      clearTimeout(coldLoadingTimer);
      const cached = target ? readGitCache(target.cacheKey) : undefined;
      position = {
        changes: { y: cached?.scrollChanges ?? 0 },
        history: { y: cached?.scrollHistory ?? 0 },
      };
      if (target && cached) {
        data.set({
          owner: target,
          repo: cached.repo,
          history: cached.history,
          readOnly: cached.readOnly,
          error: cached.error,
          notGitRepo: cached.notGitRepo,
        });
      } else {
        data.set({});
      }
      armColdLoadingTimer(Boolean(target && cached && (cached.repo || cached.notGitRepo)));
      controller = target
        ? gitModel(
            target,
            (s) => {
              if (s.repo || s.error) {
                clearTimeout(coldLoadingTimer);
                showColdLoading.set(false);
              }
              data.set({ ...s, owner: target });
              saveCache(target, s);
            },
            cached,
          )
        : undefined;
      void reload();
    });
  });
  let lastFocus = windowFocused();
  effect(() => {
    const focused = windowFocused();
    if (focused && !lastFocus) schedule();
    lastFocus = focused;
  });
  cleanup(onPaneEvent((e) => {
    if (e.pane === focusedPaneId() && (e.type === "commandFinished" || e.type === "activity")) schedule();
  }));
  cleanup(() => {
    clearTimeout(refreshTimer);
    clearTimeout(coldLoadingTimer);
    saveCache(
      untracked(() => props.source),
      untracked(data),
      untracked(inspectorOpen) ? untracked(page) : "changes",
    );
    controller?.close();
  });
  function switchPage(next: Page) {
    if (data().loading === "write") return;
    page.set(next);
    saveCache(props.source, untracked(data));
    if (next === "history") void controller?.history();
    else controller?.changes();
  }
  const emptyPatch = () => {
    const item = data().selection;
    return item && "directory" in item && item.directory
      ? "Nested repository. Open this folder in a terminal to inspect its changes."
      : "No textual changes";
  };
  const title = () => {
    const item = data().selection;
    if (!item) return "";
    return "path" in item ? (item.from ? readable(item.from) + " → " : "") + readable(item.path) : item.id.slice(0, 8) + "  " + item.subject;
  };
  const headerTitle = () => data().repo?.branch ?? (props.source?.cwd ? dirBasename(props.source.cwd) : "Git");
  const branchTooltip = () => {
    const lines: string[] = [];
    if (data().repo?.branch) lines.push(data().repo!.branch);
    if (props.source?.remote) lines.push(`Remote host: ${props.source.host}`);
    if (repoPath()) lines.push(repoPath());
    return lines.join("\n") || undefined;
  };
  const changeCount = () => data().repo?.changes.length ?? 0;
  const canQuickStage = () => !!props.source?.operate && !!data().repo?.guard && !data().loading && !data().error;

  return (
    <View class="flex-1 min-h-0" testID="git-inspector" onLayout={e => {
      const { width, height } = e.bounds.size;
      if (height > 0) availableHeight.set(height);
      if (width > 0) availableWidth.set(width);
    }}>
      {props.source && !compactComposer() ? (
        <InspectorSectionHeader
          testID="git-target"
          leading={
            <>
              <Text
                class="shrink text-[13px] font-medium text-foreground line-clamp-1"
                style={{ textOverflow: "ellipsis-middle" }}
                tooltip={tooltip(branchTooltip(), "bottom", "end")}
              >
                {headerTitle()}
              </Text>
              {props.source.remote ? (
                <InspectorRemoteBadge
                  host={props.source.host}
                  maxWidth={availableWidth() < 280 ? 64 : 92}
                />
              ) : null}
              {changeCount() > 0 && !(availableWidth() < 250 && props.source.remote) ? (
                <Text
                  testID="git-change-count"
                  class="text-[11px] text-fg-muted shrink-0"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {String(changeCount())}
                </Text>
              ) : null}
            </>
          }
          trailing={
            <>
              {data().repo && !data().selection ? (
                <InspectorPillSwitch
                  testID="git-tabs"
                  label="Git view"
                  value={page()}
                  options={tabs}
                  compact={availableWidth() < 290}
                  onChange={switchPage}
                />
              ) : null}
              <InspectorRefresh
                testID="git-refresh-slot"
                buttonTestID="git-refresh"
                label="Refresh Git"
                isRefreshing={!!data().loading}
                onPress={() => { const item = data().selection; if (item) void controller?.select(item); else void reload(); }}
              />
            </>
          }
        />
      ) : null}
      {compactComposer() ? null : !props.source ? (
        <UnavailableNote value={props.unavailable} />
      ) : !data().repo && data().notGitRepo ? (
        <Note
          icon="gitBranch"
          title="Not a Git repository"
          text="Switch to a pane inside a Git project to view changes and history."
        />
      ) : !data().repo && data().error ? (
        <Note error title="Git unavailable" text={sanitizeGitError(data().error!) || "Could not read Git status for this folder."} />
      ) : !data().repo ? (
        showColdLoading() ? <Note text="Reading repository…" /> : <View class="flex-1" />
      ) : data().selection ? (
        <View class="flex-1 min-h-0">
          <View class="flex-row items-center h-8 px-2 gap-1 border-b border-separator/45">
            <IconButton variant="tab" icon="chevronLeft" testID="git-back" label="Back to Git" onPress={() => controller?.back()} />
            <Text class="flex-1 font-medium text-[12px] text-foreground line-clamp-1" style={{ userSelect: "text", textOverflow: "ellipsis-middle" }} tooltip={tooltip(title(), "bottom", "end")}>{title()}</Text>
            {props.openDiff && data().patch?.length ? (
              <IconButton variant="tab" testID="git-expand" hintAlign="end" icon="maximize" label="Open Diff in Editor" onPress={() => {
                const { owner, repo, selection } = data();
                if (owner && repo && selection) props.openDiff?.(owner, repo, selection);
              }} />
            ) : null}
          </View>
          {data().error ? <Note error text={data().error!} /> : data().loading ? <Note text="Loading diff…" /> :
            data().patch?.length ? <Patch lines={data().patch!} /> : <Note text={emptyPatch()} />}
        </View>
      ) : (
        <View class="flex-1 min-h-0">
          {data().error ? <Note error text={data().error!} /> :
            page() === "history" ? (
              data().history?.length ? (
                <History position={position.history} commits={data().history!}
                  onScrollSave={() => saveCache(props.source, untracked(data))}
                  select={(item) => void controller?.select(item)} />
              ) : data().loading ? <Note text="Reading history…" /> : <Note text="No commits yet" />
            ) : data().repo!.changes.length ? (
              <Changes
                position={position.changes}
                files={data().repo!.changes}
                canQuickStage={canQuickStage()}
                onQuickStage={(item) => void controller?.quickToggleStage(item)}
                onScrollSave={() => saveCache(props.source, untracked(data))}
                select={(item) => void controller?.select(item)}
              />
            ) : <Note text="Working tree clean" />}
        </View>
      )}
      {props.source?.operate && page() === "changes" ? (
        <GitActions state={data()} source={props.source} editing={editingMessage.set} compact={compactComposer()}
          write={(state, action) => void controller?.write(state, action)} />
      ) : null}
    </View>
  );
}
