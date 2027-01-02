import { cleanup, computed, effect, keymap, linkedSignal, Scroll, signal, Text, untracked, View, type InputRef } from "nsh";
import { focusPane, runPaneCommand } from "../../nex/actions";
import { focusedPaneId } from "../../nex/client";
import type { PaneTarget } from "../../nex/target";
import { settings } from "../../state/settings";
import { t } from "../../state/i18n";
import { confirmClose, dialogsOpen, windowFocused, workspaceInputCovered } from "../../state/ui";
import { Button } from "../../ui";
import type { PaneInput } from "../pane";
import { Approval } from "./Approval";
import { agentFor } from "./catalog";
import { Composer, showModeMenu } from "./Composer";
import { History } from "./History";
import { effortConfig, modeConfig, modelConfig } from "./model";
import { ModelPicker } from "./ModelPicker";
import { PermissionPicker } from "./PermissionPicker";
import { SlashMenu, type Suggestion } from "./SlashMenu";
import { idle, type Session } from "./session";
import { Transcript } from "./Transcript";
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
  input: PaneInput;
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
  const composing = props.input.composing;
  const branch = signal("");
  const focused = () => chat.target.pane === focusedPaneId();
  const canFocus = computed(() => focused() && !workspaceInputCovered() && !confirmClose() && !dialogsOpen() && windowFocused());
  const inputFocused = signal(false);
  const history = computed(() => state().history !== null);
  const historyQuery = linkedSignal<string>(() => { history(); provider(); return ""; });
  const ask = () => state().permissions[0];
  const busy = () => !idle(state().phase);
  const locked = () => state().phase === "failed" && !!state().rows.length;
  const needsCommand = () => !agentFor(provider()).command.trim() && (state().phase === "draft" || state().phase === "failed");
  const canSend = () => !!draft().trim() && draft().length <= 128000 && !busy() && !locked() && !composing() && !needsCommand();
  const showComposer = computed(() => !ask() && !history() && !locked());
  const model = computed(() => modelConfig(state().config));
  const canPick = computed(() => focused() && showComposer() && !workspaceInputCovered());
  const picker = linkedSignal<"model" | "permission" | null>(() => { canPick(); return null; });
  const pickerOpen = () => picker() === "model" ? !!model() : picker() === "permission" && chat.canChangePermission();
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

  let input: InputRef | undefined;

  // Anchor menus to the composer in this pane. Native popovers can take
  // window focus on macOS, which used to immediately dismiss the picker.
  const cardHeight = signal(84);
  const bottom = () => cardHeight() + (compact() ? 10 : 16);
  const menuBottom = () => Math.max(0, Math.min(bottom() + 8, height() - 110));
  const menuHeight = () => Math.max(0, height() - menuBottom() - 6);
  const menuLeft = () => (width() - contentWidth()) / 2;
  const dismissed = linkedSignal(() => { draft(); return false; });
  const setPicker = async (kind: "model" | "permission" | null) => {
    // A click on a control in another split can reach it before the pane
    // receives focus. Do not put a menu over a different keyboard target.
    if (kind && !focused()) await focusPane(chat.target.pane);
    if (kind && !canPick()) return;
    dismissed.set(true);
    picker.set(kind);
  };
  const suggestions = computed<Suggestion[]>(() => {
    if (!canFocus() || !showComposer() || composing() || pickerOpen() || dismissed() || !/^\/[^\s]*$/.test(draft())) return [];
    const query = draft().slice(1).toLowerCase();
    const list: Suggestion[] = [...state().commands];
    const add = (name: string, description: string, run: () => void) => {
      if (!list.some(c => c.name.toLowerCase() === name)) list.push({ name, description, run });
    };
    if (state().phase === "ready") {
      if (model()) add("model", t("ext.agentSessions.slash.model"), () => setPicker("model"));
      if (chat.canConfigure(modeConfig(state().config))) add("mode", t("ext.agentSessions.slash.mode"), () => showModeMenu(chat));
    }
    if (chat.canBrowse()) add("sessions", t("ext.agentSessions.slash.sessions"), () => void chat.history());
    add("new", t("ext.agentSessions.slash.new"), props.fresh);
    add("config", t("ext.agentSessions.slash.config"), props.settings);
    return list.filter(c => c.name.toLowerCase().startsWith(query));
  });
  const highlighted = linkedSignal(() => { draft(); return 0; });
  const activeIndex = () => Math.min(highlighted(), suggestions().length - 1);
  const choose = (command: Suggestion) => {
    if (composing() || !canFocus()) return;
    if (command.run) {
      draft.set("");
      command.run();
      return;
    }
    const text = "/" + command.name + " ";
    draft.set(text);
    input?.focus();
    input?.setSelection(text.length, text.length);
  };
  const send = () => {
    if (!canFocus() || composing() || pickerOpen()) return;
    const command = suggestions()[activeIndex()];
    if (command) return choose(command);
    if (!canSend()) return;
    void chat.start(true);
    input?.focus();
  };

  effect(() => {
    if (!inputFocused() || !suggestions().length) return;
    const move = (step: number) => {
      const count = suggestions().length;
      if (count) highlighted.set((activeIndex() + step + count) % count);
    };
    cleanup(keymap.bind({ down: () => move(1), up: () => move(-1), tab: send },
      { when: "always", overFocused: true, repeat: true }));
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
  });

  props.input.onDismiss(reason => {
    if (pickerOpen()) {
      picker.set(null);
      input?.focus();
    } else if (suggestions().length) {
      dismissed.set(true);
    } else if (history() && historyQuery() && reason === "escape") {
      historyQuery.set("");
    } else if (history()) {
      chat.closeHistory();
    } else if (reason === "escape" && state().phase === "working") {
      chat.cancel();
    } else {
      return false;
    }
    return true;
  });

  return (
    <View
      testID="agent-pane"
      class="flex-1 min-w-0 min-h-0 bg-pane overflow-hidden"
      onLayout={e => { width.set(e.bounds.size.width); height.set(e.bounds.size.height); }}
    >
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
            <History chat={chat} composing={composing} query={historyQuery()} change={historyQuery.set} focused={canFocus()} />
          </View>
        ) : state().rows.length ? (
          <Transcript chat={chat} compact={compact()} />
        ) : (
          <Welcome chat={chat} short={short() || !!state().error} />
        )}

        {state().error ? (
          <View class="self-center w-full py-1.5 px-2.5 gap-1.5 rounded-[8px] bg-destructive-bg" testID="agent-error">
            <Scroll style={{ maxHeight: 72 }}>
              <Text class="text-[12px] text-status-error" style={{ userSelect: "text" }}>{state().error}</Text>
              {locked() && draft() ? (
                <View class="pt-1.5 gap-0.5">
                  <Text class="text-[11px] font-medium text-fg-secondary">{t("ext.agentSessions.unsentDraft")}</Text>
                  <Text testID="agent-unsent-draft" class="text-[13px] text-foreground" style={{ userSelect: "text" }}>{draft()}</Text>
                </View>
              ) : null}
            </Scroll>
            <View class="flex-row gap-2 items-center">
              {state().phase === "failed" && !locked() && !needsCommand() ? (
                <Button testID="agent-retry" label={t("common.retry")} size="sm" variant="quiet" onPress={() => void chat.start()} />
              ) : null}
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
              picker={pickerOpen() ? picker() : null}
              setPicker={setPicker}
              status={statusLabel()}
              needsCommand={needsCommand()}
              canSend={canSend()}
              onMeasure={cardHeight.set}
              onInputRef={r => { input = r; }}
              onFocusChange={inputFocused.set}
              onCompositionChange={composing.set}
              onFocusPane={() => { if (!focused()) void focusPane(chat.target.pane); }}
              onSend={send}
              onSettings={props.settings}
            />
          )}
        </If>
      </View>
      <If when={picker() === "permission" && pickerOpen()}>
        {() => (
          <View testID="agent-permission-layer" class="absolute inset-0">
            <View testID="agent-permission-dismiss" class="absolute inset-0" onPress={() => picker.set(null)} />
            <View class="absolute" style={{ right: menuLeft(), bottom: menuBottom() }}>
              <PermissionPicker width={Math.min(346, contentWidth())} height={menuHeight()}
                value={state().permissionMode} focused={canFocus() && !composing()}
                onClose={() => picker.set(null)}
                choose={value => {
                  if (!canFocus() || composing() || picker() !== "permission") return;
                  picker.set(null);
                  void chat.setPermissionMode(value);
                }} />
            </View>
          </View>
        )}
      </If>
      <If when={picker() === "model" ? model() : null}>
        {current => (
          <View testID="agent-model-layer" class="absolute inset-0">
            <View testID="agent-model-dismiss" class="absolute inset-0" onPress={() => picker.set(null)} />
            <View class="absolute" style={{ left: menuLeft(), bottom: menuBottom() }}>
              <ModelPicker
                composing={composing}
                width={Math.min(600, contentWidth())}
                height={menuHeight()}
                model={current()}
                effort={effortConfig(state().config)}
                disabled={state().phase !== "ready"}
                onSelectModel={value => void chat.configure(current(), value)}
                onSelectEffort={value => {
                  const c = effortConfig(state().config);
                  if (c) return chat.configure(c, value);
                }}
                onClose={() => picker.set(null)}
              />
            </View>
          </View>
        )}
      </If>
      {suggestions().length ? (
        <View class="absolute inset-x-0 top-0" style={{ bottom: bottom() }}>
          <View class="absolute inset-0" onPress={() => dismissed.set(true)} />
          <View class="absolute" style={{ left: menuLeft(), bottom: 8 }}>
            <SlashMenu commands={suggestions()} active={activeIndex()} onChoose={choose}
              height={Math.max(42, height() - bottom() - 18)} width={Math.min(516, contentWidth())} />
          </View>
        </View>
      ) : null}
    </View>
  );
}
