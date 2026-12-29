import { cleanup, computed, effect, List, signal, Text, untracked, View, type JSX } from "nsh";
import { onPaneEvent, focusedPaneId } from "../../nex/client";
import { GitActions } from "./GitActions";
import { windowFocused } from "../../state/ui";
import { Icon, IconButton, middleTruncate, Pressable, Segmented } from "../../ui";
import { gitModel, type GitSource, type GitState } from "./model";
import type { Change, Commit, PatchLine } from "./repository";

const areas = { staged: "Staged", working: "Unstaged", untracked: "Untracked", conflict: "Conflicts" };
const tabs = [{ value: "changes", label: "Changes" }, { value: "history", label: "History" }] as const;
type Page = typeof tabs[number]["value"];
const readable = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, (c) => JSON.stringify(c).slice(1, -1));
const filename = (file: string) => file.slice(file.lastIndexOf("/") + 1);
const tone = (code: string) => code === "D" || code === "U" ? "text-destructive" : code === "A" || code === "?" ? "text-success" : "text-status-blocked";

function Note(props: { text: string; error?: boolean }) {
  return (
    <View class="flex-1 items-center justify-center gap-2 px-4 py-3" testID="git-note">
      <Icon name={props.error ? "warning" : "gitBranch"} tone="fg-secondary" size={19} />
      <Text class="text-[12px] text-center text-fg-secondary line-clamp-5">{props.text}</Text>
    </View>
  );
}

function Changes(props: { files: Change[]; select: (item: Change) => void }) {
  const rows = computed(() => (Object.keys(areas) as Change["area"][]).flatMap((area) => {
    const files = props.files.filter((f) => f.area === area);
    return files.map((file, index) => ({ file, heading: index === 0 ? areas[area] + " · " + files.length : "" }));
  }));
  return (
    <List class="flex-1" testID="git-changes" each={rows()} keyExtractor={(r) => r.file.id} estimatedItemSize={34}>
      {(r, i) => {
        const f = () => r().file;
        const dir = () => f().path.slice(0, f().path.lastIndexOf("/") + 1);
        return (
          <View class="px-2">
            {r().heading ? <Text class="px-2 pt-3 pb-1 text-[11px] font-semibold text-fg-secondary">{r().heading}</Text> : null}
            <Pressable
              testID={`git-file-${i()}`}
              label={`${areas[f().area]} ${readable(f().path)}`}
              class="flex-row items-center h-8 px-2 gap-2 rounded-(--radius-row) hover:bg-tab-hover active:bg-toolbar-pressed"
              onPress={() => props.select(f())}
            >
              <Icon name={f().directory ? "folder" : "file"} tone="fg-secondary" size={14} />
              <View class="flex-1 flex-row items-center gap-1.5 overflow-hidden">
                <Text class="text-[13px] text-foreground line-clamp-1" style={{ flexShrink: 1 }}>{readable(filename(f().path))}{f().directory ? "/" : ""}</Text>
                {dir() ? <Text class="text-[11px] text-fg-secondary line-clamp-1" style={{ flexShrink: 2 }}>{middleTruncate(readable(dir()), 30)}</Text> : null}
              </View>
              <Text class={`font-mono font-semibold text-[12px] ${tone(f().status)}`}>{f().status}</Text>
            </Pressable>
          </View>
        );
      }}
    </List>
  );
}

function History(props: { commits: Commit[]; select: (item: Commit) => void }) {
  return (
    <List class="flex-1" testID="git-history" each={props.commits} keyExtractor={(c) => c.id} estimatedItemSize={50}>
      {(c, i) => (
        <View class="px-2">
          <Pressable
            testID={`git-commit-${i()}`}
            label={c().subject}
            onPress={() => props.select(c())}
            class="h-[50px] px-2 flex-row items-center gap-2 rounded-(--radius-row) hover:bg-tab-hover active:bg-toolbar-pressed"
          >
            <Icon name="gitCommit" tone="status-working" size={16} />
            <View class="flex-1 gap-1">
              <Text class="text-[13px] text-foreground line-clamp-1">{c().subject}</Text>
              <View class="flex-row gap-2 items-center">
                <Text class="font-mono text-[11px] text-link">{c().id.slice(0, 8)}</Text>
                <Text class="flex-1 text-[11px] text-fg-secondary line-clamp-1">{c().author}</Text>
                <Text class="text-[11px] text-fg-secondary">{c().date}</Text>
              </View>
            </View>
          </Pressable>
        </View>
      )}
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
  openEditor?: (title: string, render: () => JSX.Element) => void;
}) {
  const page = signal<Page>("changes");
  const data = signal<GitState>({});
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
      data.set({});
      controller = target ? gitModel(target, (s) => data.set(s)) : undefined;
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
        <View class="px-3 pb-2 gap-1" testID="git-target">
          <View class="flex-row items-center gap-1.5">
            <Icon name="gitBranch" size={14} tone="fg-secondary" />
            <Text class="flex-1 text-[13px] font-medium text-foreground line-clamp-1">{data().repo?.branch ?? "Repository"}</Text>
            <Icon name={props.source.remote ? "cloud" : "laptop"} size={12} tone="fg-secondary" />
            <Text class="text-[11px] text-fg-secondary line-clamp-1" style={{ maxWidth: "45%" }}>{props.source.host}</Text>
            <IconButton testID="git-refresh" icon="refresh" label="Refresh Git" disabled={!!data().loading}
              onPress={() => { const item = data().selection; if (item) void controller?.select(item); else void reload(); }} />
          </View>
          <Text class="text-[11px] text-fg-secondary line-clamp-1" style={{ userSelect: "text" }}>{middleTruncate(readable(data().repo?.root ?? props.source.cwd), 54)}</Text>
        </View>
      ) : null}
      {compactComposer() ? null : !props.source ? <Note text={props.unavailable} /> : !data().repo && data().error ? (
        <Text testID="git-note" class="px-3 text-[12px] text-fg-secondary line-clamp-5">{data().error!}</Text>
      ) : data().selection ? (
        <View class="flex-1">
          <View class="flex-row items-center h-9 px-2 gap-1 border-b border-separator">
            <IconButton icon="chevronLeft" testID="git-back" label="Back to Git" onPress={() => controller?.back()} />
            <Text class="flex-1 font-medium text-[12px] text-foreground line-clamp-1" style={{ userSelect: "text" }}>{title()}</Text>
            {props.openEditor && data().patch?.length ? (
              <IconButton testID="git-expand" icon="maximize" label="Open Diff in Editor" onPress={() => {
                const lines = data().patch;
                if (lines) props.openEditor?.(title(), () => <Patch lines={lines} />);
              }} />
            ) : null}
          </View>
          {data().error ? <Note error text={data().error!} /> : data().loading ? <Note text="Loading diff…" /> :
            data().patch?.length ? <Patch lines={data().patch!} /> : <Note text={emptyPatch()} />}
        </View>
      ) : (
        <View class="flex-1">
          <View class="px-2.5 pt-1 pb-2">
            <Segmented fullWidth testID="git-tabs" value={page()} options={[...tabs]} label="Git view" onChange={switchPage} />
          </View>
          {data().error ? <Note error text={data().error!} /> : !data().repo ? <Note text="Reading repository…" /> :
            page() === "history" ? (
              data().loading ? <Note text="Reading history…" /> : data().history?.length ?
                <History commits={data().history!} select={(item) => void controller?.select(item)} /> : <Note text="No commits yet" />
            ) : data().repo!.changes.length ? (
              <Changes files={data().repo!.changes} select={(item) => void controller?.select(item)} />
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
