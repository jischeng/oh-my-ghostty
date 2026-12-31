import { cleanup, Clipboard, computed, effect, List, openUrl, Scroll, signal, Text, View, type ListRef } from "nsh";
import { DiffView, TextView } from "nsh/base";
import { appearance } from "../../state/appearance";
import { t } from "../../state/i18n";
import { settings, type AgentChatStyle } from "../../state/settings";
import { showToast } from "../../state/toasts";
import { color, Icon, IconButton, Pressable, tooltip, translucent, type IconName } from "../../ui";
import { formatElapsed, rowDurationMs, type Edit, type Row, type Step, type Tool } from "./model";
import { generating, type Phase, type Session } from "./session";
import { AgentMark } from "./Welcome";

export { AgentMark };

function copy(text: string) {
  void Clipboard.writeText(text).then(() => showToast({ kind: "success", title: t("common.copied") }, 1400));
}

function formatClock(ms?: number): string {
  if (!ms || ms <= 0) return "";
  const d = new Date(ms);
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

// Share the renderer’s line semantics. Work summaries re-evaluate during
// streaming, so use immutable edit identities to avoid re-diffing each frame.
const inlineDiffLimit = 200_000;
const changeStats = new WeakMap<Edit, { added: number; deleted: number }>();

function editLineDelta(edits: readonly Edit[]) {
  let added = 0;
  let removed = 0;
  for (const edit of edits) {
    if (edit.before.length + edit.after.length > inlineDiffLimit) return null;
    let stats = changeStats.get(edit);
    if (!stats) {
      stats = DiffView.stats(edit.before, edit.after);
      changeStats.set(edit, stats);
    }
    added += stats.added;
    removed += stats.deleted;
  }
  return { added, removed };
}

function Markdown(props: { text: string; live: boolean; mono?: boolean }) {
  const baseText = () => props.mono ? "font-mono text-[13px] text-foreground" : "text-[14px] text-foreground";
  return (
    <TextView
      testID="agent-markdown"
      markdown={props.text}
      selectable
      options={{ html: false, images: false, streaming: props.live }}
      class={baseText()}
      codeBlockActions={[{ id: "copy" }]}
      classes={{
        heading1: props.mono ? "font-mono text-[15px] font-semibold" : "text-[18px] font-semibold",
        heading2: props.mono ? "font-mono text-[14px] font-semibold" : "text-[16px] font-semibold",
        heading3: props.mono ? "font-mono text-[13px] font-semibold" : "text-[15px] font-semibold",
        paragraph: baseText(),
        link: "text-link",
      }}
      links="report"
      contextMenu={[{ id: "copy" }, { id: "copyLink" }]}
      onLinkPress={({ url }) => {
        if (!/^https?:\/\//i.test(url) || settings().linkHandling === "neverOpen") return;
        if (settings().linkHandling === "alwaysOpen") openUrl(url);
        else showToast({ kind: "info", title: t("ext.agentSessions.openLink"), body: url, action: { label: t("common.open"), run: () => openUrl(url) } });
      }}
    />
  );
}

function Change(props: { edit: Edit }) {
  const large = () => props.edit.before.length + props.edit.after.length > inlineDiffLimit;
  const layout = () => settings().agentDiffLayout === "split" ? "split" : "unified";
  const diffHeight = () => {
    const lines = (s: string) => s ? s.split("\n").length - Number(s.endsWith("\n")) : 0;
    const old = lines(props.edit.before);
    const next = lines(props.edit.after);
    const rows = layout() === "split" ? Math.max(old, next) : old + next;
    return Math.min(260, Math.max(46, rows * 18 + 10));
  };
  return (
    <View class="border border-pane-border rounded-[8px] overflow-hidden">
      <View class="px-2.5 py-1.5 flex-row items-center gap-2 bg-pane">
        <Icon name="file" size={12} tone="fg-secondary" />
        <Text class="flex-1 text-[11px] font-mono text-sidebar-control line-clamp-1" style={{ userSelect: "text", textOverflow: "ellipsis-middle" }} tooltip={tooltip(props.edit.path)}>
          {props.edit.path}
        </Text>
      </View>
      {large() ? (
        <Text class="p-2 text-[12px] text-fg-secondary">{t("ext.agentSessions.diffTooLarge")}</Text>
      ) : (
        <DiffView
          testID="agent-diff"
          layout={layout()}
          inline="word"
          indicators="bars"
          lineNumbers
          softWrap
          oldValue={props.edit.before}
          newValue={props.edit.after}
          style={{ height: diffHeight() }}
          fontSize={12}
          lineHeight={18}
          classes={{
            side: "bg-pane",
            gutter: "bg-pane",
            content: "bg-pane",
            lineNumber: "text-sidebar-label",
            lineAdded: "bg-success/15",
            lineDeleted: "bg-destructive/15",
            wordAdded: "bg-success/35",
            wordDeleted: "bg-destructive/35",
          }}
        />
      )}
    </View>
  );
}

const toolIcons: Record<string, IconName> = {
  read: "file",
  edit: "pencil",
  delete: "trash",
  move: "move",
  search: "search",
  execute: "terminal",
  fetch: "globe",
};

export function ToolDetail(props: { tool: Tool }) {
  return (
    <View class="gap-2">
      <Each of={props.tool.paths} key={(_, i) => i}>
        {path => (
          <Text style={{ userSelect: "text" }} class="text-[12px] font-mono text-fg-secondary">
            {path()}
          </Text>
        )}
      </Each>
      {props.tool.input ? (
        <Text testID="agent-tool-input" style={{ userSelect: "text" }} class="text-[12px] font-mono text-foreground">
          {props.tool.input}
        </Text>
      ) : null}
      <Each of={props.tool.edits} key={(_, i) => i}>
        {edit => <Change edit={edit()} />}
      </Each>
      {props.tool.output ? (
        <Scroll style={{ maxHeight: 196 }} class="bg-pane rounded-[6px] border border-separator/50">
          <Text style={{ userSelect: "text" }} class="p-2 text-[12px] font-mono text-fg-secondary">
            {props.tool.output}
          </Text>
        </Scroll>
      ) : null}
    </View>
  );
}

type ToolRow = { id: number; startedAt?: number; endedAt?: number; kind: "tool"; tool: Tool };
type ThoughtRow = { id: number; startedAt?: number; endedAt?: number; kind: "thought"; text: string; messageId?: string };
type WorkItem = ToolRow | ThoughtRow;

export type TranscriptBlock =
  | { id: number; kind: "user"; text: string; startedAt?: number }
  | { id: number; kind: "reply"; text: string; startedAt?: number; endedAt?: number; turnDurationMs: number | null; isTurnEnd: boolean }
  | { id: number; kind: "thought"; text: string; startedAt?: number; endedAt?: number; live: boolean; nested?: boolean }
  | { id: number; kind: "notice"; text: string }
  | { id: number; kind: "plan"; steps: Step[] }
  | { id: number; kind: "tool"; row: ToolRow; live: boolean; nested?: boolean }
  | {
      id: number;
      kind: "work";
      toolCount: number;
      thoughtCount: number;
      live: boolean;
      expanded: boolean;
      durationMs: number | null;
      hasError: boolean;
      diffAdded: number;
      diffRemoved: number;
    };

export function buildTranscriptBlocks(
  rows: readonly Row[],
  phase: Phase,
  foldWork: boolean,
  foldFinished: boolean,
  overrides: Readonly<Record<number, boolean>>,
): TranscriptBlock[] {
  const isWorking = generating(phase);
  const blocks: TranscriptBlock[] = [];

  // Track turn boundaries so we can compute turn duration on the final reply of each turn.
  const turnStartByIndex = new Map<number, number | undefined>();
  let currentTurnStart: number | undefined;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind === "user") {
      currentTurnStart = r.startedAt;
    }
    turnStartByIndex.set(i, currentTurnStart);
  }

  let i = 0;
  while (i < rows.length) {
    const row = rows[i];

    // Group consecutive tool + intermediate thought runs into a single Work Fold when enabled.
    // When expanded, emit the child rows as flat virtualized list items so large tool bursts stay bounded.
    if (foldWork && (row.kind === "tool" || row.kind === "thought")) {
      let end = i;
      let toolCount = 0;
      let thoughtCount = 0;
      while (end < rows.length && (rows[end].kind === "tool" || rows[end].kind === "thought")) {
        if (rows[end].kind === "tool") toolCount++;
        else thoughtCount++;
        end++;
      }
      if (toolCount > 0) {
        const items = rows.slice(i, end) as WorkItem[];
        const atTail = end === rows.length;
        const hasActiveTool = items.some(
          it => it.kind === "tool" && (it.tool.status === "in_progress" || it.tool.status === "pending"),
        );
        const live = isWorking && (atTail || hasActiveTool);
        let minStart: number | undefined;
        let maxEnd: number | undefined;
        let hasError = false;
        let completeDiff = true;
        let diffAdded = 0;
        let diffRemoved = 0;
        for (const it of items) {
          const s = it.kind === "tool" ? it.tool.startedAt ?? it.startedAt : it.startedAt;
          const e = it.kind === "tool" ? it.tool.endedAt ?? it.endedAt : it.endedAt;
          if (s != null && (minStart == null || s < minStart)) minStart = s;
          if (e != null && (maxEnd == null || e > maxEnd)) maxEnd = e;
          if (it.kind === "tool") {
            if (it.tool.status === "failed") hasError = true;
            if (it.tool.edits.length) {
              const d = editLineDelta(it.tool.edits);
              if (!d) completeDiff = false;
              else {
                diffAdded += d.added;
                diffRemoved += d.removed;
              }
            }
          }
        }
        const id = -items[0].id;
        const defaultOpen = live || !foldFinished;
        const expanded = Object.hasOwn(overrides, id) ? overrides[id] : defaultOpen;
        const durationMs = minStart != null && maxEnd != null ? Math.max(0, maxEnd - minStart) : null;
        blocks.push({
          id,
          kind: "work",
          toolCount,
          thoughtCount,
          live,
          expanded,
          durationMs,
          hasError,
          diffAdded: completeDiff ? diffAdded : 0,
          diffRemoved: completeDiff ? diffRemoved : 0,
        });
        if (expanded) {
          for (let k = 0; k < items.length; k++) {
            const it = items[k];
            const itemLive = live && k === items.length - 1;
            if (it.kind === "tool") {
              blocks.push({ id: it.id, kind: "tool", row: it, live: itemLive, nested: true });
            } else {
              blocks.push({
                id: it.id,
                kind: "thought",
                text: it.text,
                startedAt: it.startedAt,
                endedAt: it.endedAt,
                live: itemLive,
                nested: true,
              });
            }
          }
        }
        i = end;
        continue;
      }
    }

    const isLast = i === rows.length - 1;
    if (row.kind === "user") {
      blocks.push({ id: row.id, kind: "user", text: row.text, startedAt: row.startedAt });
    } else if (row.kind === "reply") {
      // Check whether another reply follows before the next user message.
      let hasLaterReply = false;
      for (let j = i + 1; j < rows.length; j++) {
        if (rows[j].kind === "user") break;
        if (rows[j].kind === "reply") { hasLaterReply = true; break; }
      }
      const isTurnEnd = !hasLaterReply && (!isWorking || !isLast);
      const tStart = turnStartByIndex.get(i);
      const turnDurationMs =
        isTurnEnd && tStart != null && row.endedAt != null
          ? Math.max(0, row.endedAt - tStart)
          : rowDurationMs(row);
      blocks.push({
        id: row.id,
        kind: "reply",
        text: row.text,
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        turnDurationMs,
        isTurnEnd,
      });
    } else if (row.kind === "thought") {
      blocks.push({
        id: row.id,
        kind: "thought",
        text: row.text,
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        live: isWorking && isLast,
      });
    } else if (row.kind === "tool") {
      const live = isWorking && (isLast || row.tool.status === "in_progress" || row.tool.status === "pending");
      blocks.push({ id: row.id, kind: "tool", row, live });
    } else if (row.kind === "plan") {
      blocks.push({ id: row.id, kind: "plan", steps: row.steps });
    } else {
      blocks.push({ id: row.id, kind: "notice", text: row.text });
    }
    i++;
  }
  return blocks;
}

