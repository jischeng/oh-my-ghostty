import { cleanup, computed, effect, keymap, linkedSignal, Scroll, signal, Text, untracked, View, type InputRef } from "nsh";
import { Menu } from "nsh/desktop";
import { focusPane, runPaneCommand } from "../../nex/actions";
import { focusedPaneId } from "../../nex/client";
import type { PaneTarget } from "../../nex/target";
import { settings } from "../../state/settings";
import { t } from "../../state/i18n";
import { dialogsOpen, editorOpen, find, overlay, windowFocused } from "../../state/ui";
import { Button, IconButton, PopupSelect, tooltip } from "../../ui";
import { Approval } from "./Approval";
import { agentFor, allAgents } from "./catalog";
import { Composer } from "./Composer";
import { History } from "./History";
import { modelConfig } from "./model";
import { idle, type Session } from "./session";
import { AgentMark, Transcript } from "./Transcript";
import { Welcome } from "./Welcome";

const decoder = new TextDecoder("utf-8", { fatal: false });

function queryGitBranch(target: PaneTarget, setBranch: (branch: string) => void) {
  if (target.location !== "Local" || !target.cwd) return;
  let alive = true;
  void runPaneCommand(target, ["git", "--no-pager", "--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"], 1800)
    .then(res => {
      if (!alive) return;
      if (!res || res.code !== 0) return setBranch("");
      const name = decoder.decode(new Uint8Array(res.stdout)).trim();
      const clean = name && name !== "HEAD" ? name : "";
      setBranch(clean);
    })
    .catch(() => { if (alive) setBranch(""); });
  return () => { alive = false; };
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
  const inset = () => compact() ? 10 : 24;
  const short = computed(() => height() < 358);
  const small = computed(() => width() < 340);
  const composing = signal(false);
  const branch = signal("");
  const focused = () => chat.target.pane === focusedPaneId();
  const canFocus = computed(() => focused() && !overlay() && !find() && !editorOpen() && !dialogsOpen() && windowFocused());
  const inputFocused = signal(false);
  const history = computed(() => state().history !== null);
  const historyQuery = linkedSignal<string>(() => { history(); provider(); return ""; });
  const ask = () => state().permissions[0];
  const busy = () => !idle(state().phase);
  const locked = () => state().phase === "failed" && !!state().rows.length;
  const canChoose = () => state().phase === "draft" || (state().phase === "failed" && !locked());
  const adapter = () => agentFor(provider()).command;
  const needsCommand = () => canChoose() && !adapter().trim();
  const firstConnect = () => settings().agentReviewMode && canChoose() && !needsCommand();
  const canSend = () => !!draft().trim() && draft().length <= 128000 && !busy() && !locked() && !composing() && !needsCommand();
  const showComposer = computed(() => !ask() && !history() && !locked());
  const hasModel = computed(() => !!modelConfig(state().config));
  const pickerOpen = linkedSignal<boolean>(() => {
    // Closing a split, entering history or changing provider drops the picker.
    canFocus();
    showComposer();
    hasModel();
    return false;
  });
  const agentName = () => agentFor(provider()).label;
  const statusLabel = () => {
    switch (state().phase) {
      case "starting": return t("ext.agentSessions.connecting");
      case "listing": return t("ext.agentSessions.listing");
      case "loading": return t("ext.agentSessions.loadingSession");
      case "configuring": return t("ext.agentSessions.updating");
      case "failed": return t("ext.agentSessions.disconnected");
      default: return "";
    }
  };
  // Keep messages, history, approval and the input on the same column.
  const measure = () => settings().agentChatStyle === "console" ? 1000 :
    settings().agentChatStyle === "spine" ? 920 : 736;

  const contentWidth = () => Math.min(measure(), Math.max(0, width() - 2 * inset()));

  const actions = () => void Menu.popup([
    { label: t("ext.agentSessions.newAgentSession"), onSelect: props.fresh },
    { label: history() ? t("ext.agentSessions.backToChat") : t("ext.agentSessions.showHistory"), disabled: !history() && !chat.canBrowse(),
      onSelect: () => history() ? chat.closeHistory() : void chat.history() },
    { label: t("ext.agentSessions.agentsSettingsMenu"), onSelect: props.settings },
    { type: "separator" },
    { label: t("ext.agentSessions.endAgentSession"), onSelect: props.end },
  ]);

  let input: InputRef | undefined;

  const send = () => {
    if (!canFocus() || composing() || pickerOpen() || (!firstConnect() && !canSend())) return;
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
    return state().commands.filter(c => ("/" + c).startsWith(draft())).slice(0, 6);
  });

  // Recheck on returning to this pane. A checkout may have changed while hidden.
  effect(() => {
    if (!focused()) return;
    const cancel = queryGitBranch(chat.target, branch.set);
    if (cancel) cleanup(cancel);
  });

  // Reclaim the keyboard only on a change of focus or surface. A streaming
  // update must not steal selection, dismiss a popup or disturb composition.
  effect(() => {
    if (canFocus() && showComposer() && !pickerOpen()) {
      const timer = setTimeout(() => { if (canFocus() && !untracked(pickerOpen)) input?.focus(); }, 0);
      cleanup(() => clearTimeout(timer));
    }
  });

  effect(() => {
    if (!canFocus() || composing()) return;
    if (inputFocused() && showComposer() && !pickerOpen()) {
      cleanup(keymap.bind("mod+enter", send, { when: "always", overFocused: true }));
    }
    cleanup(keymap.bind("escape", () => {
      if (untracked(composing)) return;
      if (pickerOpen()) {
        pickerOpen.set(false);
        input?.focus();
      } else if (history() && historyQuery()) {
        historyQuery.set("");
      } else if (history()) {
        chat.closeHistory();
      } else if (state().phase === "working") {
        chat.cancel();
      } else {
        props.hide();
      }
    }, { when: "always", overFocused: true }));
  });

  const agentOptions = computed(() => allAgents().map(a => ({ value: a.id, label: a.label })));

  return (
    <View
      testID="agent-pane"
      class="flex-1 min-w-0 min-h-0 bg-pane overflow-hidden"
      onPressDown={() => {
        if (!focused()) void focusPane(chat.target.pane);
        else chat.markSeen();
      }}
      onLayout={e => { width.set(e.bounds.size.width); height.set(e.bounds.size.height); }}
    >
      <View testID="agent-toolbar" class="h-8 px-3 flex-row items-center gap-1.5 min-w-0 shrink-0">
        <AgentMark provider={provider()} size={14} />
        {canChoose() && !history() ? (
          <View class="min-w-0 shrink">
            <PopupSelect
              label={t("ext.agentSessions.chooseAgent")}
              maxLabelWidth={Math.max(32, width() - (small() ? 132 : 212) - (statusLabel() ? 82 : 0))}
              testID="agent-provider"
              value={agentFor(provider()).id}
              options={agentOptions()}
              onChange={v => chat.changeProvider(v)}
            />
          </View>
        ) : (
          <Text testID="agent-toolbar-name" class="text-[12px] font-medium text-sidebar-item min-w-0 shrink line-clamp-1"
            style={{ textOverflow: "ellipsis-middle" }}
            tooltip={tooltip([agentName(), state().title].filter(Boolean).join(" · "), "bottom")}>
            {agentName()}
          </Text>
        )}
        {statusLabel() ? (
          <Text testID="agent-phase" class="text-[11px] text-sidebar-label shrink line-clamp-1">{statusLabel()}</Text>
        ) : null}
        <View class="flex-1 min-w-0" />
        {!small() ? (
          <View class="flex-row items-center gap-0.5 shrink-0">
            <IconButton
              variant="pane"
              icon="history"
              label={t("ext.agentSessions.sessionsInFolder")}
              testID="agent-show-history"
              pressed={history()}
              disabled={!history() && !chat.canBrowse()}
              onPress={() => history() ? chat.closeHistory() : void chat.history()}
            />
            <IconButton variant="pane" icon="plus" label={t("ext.agentSessions.newAgentSession")} testID="agent-new" onPress={props.fresh} />
            <IconButton variant="pane" icon="gear" label={t("ext.agentSessions.settings")} testID="agent-settings" onPress={props.settings} />
            <IconButton variant="pane" icon="terminal" label={t("ext.agentSessions.showTerminal")} testID="agent-hide" onPress={props.hide} />
            <IconButton variant="pane" icon="close" label={t("ext.agentSessions.endSession")} testID="agent-end" onPress={props.end} />
          </View>
        ) : (
          <View class="flex-row items-center gap-0.5 shrink-0">
            <IconButton variant="pane" icon="dots" label={t("ext.agentSessions.sessionActions")} onPress={actions} />
            <IconButton variant="pane" icon="terminal" label={t("ext.agentSessions.showTerminal")} testID="agent-hide" onPress={props.hide} />
          </View>
        )}
      </View>

      {/* One content column for reading, decisions and input. */}
      <View
        testID="agent-column"
        class="flex-1 min-h-0 w-full self-center gap-2"
        style={{ maxWidth: measure() + 2 * inset(), paddingHorizontal: inset(), paddingBottom: compact() ? 10 : 16 }}
      >
        {short() && ask() ? (
          <View class="flex-1" />
        ) : history() ? (
          <View class="flex-1 min-h-0 self-center w-full">
            <History chat={chat} query={historyQuery()} change={historyQuery.set} focused={canFocus()} />
          </View>
        ) : state().rows.length ? (
          <Transcript chat={chat} compact={compact()} />
        ) : (
          <Welcome chat={chat} short={short() || !!state().error} branch={branch()} />
        )}

        {state().error ? (
          <View class="self-center w-full py-1.5 px-2.5 gap-1.5 rounded-[8px] bg-destructive-bg" testID="agent-error">
            <Scroll style={{ maxHeight: 72 }}>
              <Text class="text-[12px] text-status-error" style={{ userSelect: "text" }}>{state().error}</Text>
            </Scroll>
            <View class="flex-row gap-2 items-center">
              <Button label={t("ext.agentSessions.settings")} size="sm" variant="link" onPress={props.settings} />
              {locked() ? <Button label={t("ext.agentSessions.newAgentSession")} size="sm" variant="quiet" onPress={props.fresh} /> : null}
            </View>
          </View>
        ) : null}

        <If when={ask()}>
          {request => <Approval chat={chat} request={request()} height={height()} width={contentWidth()} />}
        </If>

        <If when={showComposer()}>
          {() => (
            <Composer
              chat={chat}
              compact={compact()}
              height={height()}
              width={contentWidth()}
              focused={canFocus()}
              branch={branch()}
              composing={composing()}
              pickerOpen={pickerOpen()}
              setPickerOpen={pickerOpen.set}
              canChoose={canChoose()}
              adapter={adapter()}
              needsCommand={needsCommand()}
              firstConnect={firstConnect()}
              canSend={canSend()}
              suggestions={suggestions()}
              onInputRef={r => { input = r; }}
              onFocusChange={inputFocused.set}
              onCompositionChange={composing.set}
              onFocusPane={() => { if (!focused()) void focusPane(chat.target.pane); }}
              onSend={send}
              onSuggest={suggest}
              onSettings={props.settings}
            />
          )}
        </If>
      </View>
    </View>
  );
}
