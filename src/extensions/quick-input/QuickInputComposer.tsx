// Native multiline composer for OMG 1.x Quick Input.
// Direct NSH `Input` (`multiline`), content-driven auto-grow, top-edge drag resize
// with double-click reset, CJK IME composition safety, focus-scoped shortcuts,
// guard/notice feedback, and responsive compact footer controls.

import {
  cleanup,
  computed,
  effect,
  keymap,
  signal,
  Text,
  untracked,
  View,
  type InputRef,
} from "nsh";
import { Input } from "nsh/base";
import {
  Button,
  color,
  Icon,
  IconButton,
  shortcutLabel,
  StatusDot,
  tooltip,
  type ColorToken,
  type IconName,
} from "../../ui";
import { t } from "../../state/i18n";
import type {
  DeliveryGuardState,
  GuardReason,
  PaneSnapshot,
  QuickInputComposerProps,
  QuickInputNotice,
  SelectionRange,
} from "./types";

const RESIZE_HANDLE_HEIGHT = 6;
const FOOTER_HEIGHT = 32;
const BANNER_HEIGHT = 26;
const INPUT_VERTICAL_PADDING = 12;
const LINE_HEIGHT_ESTIMATE = 20;

function formatTargetLabel(pane: PaneSnapshot | null): {
  icon: IconName;
  text: string;
} {
  if (!pane) return { icon: "warning", text: t("ext.quickInput.noPane") };
  if (typeof pane.location === "object") {
    return {
      icon: "server",
      text: pane.location.Ssh.host + " · #" + pane.paneId,
    };
  }
  if (pane.location === "Unknown") {
    return {
      icon: "warning",
      text: "Unverified · #" + pane.paneId,
    };
  }
  const label = pane.name || pane.program || "Local";
  return {
    icon: "terminal",
    text: label + " · #" + pane.paneId,
  };
}

function guardDisplay(guard: DeliveryGuardState): {
  icon: IconName;
  tone: ColorToken;
  bgClass: string;
  textClass: string;
  message: string;
} | null {
  if (guard.isPasswordLocked) {
    return {
      icon: "warning",
      tone: "destructive",
      bgClass: "bg-destructive-bg",
      textClass: "text-destructive",
      message: t("ext.quickInput.passwordLocked"),
    };
  }
  if (guard.isDisconnected) {
    return {
      icon: "warning",
      tone: "status-blocked",
      bgClass: "bg-panel-field-alt",
      textClass: "text-status-blocked",
      message: disconnectMessage(guard.primaryReason),
    };
  }
  if (guard.needsConfirmation) {
    return {
      icon: "info",
      tone: "link",
      bgClass: "bg-button-tinted",
      textClass: "text-link",
      message: t("ext.quickInput.confirmQueueHint"),
    };
  }
  const reason = guard.primaryReason;
  if (
    reason == null ||
    reason === "empty-payload" ||
    reason === "editing-queue-item" ||
    reason === "queue-paused" ||
    reason === "delivery-in-flight" ||
    reason === "agent-not-ready"
  ) {
    return null;
  }
  return {
    icon: "warning",
    tone: "status-blocked",
    bgClass: "bg-panel-field-alt",
    textClass: "text-status-blocked",
    message: genericGuardMessage(reason),
  };
}

function disconnectMessage(reason: GuardReason | null): string {
  switch (reason) {
    case "pane-connecting":
      return "Pane is connecting — delivery paused";
    case "pane-reconnecting":
      return "Pane is reconnecting. Sending is paused.";
    case "pane-attention":
      return "Remote pane needs authentication";
    case "pane-session-gone":
      return "Remote session ended — draft preserved";
    case "server-disconnected":
      return "Session server disconnected — delivery paused";
    default:
      return "Pane disconnected — delivery paused";
  }
}