function statusTone(status: string) {
  return status === "completed" ? "status-done"
    : status === "failed" ? "status-error"
    : status === "cancelled" ? "fg-muted"
    : "status-working";
}

function statusWord(status: string) {
  return status === "completed" ? t("activity.done")
    : status === "in_progress" ? t("ext.agentSessions.running")
    : status === "pending" ? t("ext.agentSessions.pending")
    : status === "failed" ? t("ext.agentSessions.failed")
    : status === "cancelled" ? t("ext.agentSessions.stopped")
    : status;
}

function FramelessToolRow(props: {
  tool: Tool;
  expanded: boolean;
  toggle: () => void;
  style: AgentChatStyle;
  nested?: boolean;
}) {
  const tool = () => props.tool;
  const hasDetail = () => !!(tool().input || tool().output || tool().paths.length || tool().edits.length);
  const tone = () => statusTone(tool().status);
  const isConsole = () => props.style === "console";
  const dur = () =>
    tool().startedAt != null && tool().endedAt != null ? formatElapsed(tool().endedAt! - tool().startedAt!) : "";

  const rowContent = () => (
    <View class="flex-1 flex-row items-center gap-2 min-w-0">
      {props.style === "reader" ? (
        <Icon
          name={Object.hasOwn(toolIcons, tool().kind) ? toolIcons[tool().kind] : "hammer"}
          size={13}
          tone={tool().status === "failed" ? "status-error" : tool().status === "in_progress" ? "status-working" : "fg-muted"}
        />
      ) : null}
      <Text class={`flex-1 min-w-0 ${isConsole() ? "font-mono text-[12px]" : "text-[12.5px]"} text-foreground line-clamp-1`} style={{ textOverflow: "ellipsis-middle" }}>
        {tool().title}
      </Text>
      {tool().edits.length ? (
        <Text class={`${isConsole() ? "font-mono" : ""} text-[11px] text-link shrink-0`}>{t("ext.agentSessions.diff")}</Text>
      ) : null}
      {dur() ? (
        <Text class={`${isConsole() ? "font-mono" : ""} text-[11px] text-sidebar-label shrink-0`} style={{ fontVariant: ["tabular-nums"] }}>
          {dur()}
        </Text>
      ) : null}
      {!isConsole() ? (
        <Icon
          name={tool().status === "completed" ? "check" : tool().status === "failed" ? "warning" : "dot"}
          size={11}
          tone={tone()}
        />
      ) : null}
      <Text testID="agent-tool-status" class={`${isConsole() ? "font-mono" : ""} text-[11px] shrink-0 ${
        tool().status === "failed" ? "text-status-error" : "text-sidebar-label"
      }`}>
        {statusWord(tool().status)}
      </Text>
      {hasDetail() ? (
        <Icon name={props.expanded ? "chevronDown" : "chevronRight"} size={11} tone="fg-muted" />
      ) : null}
    </View>
  );

  return (
    <View class="min-w-0">
      {hasDetail() ? (
        <Pressable
          testID="agent-tool"
          label={tool().title}
          onPress={props.toggle}
          class="min-h-7 py-1 pl-1.5 -ml-1.5 flex-row items-center rounded-[6px] hover:bg-tab-hover"
        >
          {rowContent()}
        </Pressable>
      ) : (
        <View class="min-h-7 py-1 flex-row items-center">{rowContent()}</View>
      )}
      <If when={props.expanded && hasDetail()}>
        <View
          testID="agent-tool-details"
          class={`${props.nested ? "ml-4" : "ml-5"} mt-1 mb-1.5 pl-3 border-l border-separator gap-2`}
        >
          {tool().title.length > 56 ? (
            <Text class="text-[12px] font-medium text-foreground" style={{ userSelect: "text" }}>
              {tool().title}
            </Text>
          ) : null}
          <ToolDetail tool={tool()} />
        </View>
      </If>
    </View>
  );
}

