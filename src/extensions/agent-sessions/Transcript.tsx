import { cleanup, Clipboard, computed, effect, List, openUrl, Scroll, signal, Text, View, type ListRef } from "nsh";
import { DiffView, TextView } from "nsh/base";
import { settings } from "../../state/settings";
import { showToast } from "../../state/toasts";
import { Icon, IconButton, Pressable, ProgramGlyph, type IconName } from "../../ui";
import { caption, displayRows, type DisplayRow, type Edit, type Tool } from "./model";
import { agentFor, type Session } from "./session";

function copy(text: string) {
  void Clipboard.writeText(text).then(() => showToast({ kind: "success", title: "Copied" }, 1400));
}

export function AgentMark(props: { provider: string; size: number }) {
  return props.provider === "codex" || props.provider === "claude" || props.provider === "opencode"
    ? <ProgramGlyph kind={props.provider} size={props.size} />
    : <Icon name={props.provider === "custom" ? "plug" : "terminal"} size={props.size} tone="foreground" />;
}

function Markdown(props: { text: string; live: boolean }) {
  return (
    <TextView testID="agent-markdown" markdown={props.text} selectable
      options={{ html: false, images: false, streaming: props.live }}
      class="text-[14px] text-foreground" codeBlockActions={[{ id: "copy" }]}
      classes={{ heading1: "text-[18px] font-semibold", heading2: "text-[16px] font-semibold",
        heading3: "text-[15px] font-semibold", paragraph: "text-[14px] text-foreground", link: "text-link" }}
      links="report" contextMenu={[{ id: "copy" }, { id: "copyLink" }]}
      onLinkPress={({ url }) => {
        if (!/^https?:\/\//i.test(url) || settings().linkHandling === "neverOpen") return;
        if (settings().linkHandling === "alwaysOpen") openUrl(url);
        else showToast({ kind: "info", title: "Open link?", body: url, action: { label: "Open", run: () => openUrl(url) } });
      }} />
  );
}

function Change(props: { edit: Edit }) {
  const large = () => props.edit.before.length + props.edit.after.length > 200000;
  return (
    <View class="border border-pane-border rounded-[7px] overflow-hidden">
      <View class="px-2 py-1.5 flex-row items-center gap-2 bg-pane">
        <Icon name="file" size={12} tone="fg-secondary" />
        <Text class="flex-1 text-[11px] font-mono text-fg-secondary" style={{ userSelect: "text" }}>{props.edit.path}</Text>
      </View>
      {large() ? (
        <Text class="p-2 text-[12px] text-fg-secondary">Change too large for an inline diff.</Text>
      ) : (
        <DiffView testID="agent-diff" layout="unified" inline="word" indicators="bars" lineNumbers softWrap
          oldValue={props.edit.before} newValue={props.edit.after}
          style={{ height: Math.min(240, Math.max(68, (props.edit.before.split("\n").length + props.edit.after.split("\n").length) * 19 + 10)) }}
          fontSize={12} lineHeight={18}
          classes={{ side: "bg-pane", gutter: "bg-pane", content: "bg-pane", lineNumber: "text-fg-muted",
            lineAdded: "bg-success/15", lineDeleted: "bg-destructive/15", wordAdded: "bg-success/35", wordDeleted: "bg-destructive/35" }} />
      )}
    </View>
  );
}

const toolIcons: Record<string, IconName> = {
  read: "file", edit: "pencil", delete: "trash", move: "move", search: "search", execute: "terminal", fetch: "globe",
};

export function ToolDetail(props: { tool: Tool }) {
  return (
    <View class="gap-2">
      <Each of={props.tool.paths} key={(_, i) => i}>
        {path => <Text style={{ userSelect: "text" }} class="text-[12px] font-mono text-fg-secondary">{path()}</Text>}
      </Each>
      {props.tool.input ? (
        <Text testID="agent-tool-input" style={{ userSelect: "text" }} class="text-[12px] font-mono text-foreground">{props.tool.input}</Text>
      ) : null}
      <Each of={props.tool.edits} key={(_, i) => i}>
        {edit => <Change edit={edit()} />}
      </Each>
      {props.tool.output ? (
        <Scroll style={{ maxHeight: 196 }} class="bg-pane rounded-[6px]">
          <Text style={{ userSelect: "text" }} class="p-2 text-[12px] font-mono text-fg-secondary">{props.tool.output}</Text>
        </Scroll>
      ) : null}
    </View>
  );
}

function Call(props: { tool: Tool; expanded: boolean; toggle: () => void }) {
  const t = () => props.tool;
  const hasDetail = () => !!(t().input || t().output || t().paths.length || t().edits.length);
  const tone = () => t().status === "completed" ? "status-done" : t().status === "failed" ? "status-error" :
    t().status === "cancelled" ? "fg-muted" : "status-working";
  const status = () => t().status === "completed" ? "Done" : t().status === "in_progress" ? "Running" :
    t().status === "pending" ? "Pending" : t().status === "failed" ? "Failed" : t().status === "cancelled" ? "Stopped" : t().status;
  const summary = () => (
    <View class="flex-1 flex-row items-center gap-2 min-w-0">
      <Icon name={Object.hasOwn(toolIcons, t().kind) ? toolIcons[t().kind] : "hammer"} size={13} tone="fg-secondary" />
      <Text class="flex-1 text-[12px] text-foreground line-clamp-1">{t().title}</Text>
      {t().edits.length ? <Text class="text-[11px] text-link">Diff</Text> : null}
      <Icon name={t().status === "completed" ? "check" : t().status === "failed" ? "warning" : "dot"} size={11} tone={tone()} />
      <Text testID="agent-tool-status" class="text-[11px] text-fg-secondary">{status()}</Text>
      {hasDetail() ? <Icon name={props.expanded ? "chevronDown" : "chevronRight"} size={12} tone="fg-muted" /> : null}
    </View>
  );
  return (
    <View class="rounded-[8px] border border-pane-border bg-card overflow-hidden">
      {hasDetail() ? (
        <Pressable testID="agent-tool" label={t().title} onPress={props.toggle}
          class="h-8 flex-row items-center px-2.5 hover:bg-tab-hover">{summary()}</Pressable>
      ) : <View class="h-8 flex-row items-center px-2.5">{summary()}</View>}
      <If when={props.expanded && hasDetail()}>
        <View testID="agent-tool-details" class="px-3 pt-2 pb-3 border-t border-separator gap-2">
          {t().title.length > 48 ? <Text class="text-[12px] font-medium text-foreground" style={{ userSelect: "text" }}>{t().title}</Text> : null}
          <ToolDetail tool={t()} />
        </View>
      </If>
    </View>
  );
}

function Entry(props: { row: DisplayRow; chat: Session; live: boolean; expanded: boolean; toggle: () => void }) {
  const group = () => { const r = props.row; return r.kind === "group" ? r.label : ""; };
  const text = () => { const r = props.row; return "text" in r ? r.text : ""; };
  const tool = () => { const r = props.row; return r.kind === "tool" ? r.tool : null; };
  const steps = () => { const r = props.row; return r.kind === "plan" ? r.steps : []; };
  return (
    <View class="py-1">
      {group() ? (
        <Pressable testID="agent-tool-group" label={group()} onPress={props.toggle}
          class="flex-row items-center gap-1.5 h-7 px-1.5 self-start hover:bg-tab-hover rounded-[6px]">
          <Icon name={props.expanded ? "chevronDown" : "chevronRight"} size={12} tone="fg-secondary" />
          <Icon name="layers" size={13} tone="fg-secondary" />
          <Text class="text-[12px] text-fg-secondary">{group()}</Text>
        </Pressable>
      ) : null}
      {props.row.kind === "user" ? (
        <View class="self-end rounded-[12px] px-3.5 py-2.5 bg-button-tinted my-1.5" style={{ maxWidth: "92%" }}>
          <Text testID="agent-user" class="text-[14px] text-foreground" style={{ userSelect: "text", lineHeight: 21 }}>{text()}</Text>
        </View>
      ) : null}
      {props.row.kind === "reply" ? (
        <View class="gap-1 my-1.5">
          <View class="flex-row gap-1.5 items-center">
            <AgentMark provider={props.chat.provider()} size={15} />
            <Text class="text-[12px] font-semibold text-foreground">{agentFor(props.chat.provider()).label}</Text>
            <View class="flex-1" />
            <IconButton icon="copy" variant="pane" size={12} testID="agent-copy" label="Copy response" onPress={() => copy(text())} />
          </View>
          <Markdown text={text()} live={props.live} />
        </View>
      ) : null}
      {props.row.kind === "notice" ? <Text class="text-[12px] text-fg-secondary">{text()}</Text> : null}
      {props.row.kind === "thought" ? (
        <View class="gap-1.5">
          <Pressable testID="agent-thought" label="Agent notes" onPress={props.toggle} class="flex-row h-6 items-center gap-1 min-w-0">
            <Icon name={props.expanded ? "chevronDown" : "chevronRight"} size={12} tone="fg-muted" />
            <Text class="text-[12px] text-fg-secondary">{props.live ? "Thinking…" : "Agent notes"}</Text>
            {!props.expanded ? <Text class="flex-1 line-clamp-1 text-[12px] text-fg-muted">{caption(text(), 100)}</Text> : null}
          </Pressable>
          {props.expanded ? <Text style={{ userSelect: "text" }} class="pl-4 text-[12px] text-fg-secondary">{text()}</Text> : null}
        </View>
      ) : null}
      <If when={tool()}>{t => <Call tool={t()} expanded={props.expanded} toggle={props.toggle} />}</If>
      {props.row.kind === "plan" ? (
        <View testID="agent-plan" class="gap-1.5 pl-2.5 py-1 border-l-2 border-primary">
          <Text class="text-[12px] font-semibold text-foreground">Plan · {steps().filter(s => s.status === "completed").length}/{steps().length}</Text>
          <Each of={steps()} key={(_, i) => i}>
            {step => (
              <View class="flex-row items-center gap-2">
                <Icon name={step().status === "completed" ? "doneCircle" : "dot"} size={12}
                  tone={step().status === "completed" ? "status-done" : step().status === "in_progress" ? "status-working" : "fg-muted"} />
                <Text class="flex-1 text-[13px] text-fg-secondary">{step().content}</Text>
              </View>
            )}
          </Each>
        </View>
      ) : null}
    </View>
  );
}

export function Transcript(props: { chat: Session }) {
  const overrides = signal<Record<number, boolean>>({});
  const source = computed(() => props.chat.state().rows);
  const rows = computed(() => settings().agentExpandTools ? source() : displayRows(source(), overrides()));
  const expanded = (row: DisplayRow) => overrides()[row.id] ?? (row.kind === "tool" && settings().agentExpandTools);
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
    <View class="flex-1 min-h-0">
      <List testID="agent-transcript" ref={r => { list = r; }} class="flex-1" contentClass="py-3 pr-2"
        each={rows()} keyExtractor={row => String(row.id)} estimatedItemSize={78}
        maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 42 }}
        onScrollDragStart={() => { dragging = true; }}
        onScrollEnd={() => { dragging = false; }}
        onScroll={e => { if (dragging) away.set(e.contentSize.height - e.offset.y - e.size.height > 44); }}>
        {(row, index) => (
          <Entry row={row()} chat={props.chat} expanded={expanded(row())}
            toggle={() => overrides.update(o => ({ ...o, [row().id]: !expanded(row()) }))}
            live={props.chat.state().phase === "working" && index() === rows().length - 1} />
        )}
      </List>
      {away() ? (
        <View class="absolute self-center bottom-1 rounded-full bg-panel border border-panel-border">
          <IconButton variant="plain" icon="arrowDown" label="Jump to latest" testID="agent-latest"
            onPress={() => { away.set(false); list?.scrollToEnd({ animated: false }); }} />
        </View>
      ) : null}
    </View>
  );
}
