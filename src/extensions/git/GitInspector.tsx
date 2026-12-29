import { cleanup, computed, effect, List, signal, Text, untracked, View, type ListRef } from "nsh";
import { onPaneEvent, focusedPaneId } from "../../nex/client";
import { GitActions } from "./GitActions";
import { windowFocused } from "../../state/ui";
import {
  Icon, IconButton, InspectorContext, InspectorHeading, InspectorHostLabel, InspectorNote,
  InspectorRefresh, InspectorRow, InspectorTabs, tooltip,
} from "../../ui";
import { gitModel, type GitSource, type GitState } from "./model";
import type { Change, Commit, PatchLine, Repository } from "./repository";

const areas = { staged: "Staged", working: "Unstaged", untracked: "Untracked", conflict: "Conflicts" };
const tabs = [{ value: "changes", label: "Changes" }, { value: "history", label: "History" }] as const;
type Page = typeof tabs[number]["value"];
const readable = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, (c) => JSON.stringify(c).slice(1, -1));
const filename = (file: string) => file.slice(file.lastIndexOf("/") + 1);
const tone = (code: string) => code === "D" || code === "U" ? "text-destructive" : code === "A" || code === "?" ? "text-success" : "text-status-blocked";

function Note(props: { text: string; error?: boolean; outside?: boolean }) {
  return <InspectorNote icon={props.outside ? "folder" : "gitBranch"} testID="git-note" text={props.text} error={props.error} />;
}

type ListPosition = { y: number };

function resumeList(position: ListPosition) {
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
    onScroll: (event: { offset: { y: number } }) => { position.y = Math.max(0, event.offset.y); },
  };
}

function Changes(props: { files: Change[]; select: (item: Change) => void; position: ListPosition }) {
  const scroll = resumeList(props.position);
  const rows = computed(() => (Object.keys(areas) as Change["area"][]).flatMap((area) => {
    const files = props.files.filter((f) => f.area === area);
    return files.map((file, index) => ({ file, count: index === 0 ? files.length : 0 }));
  }));
  return (
    <List class="flex-1" testID="git-changes" each={rows()} keyExtractor={(r) => r.file.id} estimatedItemSize={34}
      ref={scroll.ref} onLayout={scroll.onLayout} onScroll={scroll.onScroll}>
      {(r, i) => {
        const f = () => r().file;
        const dir = () => f().path.slice(0, f().path.lastIndexOf("/") + 1);
        const path = () => readable(f().path) + (f().directory ? "/" : "");
        return (
          <View>
            {r().count ? <InspectorHeading title={areas[f().area]} count={r().count} /> : null}
            <InspectorRow
              testID={`git-file-${i()}`}
              label={`${areas[f().area]} ${path()}`}
              tooltip={path()}
              onPress={() => props.select(f())}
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
              <Text class={`w-4 text-center font-mono font-semibold text-[12px] ${tone(f().status)}`}>{f().status}</Text>
            </InspectorRow>
          </View>
        );
      }}
    </List>
  );
}

function History(props: { commits: Commit[]; select: (item: Commit) => void; position: ListPosition }) {
  const scroll = resumeList(props.position);
  return (
    <List class="flex-1" testID="git-history" each={props.commits} keyExtractor={(c) => c.id} estimatedItemSize={52}
      ref={scroll.ref} onLayout={scroll.onLayout} onScroll={scroll.onScroll}>
      {(c, i) => {
        // Preserve Git order even when adjacent author dates aren't monotonic.
        const first = () => props.commits[i() - 1]?.date !== c().date;
        const last = () => props.commits[i() + 1]?.date !== c().date;
        return (
          <View>
            {first() ? <InspectorHeading testID={`git-date-${i()}`} title={c().date} /> : null}
            <InspectorRow multiline
              testID={`git-commit-${i()}`}
              label={c().subject}
              tooltip={`${c().subject}\n${c().id.slice(0, 8)} · ${c().author} · ${c().date}`}
              onPress={() => props.select(c())}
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
            </InspectorRow>
          </View>
        );
      }}
    </List>
  );
}

function Patch(props: { lines: PatchLine[] }) {
  return (
    <List testID="git-patch" class="flex-1" each={props.lines} keyExtractor={(_, i) => String(i)} estimatedItemSize={19}>
      {(row) => {
        const kind = () => row().kind;
        return (
          <View class={`flex-row py-0.5 px-2 gap-1.5 ${kind() === "add" ? "bg-success-tint" : kind() === "remove" ? "bg-destructive-bg" : kind() === "hunk" ? "bg-button-tinted" : ""}`}>
            {row().number ? <Text class="w-8 text-right text-[11px] font-mono text-fg-secondary">{row().number}</Text> : null}
            <Text
              class={`flex-1 font-mono text-[12px] ${kind() === "meta" ? "text-fg-secondary" : kind() === "hunk" ? "text-link" : "text-foreground"}`}
              style={{ userSelect: "text" }}
            >{row().text}</Text>
          </View>
        );
      }}
    </List>
  );
}

