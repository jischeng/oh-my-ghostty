import { cleanup, computed, effect, keymap, linkedSignal, Scroll, signal, Text, untracked, View, type InputRef } from "nsh";
import { Menu } from "nsh/desktop";
import { focusPane, runPaneCommand } from "../../nex/actions";
import { focusedPaneId } from "../../nex/client";
import type { PaneTarget } from "../../nex/target";
import { settings } from "../../state/settings";
import { t } from "../../state/i18n";
import { dialogsOpen, editorOpen, find, overlay, windowFocused } from "../../state/ui";
import { Button, IconButton, PopupSelect } from "../../ui";
import { Approval } from "./Approval";
import { agentFor, allAgents } from "./catalog";
import { Composer } from "./Composer";
import { History } from "./History";
import { idle, type Session } from "./session";
import { AgentMark, Transcript } from "./Transcript";
import { Welcome } from "./Welcome";

const branchCache = new Map<string, string>();
const decoder = new TextDecoder("utf-8", { fatal: false });

function queryGitBranch(target: PaneTarget, setBranch: (branch: string) => void) {
  if (target.location !== "Local" || !target.cwd) return;
  const key = target.cwd;
  if (branchCache.has(key)) {
    setBranch(branchCache.get(key) ?? "");
    return;
  }
  let alive = true;
  void runPaneCommand(target, ["git", "--no-pager", "--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"], 1800)
    .then(res => {
      if (!alive || !res || res.code !== 0) return;
      const name = decoder.decode(new Uint8Array(res.stdout)).trim();
      const clean = name && name !== "HEAD" ? name : "";
      branchCache.set(key, clean);
      setBranch(clean);
    })
    .catch(() => {});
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
  const short = computed(() => height() < 358);
  const small = computed(() => width() < 340);
  const composing = signal(false);
  const pickerOpen = signal(false);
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
  const adapter = () => agentFor(provider()).command || settings().agentCustomCommand;
  const needsCommand = () => canChoose() && !adapter().trim();
  const firstConnect = () => settings().agentReviewMode && canChoose() && !needsCommand();
  const canSend = () => !!draft().trim() && draft().length <= 128000 && !busy() && !locked() && !composing() && !needsCommand();
  const showComposer = computed(() => !ask() && !history() && !locked());

  const actions = () => void Menu.popup([
    { label: t("ext.agentSessions.newAgentSession"), onSelect: props.fresh },
    { label: t("ext.agentSessions.showHistory"), disabled: !chat.canBrowse(), onSelect: () => void chat.history() },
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

  // Query git branch once per local folder (cached, zero polling).
  effect(() => {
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
      {/* Airy, minimalist top strip (no heavy border or duplicate status bar) */}
      <View class="h-8 px-3 flex-row items-center gap-1.5">
        <AgentMark provider={provider()} size={14} />
        {canChoose() ? (
          <PopupSelect
            label="Choose agent"
            testID="agent-provider"
            value={agentFor(provider()).id}
            options={agentOptions()}
            onChange={v => chat.changeProvider(v)}
          />
        ) : (
          <Text class="text-[12px] font-medium text-fg-secondary shrink line-clamp-1">
            {agentFor(provider()).label}
            {state().title ? " · " + state().title : ""}
          </Text>
        )}
        <View class="flex-1 min-w-0" />
        {!small() ? (
          <View class="flex-row items-center gap-0.5">
            <IconButton
              variant="pane"
              icon="history"
              label={t("ext.agentSessions.sessionsInFolder")}
              testID="agent-show-history"
              pressed={history()}
              disabled={!chat.canBrowse()}
              onPress={() => history() ? chat.closeHistory() : void chat.history()}
            />
            <IconButton variant="pane" icon="plus" label={t("ext.agentSessions.newAgentSession")} testID="agent-new" onPress={props.fresh} />
            <IconButton variant="pane" icon="gear" label={t("ext.agentSessions.settings")} testID="agent-settings" onPress={props.settings} />
            <IconButton variant="pane" icon="terminal" label="Show terminal and keep conversation" testID="agent-hide" onPress={props.hide} />
            <IconButton variant="pane" icon="close" label={t("ext.agentSessions.endSession")} testID="agent-end" onPress={props.end} />
          </View>
        ) : (
          <View class="flex-row items-center gap-0.5">
            <IconButton variant="pane" icon="dots" label="Agent session actions" onPress={actions} />
            <IconButton variant="pane" icon="terminal" label="Show terminal and keep conversation" testID="agent-hide" onPress={props.hide} />
          </View>
        )}
      </View>

      {/* Main content area + floating bottom dock */}
      <View
        class="flex-1 min-h-0 w-full gap-2"
        style={{ paddingHorizontal: compact() ? 10 : 24, paddingBottom: compact() ? 10 : 16 }}
      >
        {short() && ask() ? (
          <View class="flex-1" />
        ) : history() ? (
          <View class="flex-1 min-h-0 self-center w-full" style={{ maxWidth: 736 }}>
            <History chat={chat} query={historyQuery()} change={historyQuery.set} focused={canFocus()} />
          </View>
        ) : state().rows.length ? (
          <Transcript chat={chat} />
        ) : (
          <Welcome chat={chat} compact={compact()} short={short() || !!state().error} branch={branch()} />
        )}

        {state().error ? (
          <View class="self-center w-full py-1.5 px-1 gap-1.5" style={{ maxWidth: 736 }} testID="agent-error">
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
          {request => <Approval chat={chat} request={request()} height={height()} width={width()} />}
        </If>

        <If when={showComposer()}>
          {() => (
            <Composer
              chat={chat}
              compact={compact()}
              height={height()}
              focused={focused()}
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
