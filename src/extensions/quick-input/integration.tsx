import { cleanup, computed, effect, Storage, untracked, View } from "nsh";
import { focusedPaneId, focusedPaneTarget, model, onPaneEvent, status } from "../../nex/client";
import { inPaneView } from "../pane";
import { markSeen, submitPaneInput } from "../../nex/actions";
import { bottomPanelFocused, editorOpen, find, onOverlayCancel, overlay, panesCovered, settingsOpen, terminalRef, windowFocused, dialogsOpen, terminalFocused } from "../../state/ui";
import { settings, setSetting } from "../../state/settings";
import { t } from "../../state/i18n";
import { Card, Row, Section, Switch } from "../../ui";
import { createQuickInputController } from "./controller";
import { createNexQuickInputHost } from "./hostAdapter";
import { QuickInputPanel } from "./QuickInputPanel";

const host = createNexQuickInputHost({
  getModel: model,
  getStatus: status,
  getFocusedPaneId: focusedPaneId,
  getTarget: focusedPaneTarget,
  acceptsInput: () => windowFocused() && !inPaneView() && !editorOpen() && !find() && !overlay() && !dialogsOpen(),
  subscribePaneEvents: onPaneEvent,
  subscribeStateChanges(listener) {
    // Owned by the activation scope. Don't read controller state into
    // this dependency list, otherwise editing a draft simulates a switch.
    let live = true;
    effect(() => {
      if (!live) return;
      model();
      status();
      focusedPaneId();
      untracked(listener);
    });
    return () => { live = false; };
  },
  submit: submitPaneInput,
  onFocusChange: focused => bottomPanelFocused.set(focused),
  restoreTerminalFocus(pane) {
    if (pane === focusedPaneId() && !panesCovered() && !settingsOpen()) terminalRef(pane)?.focus();
  },
  acknowledgeAgentState: pane => void markSeen(pane),
  storage: Storage,
});

export const quickInput = createQuickInputController(host, {
  historyScope: "pane", shareByDirectory: false, autoDeliveryEnabled: false,
});

export function startQuickInput() {
  const auto = computed(() => settings().quickInputAutoSend);
  const enter = computed(() => settings().quickInputEnterSends);
  void quickInput.enable();
  effect(() => {
    const autoDeliveryEnabled = auto();
    const submitMode = enter() ? "enter" : "mod+enter";
    untracked(() => quickInput.updateConfig({ submitMode, autoDeliveryEnabled }));
  });
  // Capture once on entry. Typing in Find changes its result count, and
  // navigating the palette changes pages without starting a new visit.
  const interrupted = computed(() => !!overlay() || !!find());
  effect(() => {
    const preview = editorOpen() || inPaneView();
    if (!interrupted() && !preview) return;
    untracked(() => {
      const pane = focusedPaneId();
      if (!preview && pane != null && quickInput.visible() && quickInput.focused()) {
        cleanup(onOverlayCancel(() => {
          if (pane === focusedPaneId() && quickInput.visible() && !panesCovered() && !dialogsOpen() && !settingsOpen()) {
            quickInput.setFocused(true);
          }
        }));
      }
      quickInput.closeHistory();
      quickInput.setFocused(false);
    });
  });
  effect(() => {
    // Clicking a terminal while history is open releases the search field
    // and its shortcuts without stealing keyboard focus back.
    if (terminalFocused() != null) untracked(() => {
      if (quickInput.historyOpen()) {
        quickInput.closeHistory();
        quickInput.setFocused(false);
      }
    });
  });
  cleanup(() => quickInput.disable());
}

export function renderQuickInput() {
  return <QuickInputPanel controller={quickInput} hostShortcuts compact={settings().paneStyle === "compact"} />;
}

export function QuickInputSettings() {
  return (
    <View testID="page-quick-input">
      <Section title={t("ext.quickInput.composerSection")} footnote={t("ext.quickInput.composerFootnote")}>
        <Card>
          <Row first label={t("ext.quickInput.enterSends")} description={t("ext.quickInput.enterSendsDesc")}
            control={<Switch testID="quick-input-enter" label={t("ext.quickInput.enterSends")} checked={settings().quickInputEnterSends}
              onChange={v => setSetting("quickInputEnterSends", v)} />} />
          <Row label={t("ext.quickInput.autoSend")} description={t("ext.quickInput.autoSendDesc")}
            control={<Switch testID="quick-input-auto" label={t("ext.quickInput.autoSend")} checked={settings().quickInputAutoSend}
              onChange={v => setSetting("quickInputAutoSend", v)} />} />
        </Card>
      </Section>
    </View>
  );
}