export function GitInspector(props: {
  source: GitSource | null;
  unavailable: string;
  openDiff?: (owner: GitSource, repo: Repository, item: Change | Commit) => void;
}) {
  const page = signal<Page>("changes");
  const data = signal<GitState & { owner?: GitSource }>({});
  // Keep scroll positions only for this panel and this exact pane target.
  let position = { changes: { y: 0 }, history: { y: 0 } };
  const repoPath = () => readable(data().repo?.root ?? props.source?.cwd ?? "");
  let controller: ReturnType<typeof gitModel> | undefined;
  const editingMessage = signal(false);
  const availableHeight = signal(600);
  // The narrow floating Inspector can be shorter than the combined list,
  // composer and send controls. Give an open editor the full body there.
  const compactComposer = computed(() => editingMessage() && availableHeight() < 490);
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const reload = () => controller?.refresh(page() === "history");
  const schedule = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      if (!editingMessage() && !data().selection && windowFocused()) void reload();
    }, 220);
  };
  effect(() => {
    const target = props.source;
    untracked(() => {
      controller?.close();
      clearTimeout(refreshTimer);
      position = { changes: { y: 0 }, history: { y: 0 } };
      data.set({});
      controller = target ? gitModel(target, (s) => data.set({ ...s, owner: target })) : undefined;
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
    controller?.close();
  });
  function switchPage(next: Page) {
    if (data().loading === "write") return;
    page.set(next);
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
  return (
    <View class="flex-1 min-h-0" testID="git-inspector" onLayout={e => {
      const height = e.bounds.size.height;
      if (height > 0) availableHeight.set(height);
    }}>
      {props.source && !compactComposer() ? (
        <InspectorContext
          testID="git-target"
          title={<>
            <Icon name="gitBranch" size={14} tone="fg-secondary" />
            <Text class="flex-1 text-[13px] font-semibold text-foreground line-clamp-1"
              style={{ textOverflow: "ellipsis-middle" }} tooltip={tooltip(data().repo?.branch, "bottom", "end")}>
              {data().repo?.branch ?? "Repository"}
            </Text>
          </>}
          actions={<>
            <InspectorHostLabel host={props.source.host} remote={props.source.remote} />
            <InspectorRefresh testID="git-refresh-slot" buttonTestID="git-refresh" label="Refresh Git" isRefreshing={!!data().loading}
              onPress={() => { const item = data().selection; if (item) void controller?.select(item); else void reload(); }} />
          </>}
        >
          <Text class="text-[11px] text-fg-secondary line-clamp-1" style={{ userSelect: "text", textOverflow: "ellipsis-middle" }}
            tooltip={tooltip(repoPath(), "bottom", "end")}>{repoPath()}</Text>
        </InspectorContext>
      ) : null}
      {compactComposer() ? null : !props.source ? <Note text={props.unavailable} /> : !data().repo && data().error ? (
        <Note outside text={data().error!} />
      ) : data().selection ? (
        <View class="flex-1">
          <View class="flex-row items-center h-9 px-2 gap-1 border-b border-separator">
            <IconButton icon="chevronLeft" testID="git-back" label="Back to Git" onPress={() => controller?.back()} />
            <Text class="flex-1 font-medium text-[12px] text-foreground line-clamp-1" style={{ userSelect: "text", textOverflow: "ellipsis-middle" }} tooltip={tooltip(title(), "bottom", "end")}>{title()}</Text>
            {props.openDiff && data().patch?.length ? (
              <IconButton testID="git-expand" hintAlign="end" icon="maximize" label="Open Diff in Editor" onPress={() => {
                const { owner, repo, selection } = data();
                if (owner && repo && selection) props.openDiff?.(owner, repo, selection);
              }} />
            ) : null}
          </View>
          {data().error ? <Note error text={data().error!} /> : data().loading ? <Note text="Loading diff…" /> :
            data().patch?.length ? <Patch lines={data().patch!} /> : <Note text={emptyPatch()} />}
        </View>
      ) : (
        <View class="flex-1">
          <View class="px-3 border-b border-separator flex-row">
            <InspectorTabs testID="git-tabs" value={page()} options={tabs} label="Git view"
              onChange={switchPage} />
          </View>
          {data().error ? <Note error text={data().error!} /> : !data().repo ? <Note text="Reading repository…" /> :
            page() === "history" ? (
              data().loading ? <Note text="Reading history…" /> : data().history?.length ?
                <History position={position.history} commits={data().history!} select={(item) => void controller?.select(item)} /> : <Note text="No commits yet" />
            ) : data().repo!.changes.length ? (
              <Changes position={position.changes} files={data().repo!.changes} select={(item) => void controller?.select(item)} />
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