function genericGuardMessage(reason: GuardReason): string {
  switch (reason) {
    case "pane-exited":
      return "Terminal process exited — draft preserved";
    case "pane-readonly":
      return "Pane is read-only";
    case "pane-location-unknown":
      return "Pane target cannot be verified — auto-delivery paused";
    case "generation-mismatch":
    case "target-mismatch":
      return "Target identity changed — verify pane before sending";
    case "agent-not-foreground":
      return "Agent is no longer in foreground — queued message retained";
    case "payload-too-large":
      return "Message exceeds maximum size limit";
    case "payload-nul-byte":
      return "Message contains unsupported NUL byte";
    case "no-pane":
      return "No active terminal pane";
    default:
      return "Delivery currently blocked";
  }
}

function noticeTone(notice: QuickInputNotice): {
  icon: IconName;
  tone: ColorToken;
  textClass: string;
} {
  switch (notice.level) {
    case "error":
      return { icon: "errorCircle", tone: "status-error", textClass: "text-status-error" };
    case "warning":
      return { icon: "warning", tone: "status-blocked", textClass: "text-status-blocked" };
    case "success":
      return { icon: "doneCircle", tone: "status-done", textClass: "text-status-done" };
    default:
      return { icon: "info", tone: "fg-secondary", textClass: "text-fg-secondary" };
  }
}

