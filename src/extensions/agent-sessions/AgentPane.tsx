import { cleanup, computed, effect, keymap, linkedSignal, List, Scroll, signal, Text, untracked, View, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { focusPane } from "../../nex/actions";
import { focusedPaneId } from "../../nex/client";
import { confirmClose, dialogsOpen, editorOpen, find, overlay, windowFocused } from "../../state/ui";
import { settings } from "../../state/settings";
import { Button, color, Icon, IconButton, middleTruncate, PanelSearch, PopupSelect, Pressable, StatusDot } from "../../ui";
import { shortPath } from "../../workspace/titles";
import { AgentMark, ToolDetail, Transcript } from "./Transcript";
import { caption, filterHistory, isMode, selected, type Permission } from "./model";
import { agentFor, agents, generating, idle, type Session } from "./session";

const labels = {
  draft: "New session", starting: "Connecting…", listing: "Finding sessions…", loading: "Restoring…",
  ready: "Ready", working: "Working…", stopping: "Stopping…", configuring: "Updating…", failed: "Disconnected",
};
const starters = [
  ["Review changes", "Review the uncommitted changes. Show the most important risks first."],
  ["Explain project", "Explain how this project works and point me to its main entry points."],
  ["Find tests", "Find the relevant tests and explain how to run them. Do not change files."],
];

function Welcome(props: { chat: Session; compact: boolean; short: boolean; suggest: (text: string) => void }) {
  const modeHint = computed(() => {
    const state = props.chat.state();
    if (state.phase !== "ready") return settings().agentReviewMode
      ? "Connect to review the agent’s mode before sending."
      : "Tools use the agent’s defaults and may run without asking.";
    const mode = state.config.find(isMode);
    if (!mode) return "This agent manages its own permissions.";
    const choice = selected(mode);
    return (choice?.label ?? mode.value) + " · " + (choice?.description || "Tools follow this agent’s permission settings.");
  });
  return (
    <Scroll class="flex-1" contentClass="grow justify-center">
      <View class="items-center py-3 gap-2.5" testID="agent-welcome">
        {!props.short ? <View class="w-10 h-10 items-center justify-center bg-card border border-pane-border rounded-[12px]">
          <AgentMark size={23} provider={props.chat.provider()} />
        </View> : null}
        <Text role="header" class="text-[17px] font-semibold text-foreground text-center">{props.compact ? "Start a conversation" : "What would you like to work on?"}</Text>
        <View class="flex-row items-center gap-1.5">
          <Icon name="folder" tone="fg-muted" size={13} />
          <Text class="shrink text-[12px] text-fg-secondary line-clamp-1" accessibilityLabel={props.chat.target.cwd}>
            {middleTruncate(shortPath(props.chat.target.cwd), props.compact ? 28 : 70)}
          </Text>
        </View>
        {!props.chat.state().error ? (
          <Text testID="agent-mode-hint" class="text-center text-[12px] text-fg-secondary" style={{ maxWidth: 440 }}>
            {modeHint()}
          </Text>
        ) : null}
        {!props.short ? <View class="flex-row items-center justify-center flex-wrap pt-2 gap-1.5">
          {starters.map(([label, text], i) => (
            <Button testID={"agent-starter-" + i} label={label} variant="quiet" size="md"
              disabled={!!props.chat.draft() || !idle(props.chat.state().phase)} onPress={() => props.suggest(text)} />
          ))}
        </View> : null}
      </View>
    </Scroll>
  );
}

function History(props: { chat: Session; query: string; change: (value: string) => void; focused: boolean }) {
  const chat = props.chat;
  const items = computed(() => filterHistory(chat.state().history ?? [], props.query));
  const hasQuery = () => !!props.query.trim();
  let search: InputRef | undefined;
  let live = true;
  cleanup(() => { live = false; });
  async function more() {
    await chat.history(true);
    if (live && props.focused && hasQuery()) search?.focus();
  }
  const submit = () => {
    const results = items();
    if (hasQuery() && props.focused && results.length === 1 && idle(chat.state().phase)) {
      void chat.load(results[0]);
    }
  };
  return (
    <View class="flex-1 gap-2 py-2" testID="agent-history">
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-[13px] font-semibold text-foreground">Sessions in this folder</Text>
        <IconButton icon="close" label="Back to conversation" testID="agent-history-back" onPress={() => chat.closeHistory()} />
      </View>
      <PanelSearch testID="agent-history-search" ref={r => { search = r; }} placeholder="Search by title, ID or date"
        value={props.query} autoFocus={props.focused} onChange={props.change} onSubmit={submit}
        trailing={hasQuery() ? (
          <View class="flex-row items-center gap-1">
            <Text testID="agent-history-count" class="text-[11px] text-fg-secondary">{String(items().length)}</Text>
            <IconButton testID="agent-history-clear" label="Clear search" icon="close" variant="plain"
              onPress={() => props.change("")} />
          </View>
        ) : undefined} />
      {!items().length ? (
        <Text testID="agent-history-empty" class="text-[12px] text-fg-secondary">
          {hasQuery() ? (chat.state().cursor ? "No matches in the loaded sessions." : "No matching session.") : "No sessions in this folder."}
        </Text>
      ) : null}
      <List class="flex-1" each={items()} keyExtractor={item => item.id} estimatedItemSize={44}>
        {(item, i) => (
          <Pressable testID={"agent-resume-" + i()} label={item().title} onPress={() => void chat.load(item())}
            class="flex-row items-center h-11 gap-2 px-2 hover:bg-tab-hover rounded-[7px]">
            <Icon name="history" tone="fg-muted" size={14} />
            <Text class="flex-1 line-clamp-1 text-[13px] text-foreground">{item().title}</Text>
            <Text class="text-[11px] text-fg-muted">{item().updated.slice(0, 10)}</Text>
            <Icon name="chevronRight" size={12} tone="fg-muted" />
          </Pressable>
        )}
      </List>
      {chat.state().cursor ? <Button testID="agent-history-more" label="Load more" variant="quiet" disabled={chat.state().phase === "listing"}
        onPress={() => void more()} /> : null}
    </View>
  );
}

// Keep approvals outside the recycled transcript. No keyboard binding or
// default option can grant permission on the user's behalf.
function Approval(props: { chat: Session; request: Permission; height: number; width: number }) {
  type Option = Permission["options"][number];
  const choose = (option: Option, request = props.request) => {
    const run = () => props.chat.answer(request, option.id);
    if (option.kind !== "allow_always") return run();
    confirmClose.set({ title: "Remember this permission?", body: option.name + ". The agent controls the scope and duration.",
      valid: () => props.chat.state().permissions.includes(request) && props.chat.target.pane === focusedPaneId(),
      confirm: "Allow and Remember", run });
  };
  const badge = (kind: string) => kind === "allow_always" ? "Always allow" : kind === "reject_always" ? "Always reject"
    : kind === "allow_once" ? "Allow once" : "Reject once";
  const label = (o: Option) => /^(yes|no)$/i.test(o.name) || o.name.toLowerCase() === badge(o.kind).toLowerCase()
    ? badge(o.kind) : badge(o.kind) + " · " + o.name;
  const actions = computed(() => {
    const options = props.request.options;
    // Standard one-time choices should remain a single click in narrow
    // splits. Longer labels and remembered grants have a full native menu.
    const available = Math.min(820, props.width) - (props.width < 570 ? 42 : 70);
    const total = options.reduce((n, o) => n + 30 + label(o).replace(/[^\x00-\x7f]/g, "xx").length * 8, 0);
    if (total <= available) return { shown: options, more: [] as Option[] };
    const once = options.filter(o => o.kind.endsWith("_once") && label(o) === badge(o.kind));
    const shown = available >= 252 ? once.slice(0, 2) : [];
    return { shown, more: options.filter(o => !shown.includes(o)) };
  });
  const more = () => {
    const request = props.request;
    void Menu.popup(actions().more.map(o => ({ label: label(o), onSelect: () => choose(o, request) })));
  };
  return (
    <View testID="agent-approval" class="rounded-[10px] border border-status-blocked bg-card p-2.5 gap-2 overflow-hidden">
      <View class="flex-row gap-2 items-center">
        <Icon name="hand" tone="status-blocked" size={14} />
        <Text class="flex-1 text-[13px] font-semibold text-foreground">{props.chat.state().permissions.length > 1 ? "1 of " + props.chat.state().permissions.length + " permissions" : "Permission needed"} · {props.request.tool.kind}</Text>
        <IconButton icon="stop" label="Stop response" testID="agent-stop" onPress={() => props.chat.cancel()} />
      </View>
      <Scroll testID="agent-permission-details" style={{ maxHeight: Math.min(220, Math.max(44, props.height - 164)) }}>
        <View class="gap-1.5 pr-1">
          <Text class="text-[13px] text-foreground" style={{ userSelect: "text" }}>{props.request.tool.title}</Text>
          <ToolDetail tool={props.request.tool} />
        </View>
      </Scroll>
      <View class="flex-row items-center gap-1.5 h-[26px]">
        <Each of={actions().shown} key={o => o.id}>
          {option => (
            <Button label={label(option())} testID={"agent-permission-" + option().kind} size="md"
              variant={option().kind === "allow_once" ? "tinted" : "quiet"} onPress={() => choose(option())} />
          )}
        </Each>
        {actions().more.length ? actions().shown.length ? (
          <IconButton testID="agent-permission-more" variant="pane" icon="dots" label="More permission options" onPress={more} />
        ) : <Button testID="agent-permission-more" size="md" label="Review options" variant="quiet" onPress={more} /> : null}
      </View>
    </View>
  );
}

function Options(props: { chat: Session; compact: boolean }) {
  const chat = props.chat;
  const current = computed(() => {
    const config = chat.state().config;
    const mode = config.find(isMode);
    const model = config.find(c => c.id === "model" || c.category === "model");
    const label = (c: typeof config[number]) => selected(c)?.label ?? c.value;
    if (props.compact) return mode ? caption(label(mode), 15) : "Options";
    const main = mode ? label(mode) : "";
    const secondary = model ? label(model).replace(/^default \(recommended\)$/i, "Default") : "";
    return caption([main, secondary].filter(Boolean).join(" · ") || "Options", 30);
  });
  const show = () => {
    const options = [...chat.state().config].sort((a, b) => Number(isMode(b)) - Number(isMode(a)));
    const items: MenuItem[] = options.map(c => ({ label: c.label, submenu: c.options.map(v => ({
      label: v.label, checked: c.value === v.value, onSelect: () => void chat.configure(c, v.value),
    })) }));
    void Menu.popup(items);
  };
  return (
    <Button variant="quiet" size="sm" icon="chevronDown" label={current()}
      disabled={chat.state().phase !== "ready"} testID="agent-options" onPress={show} />
  );
}

interface Props {
  chat: Session;
  settings: () => void;
  hide: () => void;
  end: () => void;
  fresh: () => void;
}

export function AgentPane(props: Props) {
  const chat = props.chat;
  const { state, draft, provider } = chat;
  const width = signal(0);
  const height = signal(0);
  const compact = computed(() => width() < 570);
  const short = computed(() => height() < 358);
  const small = computed(() => width() < 340);
  const composing = signal(false);
  const inputHeight = signal(22);
  const focused = () => chat.target.pane === focusedPaneId();
  const canFocus = computed(() => focused() && !overlay() && !find() && !editorOpen() && !dialogsOpen() && windowFocused());
  const inputFocused = signal(false);
  const history = computed(() => state().history !== null);
  const historyQuery = linkedSignal<string>(() => { history(); provider(); return ""; });
  const ask = () => state().permissions[0];
  const busy = () => !idle(state().phase);
  const locked = () => state().phase === "failed" && !!state().rows.length;
  const canChoose = () => state().phase === "draft" || (state().phase === "failed" && !locked());
  const adapter = () => agentFor(provider()).command || settings().agentCustomCommand;
  const needsCommand = () => canChoose() && !adapter().trim();
  const firstConnect = () => settings().agentReviewMode && canChoose() && !needsCommand();
  const canSend = () => !!draft().trim() && draft().length <= 128000 && !busy() && !locked() && !composing() && !needsCommand();
  const showComposer = computed(() => !ask() && !history() && !locked());
  const actions = () => void Menu.popup([
    { label: "New Agent Session", onSelect: props.fresh },
    { label: "Show History", disabled: !chat.canBrowse(), onSelect: () => void chat.history() },
    { label: "Agent Sessions Settings…", onSelect: props.settings },
    { type: "separator" },
    { label: "End Agent Session…", onSelect: props.end },
  ]);
  let input: InputRef | undefined;
  const send = () => {
    if (!canFocus() || composing() || (!firstConnect() && !canSend())) return;
    void chat.start(!firstConnect());
    input?.focus();
  };
  const suggest = (text: string) => {
    draft.set(text);
    input?.focus();
    input?.setSelection(text.length, text.length);
  };
  const suggestions = computed(() => {
    if (!/^\/[^\s]*$/.test(draft())) return [];
    return state().commands.filter(c => ("/" + c).startsWith(draft())).slice(0, 4);
  });
  // Reclaim the keyboard only on a change of focus or surface. A streaming
  // update must not steal selection, dismiss a popup or disturb composition.
  effect(() => {
    if (canFocus() && showComposer()) {
      const timer = setTimeout(() => { if (canFocus()) input?.focus(); }, 0);
      cleanup(() => clearTimeout(timer));
    }
  });
  effect(() => {
    if (!canFocus() || composing()) return;
    if (inputFocused() && showComposer()) {
      cleanup(keymap.bind("mod+enter", send, { when: "always", overFocused: true }));
    }
    cleanup(keymap.bind("escape", () => {
      if (untracked(composing)) return;
      if (history() && historyQuery()) historyQuery.set("");
      else if (history()) chat.closeHistory();
      else if (state().phase === "working") chat.cancel();
      else props.hide();
    }, { when: "always", overFocused: true }));
  });

  return (
    <View testID="agent-pane" class="flex-1 min-w-0 min-h-0 bg-pane overflow-hidden"
      onPressDown={() => { if (!focused()) void focusPane(chat.target.pane); }}
      onLayout={e => { width.set(e.bounds.size.width); height.set(e.bounds.size.height); }}>
      <View class="h-8 px-2.5 flex-row items-center gap-1.5 border-b border-separator">
        <AgentMark provider={provider()} size={15} />
        {canChoose()
          ? <PopupSelect label="Choose agent" testID="agent-provider" value={provider()} options={agents} onChange={v => chat.changeProvider(v)} />
          : <Text class="text-[13px] font-semibold text-foreground shrink line-clamp-1">{agentFor(provider()).label}</Text>}
        <View class="flex-1 flex-row items-center gap-1.5 min-w-0 pl-1">
          <StatusDot size={6} activity={ask() ? "Blocked" : state().error ? "Error" : busy() ? "Working" : state().phase === "ready" ? "Done" : "Idle"} />
          {!small() ? <Text class="text-[11px] text-fg-secondary line-clamp-1" testID="agent-status">
            {ask() ? "Waiting for you" : labels[state().phase]}
          </Text> : null}
        </View>
        {!small() ? (
          <View class="flex-row">
            <IconButton variant="pane" icon="history" label="Sessions in this folder" testID="agent-show-history"
              pressed={history()} disabled={!chat.canBrowse()} onPress={() => history() ? chat.closeHistory() : void chat.history()} />
            <IconButton variant="pane" icon="plus" label="New agent session" testID="agent-new" onPress={props.fresh} />
            <IconButton variant="pane" icon="gear" label="Agent Sessions settings" testID="agent-settings" onPress={props.settings} />
          </View>
        ) : <IconButton variant="pane" icon="dots" label="Agent session actions" onPress={actions} />}
        <IconButton variant="pane" icon="terminal" label="Show terminal and keep conversation" testID="agent-hide" onPress={props.hide} />
        {!small() ? <IconButton variant="pane" icon="close" label="End agent session" testID="agent-end" onPress={props.end} /> : null}
      </View>
      <View class="flex-1 min-h-0 self-center" style={{ width: "100%", maxWidth: 820, paddingHorizontal: compact() ? 10 : 24, paddingBottom: compact() ? 8 : 16 }}>
        {short() && ask() ? <View class="flex-1" /> : history() ? <History chat={chat} query={historyQuery()} change={historyQuery.set} focused={canFocus()} /> : state().rows.length
          ? <Transcript chat={chat} />
          : <Welcome chat={chat} compact={compact()} short={short() || !!state().error} suggest={suggest} />}
        {state().error ? (
          <View class="py-2 gap-1.5" testID="agent-error">
            <Scroll style={{ maxHeight: 72 }}>
              <Text class="text-[12px] text-status-error" style={{ userSelect: "text" }}>{state().error}</Text>
            </Scroll>
            <View class="flex-row gap-2 items-center">
              <Button label="Adapter settings" size="sm" variant="link" onPress={props.settings} />
              {locked() ? <Button label="New session" size="sm" variant="quiet" onPress={props.fresh} /> : null}
            </View>
          </View>
        ) : null}
        <If when={ask()}>{request => <Approval chat={chat} request={request()} height={height()} width={width()} />}</If>
        <If when={showComposer()}>
          <View class="gap-1.5">
            {suggestions().length ? (
              <View class="gap-1 flex-row flex-wrap">
                <Each of={suggestions()} key={c => c}>
                  {c => <Button size="sm" label={"/" + c()} variant="quiet" onPress={() => suggest("/" + c() + " ")} />}
                </Each>
              </View>
            ) : null}
            <View testID="agent-composer" class="rounded-[12px] border bg-card overflow-hidden"
              style={{ borderColor: color(focused() ? "pane-border-active" : "separator") }}>
              <Input ref={r => { input = r; }} testID="agent-input" accessibilityLabel="Message agent"
                multiline submitBehavior="submit" autoCorrect={false} autoCapitalize="none" scrollbar
                class="text-[14px] text-foreground placeholder:text-fg-placeholder"
                style={{ height: Math.min(Math.max(44, height() * 0.3), Math.max(44, inputHeight() + 18)), paddingHorizontal: 12, paddingVertical: 9,
                  backgroundColor: "transparent", borderWidth: 0, lineHeight: 21, caretColor: color("link") }}
                placeholder={generating(state().phase) ? "Draft a follow-up…" : "Ask " + agentFor(provider()).label + "…"}
                value={draft()} onChange={e => draft.set(e.value)} onCompositionChange={e => composing.set(e.composing)}
                onFocus={() => {
                  inputFocused.set(true);
                  if (!focused()) void focusPane(chat.target.pane);
                }}
                onBlur={() => inputFocused.set(false)}
                onContentSizeChange={e => inputHeight.set(Math.ceil(e.size.height))}
                onSubmit={send} />
              <View class="px-2.5 pb-2 flex-row items-center gap-2">
                {state().config.length ? <Options chat={chat} compact={compact()} /> :
                  canChoose() && adapter() && !firstConnect() ?
                    <Button label="Connect" size="sm" variant="quiet" icon="plug" testID="agent-connect" onPress={() => void chat.start()} />
                    : null}
                <View class="flex-1 min-w-0">
                  <Text class="text-[11px] text-fg-muted line-clamp-1" accessibilityLabel="Agent connection">
                    {draft().length > 128000 ? "Message too long" : state().usage || (canChoose() ? provider() === "custom" ? "Custom ACP" : caption(adapter(), 45) : "ACP")}
                  </Text>
                </View>
                {!compact() && !busy() ? <Text class="text-[11px] text-fg-muted">Shift+Enter for a new line</Text> : null}
                {generating(state().phase) ?
                  <Button label="Stop" size="md" icon="stop" variant="destructive" testID="agent-stop"
                    disabled={state().phase === "stopping"} onPress={() => chat.cancel()} /> :
                  needsCommand() ? <Button label="Set command" variant="tinted" onPress={props.settings} /> :
                  firstConnect() ? <Button label="Connect" icon="plug" variant="primary" testID="agent-connect" disabled={composing()} onPress={send} /> :
                  <Button label="Send" icon="arrowUp" size="md" variant="primary" testID="agent-send" disabled={!canSend()} onPress={send} />}
              </View>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}