function ThoughtBlock(props: {
  text: string;
  startedAt?: number;
  endedAt?: number;
  live: boolean;
  expanded: boolean;
  toggle: () => void;
  style: AgentChatStyle;
  nested?: boolean;
}) {
  const isConsole = () => props.style === "console";
  const maxLines = () => Math.max(1, Math.min(5, Math.round(settings().agentThoughtLines || 1)));
  const clampClass = () => `line-clamp-${maxLines()}`;
  const isOpen = () => props.expanded;
  const dur = () => {
    if (props.startedAt == null || props.endedAt == null) return "";
    return formatElapsed(Math.max(0, props.endedAt - props.startedAt));
  };
  const label = () => {
    if (props.live) return t("ext.agentSessions.thinking");
    return dur() ? t("ext.agentSessions.thoughtDuration", { time: dur() }) : t("ext.agentSessions.thought");
  };

  return (
    <View class="min-w-0 gap-1">
      <Pressable
        testID="agent-thought"
        label={label()}
        onPress={props.toggle}
        class="flex-row min-h-6 items-center gap-1.5 px-1 -mx-1 self-start rounded-[6px] hover:bg-tab-hover"
      >
        <Text
          class={`${isConsole() ? "font-mono text-[12px]" : "text-[12.5px]"} text-sidebar-label`}
          style={isConsole() ? undefined : { fontStyle: "italic" }}
        >
          {label()}
        </Text>
        <Icon name={isOpen() ? "chevronDown" : "chevronRight"} size={11} tone="fg-muted" />
      </Pressable>
      {isOpen() ? (
        <View
          testID="agent-thought-body"
          class={isConsole() ? "pl-3 border-l border-separator" : "pl-4"}
        >
          <Text
            style={{ userSelect: "text", ...(isConsole() ? {} : { fontStyle: "italic" }), lineHeight: 19 }}
            class={`${isConsole() ? "font-mono text-[12px]" : "text-[12.5px]"} text-fg-secondary`}
          >
            {props.text}
          </Text>
        </View>
      ) : props.live ? (
        <View testID="agent-thought-preview" class={isConsole() ? "pl-3 border-l border-separator" : "pl-4"}>
          <Text
            style={{ ...(isConsole() ? {} : { fontStyle: "italic" }), lineHeight: 18 }}
            class={`${isConsole() ? "font-mono text-[12px]" : "text-[12.5px]"} text-sidebar-label ${clampClass()}`}
          >
            {props.text}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function WorkFoldHeader(props: {
  block: Extract<TranscriptBlock, { kind: "work" }>;
  toggle: () => void;
  style: AgentChatStyle;
  waiting: boolean;
}) {
  const b = () => props.block;
  const isConsole = () => props.style === "console";
  const toolNoun = () => b().toolCount === 1
    ? t("ext.agentSessions.singleTool")
    : t("ext.agentSessions.toolCount", { total: b().toolCount });
  const heading = () => {
    const label = props.waiting ? t("ext.agentSessions.waiting")
      : b().live ? t("ext.agentSessions.working")
      : b().durationMs != null ? t("ext.agentSessions.workedDuration", { time: formatElapsed(b().durationMs!) })
      : t("ext.agentSessions.worked");
    return label + " · " + toolNoun();
  };

  return (
    <Pressable
      testID="agent-work-fold"
      label={heading()}
      onPress={props.toggle}
      class="flex-row items-center gap-1.5 min-h-6 max-w-full px-1.5 -mx-1.5 self-start rounded-[6px] hover:bg-tab-hover"
    >
      {!isConsole() ? (
        <Icon
          name={props.waiting ? "hand" : b().hasError ? "warning" : b().live ? "spinner" : "layers"}
          size={12}
          tone={props.waiting ? "status-blocked" : b().hasError ? "status-error" : b().live ? "status-working" : "sidebar-label"}
        />
      ) : null}
      <Text
        class={`${isConsole() ? "font-mono text-[12px]" : "text-[12.5px] font-medium"} shrink min-w-0 line-clamp-1 ${
          props.waiting ? "text-status-blocked" : "text-sidebar-control"
        }`}
        style={{ fontVariant: ["tabular-nums"] }}
      >
        {heading()}
      </Text>
      {b().diffAdded > 0 || b().diffRemoved > 0 ? (
        <View class="flex-row items-center gap-1 pl-0.5 shrink-0">
          {b().diffAdded > 0 ? (
            <Text class="text-[11px] font-mono text-status-done" style={{ fontVariant: ["tabular-nums"] }}>
              {"+" + b().diffAdded}
            </Text>
          ) : null}
          {b().diffRemoved > 0 ? (
            <Text class="text-[11px] font-mono text-status-error" style={{ fontVariant: ["tabular-nums"] }}>
              {"-" + b().diffRemoved}
            </Text>
          ) : null}
        </View>
      ) : null}
      <Icon name={b().expanded ? "chevronDown" : "chevronRight"} size={11} tone="fg-muted" />
    </Pressable>
  );
}

/** Spine timeline rail gutter node. */
function SpineGutter(props: { block: TranscriptBlock; provider: string }) {
  const b = () => props.block;
  const node = () => {
    const kind = b().kind;
    if (kind === "user") {
      return (
        <View class="w-6 h-6 rounded-full bg-button-tinted border border-primary/30 items-center justify-center">
          <Text class="text-[10px] font-semibold text-link">U</Text>
        </View>
      );
    }
    if (kind === "reply") {
      return (
        <View class="w-6 h-6 rounded-full bg-card border border-pane-border items-center justify-center">
          <AgentMark provider={props.provider} size={13} />
        </View>
      );
    }
    if (kind === "tool") {
      const tool = (b() as Extract<TranscriptBlock, { kind: "tool" }>).row.tool;
      const tone = statusTone(tool.status);
      return (
        <View class="w-5 h-5 rounded-full bg-pane border border-pane-border items-center justify-center">
          <Icon name={Object.hasOwn(toolIcons, tool.kind) ? toolIcons[tool.kind] : "hammer"} size={10} tone={tone} />
        </View>
      );
    }
    if (kind === "work") {
      const w = b() as Extract<TranscriptBlock, { kind: "work" }>;
      const dotColor = w.hasError ? color("status-error") : w.live ? color("status-working") : color("fg-muted");
      return (
        <View class="w-3.5 h-3.5 rounded-full bg-pane border border-pane-border items-center justify-center">
          <View class="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: dotColor }} />
        </View>
      );
    }
    return (
      <View class="w-3 h-3 rounded-full bg-pane border border-pane-border items-center justify-center">
        <View class="w-1 h-1 rounded-full bg-fg-muted" />
      </View>
    );
  };

  return (
    <View testID="agent-spine-gutter" class="w-8 shrink-0 items-center relative">
      <View class="absolute top-0 bottom-0 w-px bg-separator" style={{ left: 15.5 }} />
      <View class="pt-2 z-10">{node()}</View>
    </View>
  );
}

/** Console 3-character gutter glyph (`❯`, `●`, `✻`). */
function ConsoleGutter(props: { block: TranscriptBlock }) {
  const b = () => props.block;
  const glyph = () => {
    const kind = b().kind;
    if (kind === "user") return { char: "❯", cls: "text-link font-semibold" };
    if (kind === "tool") {
      const tool = (b() as Extract<TranscriptBlock, { kind: "tool" }>).row.tool;
      return { char: "●", cls: `text-${statusTone(tool.status)}` };
    }
    if (kind === "thought" || kind === "work") return { char: "✻", cls: "text-sidebar-label" };
    if (kind === "plan") return { char: "▪", cls: "text-primary" };
    if (kind === "notice") return { char: "·", cls: "text-sidebar-label" };
    return { char: "", cls: "" };
  };
  return (
    <View testID="agent-console-gutter" class="w-6 shrink-0 items-center pt-1">
      {glyph().char ? <Text class={`font-mono text-[12px] ${glyph().cls}`}>{glyph().char}</Text> : null}
    </View>
  );
}

function Entry(props: {
  block: TranscriptBlock;
  chat: Session;
  live: boolean;
  style: AgentChatStyle;
  isExpanded: (id: number, defaultOpen: boolean) => boolean;
  toggle: (id: number, defaultOpen: boolean) => void;
}) {
  const b = () => props.block;
  const style = () => props.style;
  const isReader = () => style() === "reader";
  const isSpine = () => style() === "spine";
  const isConsole = () => style() === "console";
  const hovered = signal(false);

  const userBubbleBg = () => translucent(color("foreground"), appearance() === "dark" ? 0.08 : 0.055);

  const body = () => {
    const blk = b();
    if (blk.kind === "user") {
      const time = formatClock(blk.startedAt);
      if (isReader()) {
        return (
          <View
            class="items-end mt-1 mb-0.5 gap-0.5"
            onMouseEnter={() => hovered.set(true)}
            onMouseLeave={() => hovered.set(false)}
          >
            <View
              class="px-3.5 py-2 min-w-0"
              style={{
                maxWidth: 560,
                backgroundColor: userBubbleBg(),
                borderTopLeftRadius: 14,
                borderTopRightRadius: 14,
                borderBottomLeftRadius: 14,
                borderBottomRightRadius: 6,
              }}
            >
              <Text testID="agent-user" class="text-[14px] text-foreground" style={{ userSelect: "text", lineHeight: 21 }}>
                {blk.text}
              </Text>
            </View>
            <View class="flex-row items-center gap-1.5 pr-1" style={{ opacity: hovered() ? 1 : 0.94 }}>
              <IconButton
                icon="copy"
                variant="plain"
                size={11}
                testID="agent-copy-user"
                label={t("ext.agentSessions.copyMessage")}
                onPress={() => copy(blk.text)}
              />
              {time ? (
                <Text class="text-[11px] text-sidebar-label" style={{ fontVariant: ["tabular-nums"] }}>
                  {time}
                </Text>
              ) : null}
            </View>
          </View>
        );
      }
      if (isSpine()) {
        return (
          <View
            class="gap-1 pb-2"
            onMouseEnter={() => hovered.set(true)}
            onMouseLeave={() => hovered.set(false)}
          >
            <View class="flex-row items-center gap-2">
              <Text class="text-[12px] font-semibold text-foreground">{t("ext.agentSessions.you")}</Text>
              {time ? <Text class="text-[11px] text-sidebar-label" style={{ fontVariant: ["tabular-nums"] }}>{time}</Text> : null}
              <View class="flex-1" />
              <View style={{ opacity: hovered() ? 1 : 0.94 }}>
                <IconButton icon="copy" variant="plain" size={11} testID="agent-copy-user" label={t("ext.agentSessions.copyMessage")} onPress={() => copy(blk.text)} />
              </View>
            </View>
            <Text testID="agent-user" class="text-[14px] text-foreground" style={{ userSelect: "text", lineHeight: 21 }}>
              {blk.text}
            </Text>
          </View>
        );
      }
      // Console style: subtle hairline strip
      return (
        <View
          class="py-1.5 px-2.5 border-y border-separator/70 my-1 gap-1"
          style={{ backgroundColor: translucent(color("primary"), appearance() === "dark" ? 0.08 : 0.05) }}
          onMouseEnter={() => hovered.set(true)}
          onMouseLeave={() => hovered.set(false)}
        >
          <View class="flex-row items-start gap-2">
            <Text testID="agent-user" class="flex-1 font-mono text-[13px] text-foreground" style={{ userSelect: "text", lineHeight: 20 }}>
              {blk.text}
            </Text>
            <View class="flex-row items-center gap-1 shrink-0" style={{ opacity: hovered() ? 1 : 0.94 }}>
              {time ? <Text class="font-mono text-[10px] text-sidebar-label">{time}</Text> : null}
              <IconButton icon="copy" variant="plain" size={11} testID="agent-copy-user" label={t("ext.agentSessions.copyMessage")} onPress={() => copy(blk.text)} />
            </View>
          </View>
        </View>
      );
    }

    if (blk.kind === "reply") {
      const durText = blk.turnDurationMs != null && blk.turnDurationMs >= 500 ? formatElapsed(blk.turnDurationMs) : "";
      return (
        <View
          class="gap-1.5 my-1.5 min-w-0"
          onMouseEnter={() => hovered.set(true)}
          onMouseLeave={() => hovered.set(false)}
        >
          <Markdown text={blk.text} live={props.live} mono={isConsole()} />
          <View
            testID="agent-turn-footer"
            class="flex-row items-center gap-2 pt-0.5"
            style={{ opacity: hovered() || blk.isTurnEnd ? 1 : 0.9 }}
          >
            <IconButton
              icon="copy"
              variant="plain"
              size={12}
              testID="agent-copy"
              label={t("ext.agentSessions.copyResponse")}
              onPress={() => copy(blk.text)}
            />
            {durText ? (
              <Text
                class={`${isConsole() ? "font-mono" : ""} text-[11px] text-sidebar-label`}
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {durText}
              </Text>
            ) : null}
          </View>
        </View>
      );
    }

    if (blk.kind === "work") {
      const defaultOpen = blk.live || !settings().agentFoldFinished;
      return (
        <WorkFoldHeader
          block={blk}
          waiting={blk.live && props.chat.state().permissions.length > 0}
          toggle={() => props.toggle(blk.id, defaultOpen)}
          style={style()}
        />
      );
    }

    if (blk.kind === "tool") {
      const defaultOpen = settings().agentExpandTools;
      const rowEl = (
        <FramelessToolRow
          tool={blk.row.tool}
          expanded={props.isExpanded(blk.id, defaultOpen)}
          toggle={() => props.toggle(blk.id, defaultOpen)}
          style={style()}
          nested={blk.nested}
        />
      );
      return blk.nested && !isSpine() && !isConsole() ? (
        <View class="pl-3.5 border-l border-separator/70">{rowEl}</View>
      ) : rowEl;
    }

    if (blk.kind === "thought") {
      const defaultOpen = !settings().agentFoldThinking;
      const thoughtEl = (
        <ThoughtBlock
          text={blk.text}
          startedAt={blk.startedAt}
          endedAt={blk.endedAt}
          live={blk.live}
          expanded={props.isExpanded(blk.id, defaultOpen)}
          toggle={() => props.toggle(blk.id, defaultOpen)}
          style={style()}
          nested={blk.nested}
        />
      );
      return blk.nested && !isSpine() && !isConsole() ? (
        <View class="pl-3.5 border-l border-separator/70">{thoughtEl}</View>
      ) : thoughtEl;
    }

    if (blk.kind === "plan") {
      const done = blk.steps.filter(s => s.status === "completed").length;
      return (
        <View testID="agent-plan" class="gap-1.5 pl-3 py-1.5 border-l-2 border-primary/70 my-1">
          <Text class={`${isConsole() ? "font-mono" : ""} text-[12px] font-semibold text-foreground`}>
            {t("ext.agentSessions.plan") + " · " + done + "/" + blk.steps.length}
          </Text>
          <Each of={blk.steps} key={(_, i) => i}>
            {step => (
              <View class="flex-row items-center gap-2">
                <Icon
                  name={step().status === "completed" ? "doneCircle" : "dot"}
                  size={12}
                  tone={step().status === "completed" ? "status-done" : step().status === "in_progress" ? "status-working" : "fg-muted"}
                />
                <Text class={`flex-1 ${isConsole() ? "font-mono text-[12px]" : "text-[13px]"} text-fg-secondary`}>
                  {step().content}
                </Text>
              </View>
            )}
          </Each>
        </View>
      );
    }

    // Notice row
    return (
      <Text class={`${isConsole() ? "font-mono text-[12px]" : "text-[12px]"} text-sidebar-label py-0.5`}>
        {blk.text}
      </Text>
    );
  };

  return (
    <View class="min-w-0">
      {isSpine() ? (
        <View class="flex-row items-stretch gap-2 min-w-0">
          <SpineGutter block={b()} provider={props.chat.provider()} />
          <View class="flex-1 min-w-0 py-1.5">{body()}</View>
        </View>
      ) : isConsole() ? (
        <View class="flex-row items-start gap-1 py-0.5 min-w-0">
          <ConsoleGutter block={b()} />
          <View class="flex-1 min-w-0">{body()}</View>
        </View>
      ) : (
        <View class="py-1 min-w-0">{body()}</View>
      )}
    </View>
  );
}

export function Transcript(props: { chat: Session; compact: boolean }) {
  const overrides = signal<Record<number, boolean>>({});
  const style = () => settings().agentChatStyle;
  const blocks = computed(() =>
    buildTranscriptBlocks(
      props.chat.state().rows,
      props.chat.state().phase,
      settings().agentFoldWork,
      settings().agentFoldFinished,
      overrides(),
    ),
  );

  const isExpanded = (id: number, defaultOpen: boolean) => {
    const map = overrides();
    return Object.hasOwn(map, id) ? map[id] : defaultOpen;
  };
  const toggle = (id: number, defaultOpen: boolean) => {
    overrides.update(o => ({ ...o, [id]: !(Object.hasOwn(o, id) ? o[id] : defaultOpen) }));
  };

  const away = signal(false);
  let list: ListRef | undefined;
  let dragging = false;

  // The native anchor handles small streaming changes. Re-measure the end
  // after a big change (history replay or the approval replacing the input).
  effect(() => {
    const s = props.chat.state();
    if (s.permissions.length || away()) return;
    const timer = setTimeout(() => {
      if (!dragging && !away()) list?.scrollToEnd({ animated: false });
    }, 70);
    cleanup(() => clearTimeout(timer));
  });

  return (
    <View testID={`agent-style-${style()}`} class="flex-1 min-h-0 self-center w-full">
      <List
        testID="agent-transcript"
        ref={r => { list = r; }}
        class="flex-1"
        contentClass={props.compact ? "py-1 pr-2" : "py-2 pr-2"}
        each={blocks()}
        keyExtractor={blk => String(blk.id)}
        estimatedItemSize={76}
        maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 42 }}
        onScrollDragStart={() => { dragging = true; }}
        onScrollEnd={() => { dragging = false; }}
        onScroll={e => { if (dragging) away.set(e.contentSize.height - e.offset.y - e.size.height > 44); }}
      >
        {(blk, index) => (
          <Entry
            block={blk()}
            chat={props.chat}
            style={style()}
            isExpanded={isExpanded}
            toggle={toggle}
            live={generating(props.chat.state().phase) && index() === blocks().length - 1}
          />
        )}
      </List>
      {away() ? (
        <View class="absolute self-center bottom-2 rounded-full bg-panel border border-panel-border">
          <IconButton
            variant="plain"
            icon="arrowDown"
            label={t("ext.agentSessions.jumpLatest")}
            testID="agent-latest"
            onPress={() => { away.set(false); list?.scrollToEnd({ animated: false }); }}
          />
        </View>
      ) : null}
    </View>
  );
}