export function QuickInputComposer(props: QuickInputComposerProps) {
  const owner = untracked(props.controller.activeTargetKey);
  let mounted = true;
  const current = () => mounted && owner === untracked(props.controller.activeTargetKey);
  let inputRef: InputRef | undefined;
  let dragState: { startY: number; startHeight: number; moved: boolean } | null = null;
  let lastHandleTapAt = 0;

  const composing = props.controller.composing;
  const imeDraft = signal("");
  const contentHeight = signal(LINE_HEIGHT_ESTIMATE);
  const selection = signal<SelectionRange>({ start: 0, end: 0 });
  const browsingDepth = signal(0);
  let suppressCaretNotify = false;
  let suppressCaretTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    mounted = false;
    props.controller.setComposing(false);
    if (suppressCaretTimer != null) clearTimeout(suppressCaretTimer);
  });

  const suppressNextCaretNotify = () => {
    suppressCaretNotify = true;
    if (suppressCaretTimer != null) clearTimeout(suppressCaretTimer);
    suppressCaretTimer = setTimeout(() => {
      suppressCaretNotify = false;
      suppressCaretTimer = null;
    }, 20);
  };

  // Reactive derived value: mirrors controller draftText except while IME holds marked text.
  const editorValue = computed(() =>
    composing() ? imeDraft() : props.controller.draftText(),
  );

  // Restore focus to native <Input> when controller marks composer focused & history is closed.
  effect(() => {
    const active =
      props.controller.enabled() &&
      props.controller.visible() &&
      props.controller.focused() &&
      !props.controller.historyOpen();
    if (!active) return;
    const timer = setTimeout(() => {
      if (
        untracked(props.controller.enabled) &&
        untracked(props.controller.visible) &&
        untracked(props.controller.focused) &&
        !untracked(props.controller.historyOpen)
      ) {
        inputRef?.focus();
      }
    }, 0);
    cleanup(() => clearTimeout(timer));
  });

  const isEditing = computed(() => props.controller.editingQueueItemId() != null);
  const guardBanner = computed(() => guardDisplay(props.controller.guardState()));
  const activeNotice = computed(() => {
    const notice = props.controller.notice();
    // The empty field and queue count already acknowledge these actions.
    if (guardBanner() || notice?.code === "sent" || notice?.code === "queued") return null;
    return notice;
  });

  const layoutMode = computed<"regular" | "compact" | "narrow">(() => {
    const w = props.containerWidth ?? 720;
    if (w < 340) return "narrow";
    if (w < 480) return "compact";
    return "regular";
  });

  const effectiveMaxHeight = computed(() => {
    const cfg = props.controller.config();
    return Math.max(48, Math.min(props.maxHeight, cfg.maxManualHeight));
  });

  const bannerHeight = computed(() => {
    let h = 0;
    if (guardBanner() || activeNotice()) h += BANNER_HEIGHT;
    if (isEditing()) h += BANNER_HEIGHT;
    return h;
  });

  const autoTargetHeight = computed(() => {
    const cfg = props.controller.config();
    const text = props.controller.draftText();
    const lines = Math.max(1, text.split("\n").length);
    const estimated = lines * LINE_HEIGHT_ESTIMATE;
    const bodyHeight = Math.max(contentHeight(), estimated);
    const chrome = RESIZE_HANDLE_HEIGHT + FOOTER_HEIGHT + INPUT_VERTICAL_PADDING + bannerHeight();
    const raw = bodyHeight + chrome;
    const maxAuto = Math.min(cfg.maxAutoHeight, effectiveMaxHeight());
    const minH = Math.min(cfg.minHeight, effectiveMaxHeight());
    return Math.round(Math.max(minH, Math.min(maxAuto, raw)));
  });

  const currentHeight = computed(() => {
    const cfg = props.controller.config();
    const minH = Math.min(cfg.minHeight, effectiveMaxHeight());
    if (props.controller.heightMode() === "manual") {
      return Math.round(Math.max(minH, Math.min(effectiveMaxHeight(), props.controller.manualHeight())));
    }
    return autoTargetHeight();
  });

  const commitIme = () => {
    if (untracked(composing)) {
      inputRef?.commitComposition();
      props.controller.setComposing(false);
    }
  };

  const clampManualHeight = (candidate: number): number => {
    const cfg = props.controller.config();
    const minH = Math.min(cfg.minHeight, effectiveMaxHeight());
    return Math.round(Math.max(minH, Math.min(effectiveMaxHeight(), candidate)));
  };

  const applyManualHeight = (candidate: number) => {
    const clamped = clampManualHeight(candidate);
    props.controller.setManualHeight(clamped);
    props.onResizeHeight?.(clamped);
  };

  const resetAutoHeight = () => {
    props.controller.resetAutoHeight();
    props.onResetHeight?.();
  };

  const hasNonEmptyDraft = computed(() => props.controller.draftText().trim().length > 0);
  const isDispatchingActive = computed(() => {
    const key = props.controller.activeTargetKey();
    return key != null && props.controller.dispatchingTargetKey() === key;
  });

  const canPrimaryAction = computed(() => {
    if (!hasNonEmptyDraft() || composing()) return false;
    if (isEditing()) return !isDispatchingActive();
    return props.controller.guardState().canSendManual && !isDispatchingActive();
  });

  const canSecondaryAction = computed(() => {
    if (!hasNonEmptyDraft() || composing()) return false;
    if (isEditing()) return !isDispatchingActive();
    return props.controller.guardState().canEnqueue;
  });

  const handlePrimarySubmit = async () => {
    if (!current() || untracked(composing)) return;
    browsingDepth.set(0);
    if (untracked(isEditing)) {
      const saved = props.controller.saveEditQueueItem({ moveToEnd: false });
      if (saved && untracked(props.controller.pinned) && untracked(props.controller.visible)) {
        inputRef?.focus();
      }
      return;
    }
    const result = await props.controller.sendNow();
    if (result.ok && current() && untracked(props.controller.focused) && untracked(props.controller.pinned) && untracked(props.controller.visible)) {
      inputRef?.focus();
    }
  };

  const handleSecondarySubmit = () => {
    if (!current() || untracked(composing)) return;
    browsingDepth.set(0);
    if (untracked(isEditing)) {
      const saved = props.controller.saveEditQueueItem({ moveToEnd: true });
      if (saved && untracked(props.controller.pinned) && untracked(props.controller.visible)) {
        inputRef?.focus();
      }
      return;
    }
    const queued = props.controller.enqueue();
    if (queued && untracked(props.controller.pinned) && untracked(props.controller.visible)) {
      inputRef?.focus();
    }
  };

  const handleEscape = () => {
    if (!current() || untracked(composing)) return;
    browsingDepth.set(0);
    if (untracked(isEditing)) {
      props.controller.cancelEditQueueItem();
      return;
    }
    props.controller.close({ restoreFocus: true, preserveDraft: true });
  };

  const handleInsertNewline = () => {
    if (!current() || untracked(composing)) return;
    if (inputRef) {
      inputRef.insertText("\n");
    } else {
      props.controller.insertTextIntoDraft("\n", untracked(selection));
    }
  };

  const handleHistoryArrow = (direction: "older" | "newer") => {
    if (untracked(composing) || untracked(isEditing)) return;
    const result = props.controller.browseHistoryArrow(
      direction,
      untracked(props.controller.draftText),
      { atBoundary: true, selection: untracked(selection) },
    );
    if (result.action === "restore" && result.text != null) {
      browsingDepth.update((d) => (direction === "older" ? d + 1 : Math.max(0, d - 1)));
      suppressNextCaretNotify();
      if (result.selection) {
        selection.set(result.selection);
        inputRef?.setSelection(result.selection.start, result.selection.end);
      }
    } else if (result.action === "unhandled" && direction === "newer") {
      browsingDepth.set(0);
    }
  };

  // Caret line-boundary checks so Up/Down recall history only at edges and never
  // block native vertical caret movement inside multiline drafts.
  const atTopBoundary = computed(() => {
    const sel = selection();
    if (sel.start !== sel.end) return false;
    const text = props.controller.draftText();
    return text.slice(0, sel.start).indexOf("\n") === -1;
  });

  const atBottomBoundary = computed(() => {
    const sel = selection();
    if (sel.start !== sel.end) return false;
    const text = props.controller.draftText();
    return text.slice(sel.end).indexOf("\n") === -1;
  });

  // Focus-scoped shortcuts: active ONLY while enabled, visible, focused,
  // history closed, and IME NOT composing. Torn down cleanly on any state exit.
  effect(() => {
    if (
      !props.controller.enabled() ||
      !props.controller.visible() ||
      !props.controller.focused() ||
      props.controller.historyOpen() ||
      composing()
    ) {
      return;
    }
    const cfg = props.controller.config();
    const editing = isEditing();
    const browsing = browsingDepth() > 0;
    const topEdge = atTopBoundary() || browsing;
    const bottomEdge = atBottomBoundary() || browsing;
    const offs: (() => void)[] = [];
    const bind = (key: string, fn: () => void, repeat = false) => {
      if (!key) return;
      try {
        offs.push(keymap.bind(key, fn, { when: "always", overFocused: true, repeat }));
      } catch {
        // Skip platform-reserved or malformed bindings safely.
      }
    };

    bind("mod+enter", () => void handlePrimarySubmit());
    bind(cfg.enqueueShortcut, () => handleSecondarySubmit());
    bind("escape", () => handleEscape());
    if (cfg.ctrlJNewline) {
      bind("ctrl+j", () => handleInsertNewline(), true);
    }
    if (!editing) {
      bind("ctrl+r", () => props.controller.toggleHistory());
      if (topEdge) bind("up", () => handleHistoryArrow("older"), true);
      if (bottomEdge) bind("down", () => handleHistoryArrow("newer"), true);
    }

    cleanup(() => {
      for (const off of offs) off();
    });
  });

  const targetMeta = computed(() => formatTargetLabel(props.controller.activePane()));
  const sendKey = () => props.controller.config().submitMode === "enter" ? "Enter" : shortcutLabel("mod+enter");
  const sendLabel = () => isEditing() ? t("common.save") : t("ext.quickInput.send");
  const queueHint = () => {
    const key = shortcutLabel(props.controller.config().enqueueShortcut);
    const label = isEditing() ? t("ext.quickInput.saveMoveToEnd") : t("ext.quickInput.queue");
    return key ? `${label} (${key})` : label;
  };

  const placeholderText = computed(() => {
    const cfg = props.controller.config();
    if (isEditing()) return t("ext.quickInput.placeholderEdit");
    if (cfg.submitMode === "enter") return t("ext.quickInput.placeholderEnter");
    if (layoutMode() === "narrow") return t("ext.quickInput.placeholderNarrow", { key: sendKey() ?? "" });
    return t("ext.quickInput.placeholder");
  });

  return (
    <View
      testID={props.testID ?? "quick-input-composer"}
      class="flex-col"
      style={{ height: currentHeight() }}
      onMouseMove={(e) => {
        if (!dragState) return;
        const y = e.pagePosition?.y;
        if (y == null) return;
        const dy = y - dragState.startY;
        if (Math.abs(dy) >= 2) dragState.moved = true;
        applyManualHeight(dragState.startHeight - dy);
      }}
      onMouseUp={() => {
        if (dragState?.moved) lastHandleTapAt = 0;
        dragState = null;
      }}
    >
      {/* Top-edge drag handle for manual height resize (double-click resets auto-grow) */}
      <View
        testID="quick-input-resize-handle"
        focusable={!props.controller.focused()}
        role="adjustable"
        accessibilityLabel="Resize Quick Input height"
        class="group items-center justify-center"
        style={{ height: RESIZE_HANDLE_HEIGHT, cursor: "row-resize" }}
        onPressDown={(e) => {
          const y = e.pagePosition?.y ?? e.position.y;
          dragState = { startY: y, startHeight: untracked(currentHeight), moved: false };
        }}
        onPress={(e) => {
          const clicks = e.clickCount || ((e as unknown as { clicks?: number }).clicks ?? 0);
          const now = Date.now();
          if (clicks >= 2 || (lastHandleTapAt > 0 && now - lastHandleTapAt <= 350)) {
            lastHandleTapAt = 0;
            dragState = null;
            resetAutoHeight();
          } else {
            lastHandleTapAt = now;
          }
        }}
        onPanStart={(e) => {
          if (!dragState) {
            dragState = { startY: e.origin.y, startHeight: untracked(currentHeight), moved: true };
          } else {
            dragState.moved = true;
          }
          lastHandleTapAt = 0;
        }}
        onPanEnd={(e) => {
          if (dragState && !e.cancelled) {
            applyManualHeight(dragState.startHeight - e.translation.y);
          }
          dragState = null;
          lastHandleTapAt = 0;
        }}
      >
        <View class="w-8 h-[2px] rounded-full bg-fg-secondary opacity-25 group-hover:opacity-75" />
      </View>

      {/* Editing queued item strip */}
      <If when={isEditing()}>
        <View
          testID="quick-input-editing-banner"
          class="h-[26px] px-2.5 flex-row items-center gap-1.5 bg-button-tinted border-b border-panel-separator"
        >
          <Icon name="pencil" size={11} tone="link" />
          <Text class="flex-1 line-clamp-1 text-[11px] font-medium text-link">
            {t("ext.quickInput.editingQueued")}
          </Text>
          <Button
            testID="quick-input-cancel-edit"
            variant="link"
            size="sm"
            label={t("common.cancel")}
            onPress={() => {
              commitIme();
              props.controller.cancelEditQueueItem();
            }}
          />
        </View>
      </If>

      {/* Guard banner (password lock, disconnect, restored confirmation, target errors) */}
      <If when={guardBanner()}>
        {(banner) => (
          <View
            testID="quick-input-guard-banner"
            class={`h-[26px] px-2.5 flex-row items-center gap-1.5 border-b border-panel-separator ${banner().bgClass}`}
          >
            <Icon name={banner().icon} size={12} tone={banner().tone} />
            <Text class={`flex-1 min-w-0 line-clamp-1 text-[11px] font-medium ${banner().textClass}`}>
              {banner().message}
            </Text>
          </View>
        )}
      </If>

      {/* Transient status notice (when no persistent guard banner occupies the strip) */}
      <If when={activeNotice()}>
        {(notice) => {
          const meta = () => noticeTone(notice());
          return (
            <View
              testID="quick-input-notice"
              class="h-[26px] px-2.5 flex-row items-center gap-1.5 border-b border-panel-separator"
            >
              <Icon name={meta().icon} size={12} tone={meta().tone} />
              <Text class={`flex-1 min-w-0 line-clamp-1 text-[11px] ${meta().textClass}`}>
                {notice().message}
              </Text>
              <IconButton
                testID="quick-input-notice-dismiss"
                variant="plain"
                icon="close"
                size={11}
                label="Dismiss Notice"
                onPress={() => props.controller.dismissNotice()}
              />
            </View>
          );
        }}
      </If>

      {/* Native multiline text editor */}
      <View class="flex-1 min-h-0 px-3 py-1.5">
        <Input
          ref={(r) => {
            inputRef = r;
          }}
          testID="quick-input-editor"
          accessibilityLabel="Quick Input Editor"
          multiline
          scrollbar={true}
          value={editorValue()}
          placeholder={placeholderText()}
          autoFocus={untracked(props.controller.focused)}
          autoCorrect={false}
          autoCapitalize="none"
          submitBehavior={
            props.controller.config().submitMode === "enter" ? "submit" : "newline"
          }
          class="flex-1 text-[13px] text-foreground placeholder:text-fg-placeholder"
          style={{
            backgroundColor: "transparent",
            borderWidth: 0,
            padding: 0,
            lineHeight: 20,
            caretColor: color("link"),
          }}
          onFocus={() => { if (current()) props.controller.setFocused(true); }}
          onBlur={() => {
            if (current() && !props.controller.historyOpen()) props.controller.setFocused(false);
          }}
          onChange={(e) => {
            if (!current()) return;
            suppressCaretNotify = false;
            browsingDepth.set(0);
            const value = e.value.replace(/\r\n/g, "\n");
            if (untracked(composing)) imeDraft.set(value);
            props.controller.setDraftText(value);
          }}
          onCompositionChange={(e) => {
            if (!current()) return;
            if (e.composing && !untracked(composing)) {
              imeDraft.set(untracked(props.controller.draftText));
            }
            props.controller.setComposing(e.composing);
          }}
          onContentSizeChange={(e) => {
            if (Number.isFinite(e.size.height) && e.size.height > 0) {
              contentHeight.set(Math.max(LINE_HEIGHT_ESTIMATE, Math.ceil(e.size.height)));
            }
          }}
          onSelectionChange={(e) => {
            if (!current()) return;
            selection.set({ start: e.start, end: e.end });
            if (suppressCaretNotify) return;
            browsingDepth.set(0);
            props.controller.notifyCaretMoved();
          }}
          onSubmit={() => {
            if (!current() || untracked(composing)) return;
            if (props.controller.config().submitMode === "enter") {
              void handlePrimarySubmit();
            }
          }}
        />
      </View>

      {/* Compact restrained action footer */}
      <View
        class="px-2 flex-row items-center gap-1"
        style={{ height: FOOTER_HEIGHT }}
      >
        {/* Leading target context + Pin + History + Reset height */}
        <View class="flex-1 min-w-0 flex-row items-center gap-1">
          <View
            testID="quick-input-target"
            accessibilityLabel={targetMeta().text}
            tooltip={tooltip(targetMeta().text)}
            class="flex-row items-center gap-1.5 min-w-0 shrink px-1"
          >
            <Icon name={targetMeta().icon} size={13}
              tone={props.controller.guardState().isDisconnected ? "status-blocked" : "fg-secondary"} />
            {layoutMode() === "regular" && props.controller.activePane() &&
              props.controller.activePane()!.activity !== "Idle" ? (
              <StatusDot activity={props.controller.activePane()!.activity} size={6} />
            ) : null}
            {layoutMode() !== "narrow" || (props.containerWidth ?? 0) >= 268 ? (
              <Text class="line-clamp-1 min-w-0 shrink text-[12px] font-medium text-foreground" style={{ textOverflow: "ellipsis-middle" }}>
                {targetMeta().text}
              </Text>
            ) : null}
          </View>

          {layoutMode() !== "narrow" ? (
            <View class="w-px h-3.5 bg-separator mx-0.5" />
          ) : null}

          <IconButton
            testID="quick-input-pin"
            variant="pane"
            icon="pin"
            size={13}
            active={props.controller.pinned()}
            pressed={props.controller.pinned()}
            label={props.controller.pinned() ? t("ext.quickInput.unpin") : t("ext.quickInput.pin")}
            onPress={() => props.controller.togglePin()}
          />

          <IconButton
            testID="quick-input-history-toggle"
            variant="pane"
            icon="history"
            size={13}
            active={props.controller.historyOpen()}
            pressed={props.controller.historyOpen()}
            disabled={isEditing()}
            label={t("ext.quickInput.history")}
            tooltip={t("ext.quickInput.historyTooltip")}
            onPress={() => props.controller.toggleHistory()}
          />

          {props.controller.heightMode() === "manual" ? (
            <IconButton
              testID="quick-input-reset-height"
              variant="pane"
              icon="resetKey"
              size={12}
              label={t("ext.quickInput.resetHeight")}
              onPress={resetAutoHeight}
            />
          ) : null}
        </View>

        {/* Trailing primary/secondary actions */}
        <View class="flex-row items-center gap-1">
          {layoutMode() === "regular" ? (
            <Button
              testID="quick-input-enqueue"
              variant="quiet"
              size="inline"
              icon="layers"
              label={isEditing() ? t("ext.quickInput.moveToEnd") : t("ext.quickInput.queue")}
              hintAlign="end" tooltip={queueHint()}
              disabled={!canSecondaryAction()}
              onPress={handleSecondarySubmit}
            />
          ) : (
            <IconButton
              testID="quick-input-enqueue"
              variant="pane"
              icon="layers"
              size={13}
              disabled={!canSecondaryAction()}
              label={isEditing() ? t("ext.quickInput.saveMoveToEnd") : t("ext.quickInput.enqueue")}
              hintAlign="end" tooltip={queueHint()}
              onPress={handleSecondarySubmit}
            />
          )}

          {layoutMode() === "narrow" ? (
            <IconButton
              testID="quick-input-send"
              variant="filled"
              icon="returnKey"
              size={13}
              active={canPrimaryAction()}
              disabled={!canPrimaryAction()}
              label={sendLabel()}
              hintAlign="end" tooltip={`${sendLabel()} (${sendKey()})`}
              onPress={() => void handlePrimarySubmit()}
            />
          ) : (
            <Button
              testID="quick-input-send"
              variant="primary"
              size="inline"
              label={sendLabel()}
              hintAlign="end" tooltip={`${sendLabel()} (${sendKey()})`}
              trailing={<Text class="text-[11px] font-medium text-primary-foreground opacity-85">{sendKey()}</Text>}
              disabled={!canPrimaryAction()}
              onPress={() => void handlePrimarySubmit()}
            />
          )}

          <IconButton
            testID="quick-input-close"
            variant="pane"
            icon="close"
            size={13}
            label={t("ext.quickInput.close")}
            hintAlign="end"
            onPress={() => {
              commitIme();
              props.controller.close({ restoreFocus: true, preserveDraft: true });
            }}
          />
        </View>
      </View>
    </View>
  );
}
