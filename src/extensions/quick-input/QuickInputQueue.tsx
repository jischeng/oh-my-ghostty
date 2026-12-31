// Compact FIFO queue drawer for OMG 1.x Quick Input.
// Displays queued/paused/blocked/dispatching items bound to the active pane,
// with reorder, inline edit, send-now, cancel, pause/resume, and post-restart
// confirmation controls. Reuses `src/ui/` primitives and theme tokens only.

import { computed, Scroll, Text, View, windowSize } from "nsh";
import { Button, color, colorTransition, glassOn, Icon, IconButton, middleTruncate } from "../../ui";
import { t } from "../../state/i18n";
import type { GuardReason, QueueItem, QuickInputQueueProps } from "./types";

function collapseSingleLine(text: string, maxChars: number): string {
  const flat = text.replace(/\r\n|\r|\n/g, " ↵ ").replace(/\s+/g, " ").trim();
  return middleTruncate(flat, maxChars);
}

function statusMeta(item: QueueItem, isEditing: boolean): {
  label: string | null;
  dotColor: () => string;
  textClass: string;
  pulse: boolean;
} {
  if (isEditing) {
    return {
      label: t("ext.quickInput.statusEditing"),
      dotColor: () => color("link"),
      textClass: "text-link",
      pulse: false,
    };
  }
  if (item.requiresConfirmation) {
    return {
      label: t("ext.quickInput.statusConfirm"),
      dotColor: () => color("status-blocked"),
      textClass: "text-status-blocked",
      pulse: false,
    };
  }
  switch (item.status) {
    case "dispatching":
      return {
        label: t("ext.quickInput.statusSending"),
        dotColor: () => color("status-working"),
        textClass: "text-status-working",
        pulse: true,
      };
    case "paused":
      return {
        label: t("ext.quickInput.statusPaused"),
        dotColor: () => color("status-blocked"),
        textClass: "text-status-blocked",
        pulse: false,
      };
    case "blocked":
      return {
        label: shortBlockLabel(item.blockReason),
        dotColor: () => color("status-error"),
        textClass: "text-status-error",
        pulse: false,
      };
    case "failed":
      return {
        label: t("ext.quickInput.statusFailed"),
        dotColor: () => color("status-error"),
        textClass: "text-status-error",
        pulse: false,
      };
    default:
      return {
        label: null,
        dotColor: () => color("fg-muted"),
        textClass: "text-fg-muted",
        pulse: false,
      };
  }
}

function shortBlockLabel(reason: GuardReason | null): string {
  switch (reason) {
    case "password-input":
      return t("ext.quickInput.statusPassword");
    case "post-restart-unconfirmed":
      return t("ext.quickInput.statusConfirm");
    case "pane-reconnecting":
    case "pane-connecting":
    case "pane-disconnected":
    case "server-disconnected":
    case "pane-session-gone":
      return t("ext.quickInput.statusOffline");
    case "agent-not-foreground":
      return t("ext.quickInput.statusNoAgent");
    default:
      return t("ext.quickInput.statusBlocked");
  }
}

export function QuickInputQueue(props: QuickInputQueueProps) {
  const needsConfirmation = computed(() => props.items.some((item) => item.requiresConfirmation));
  const automatic = computed(() => props.controller.autoDeliveryEnabled() &&
    props.controller.activePane()?.location === "Local" && !!props.items[0]?.boundAgentId &&
    props.items[0]?.boundAgentId === props.controller.activePane()?.agentSession?.agentId);
  const hasPaused = computed(() => props.items.some((item) => item.status === "paused"));
  const hasDispatching = computed(() => props.items.some((item) => item.status === "dispatching"));
  const firstPreview = computed(() => {
    const first = props.items[0];
    return first ? collapseSingleLine(first.text, 48) : "";
  });

  return (
    <If when={props.items.length > 0}>
      <View
        testID={props.testID ?? "quick-input-queue"}
        class="border-b border-panel-separator"
      >
        {/* Summary & bulk controls bar */}
        <View class="h-7 px-2 flex-row items-center gap-1.5">
          <View
            testID="quick-input-queue-toggle"
            focusable={!props.controller.focused()}
            role="button"
            accessibilityLabel={`Queue (${props.items.length})`}
            accessibilityState={{ expanded: props.expanded }}
            onPress={props.onToggleExpanded}
            class={`flex-1 min-w-0 h-6 px-1.5 rounded-(--radius-field) flex-row items-center gap-1.5 ${
              glassOn() ? "hover:bg-glass-hover active:bg-glass-pressed" : "hover:bg-panel-hover active:bg-toolbar-pressed"
            }`}
            style={colorTransition()}
          >
            <Icon name="layers" size={12} tone="fg-secondary" />
            <Text
              class="text-[11px] font-semibold text-foreground"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {t("ext.quickInput.queueCount", { count: props.items.length })}
            </Text>
            {!props.expanded && firstPreview() ? (
              <Text class="flex-1 min-w-0 line-clamp-1 text-[11px] text-fg-secondary">
                {firstPreview()}
              </Text>
            ) : (
              <View class="flex-1" />
            )}
            <Icon
              name={props.expanded ? "chevronDown" : "chevronUp"}
              size={11}
              tone="fg-muted"
            />
          </View>

          {needsConfirmation() ? (props.guardState.canSendManual ? (
            <Button
              testID="quick-input-queue-confirm"
              size="sm"
              variant="tinted"
              label={automatic() ? t("ext.quickInput.confirmResume") : t("ext.quickInput.confirmQueue")}
              onPress={() => props.controller.confirmRestoredQueue()}
            />
          ) : null) : !automatic() ? (
            <Text class="text-[11px] text-fg-secondary">{t("ext.quickInput.manual")}</Text>
          ) : hasPaused() ? (
            <Button
              testID="quick-input-queue-resume"
              size="sm"
              variant="tinted"
              label={t("ext.quickInput.resume")}
              onPress={() => props.controller.resumeQueue()}
            />
          ) : (
            <IconButton
              testID="quick-input-queue-pause"
              variant="pane"
              icon="stop"
              size={11}
              disabled={hasDispatching()}
              label={t("ext.quickInput.pauseQueue")}
              onPress={() => props.controller.pauseQueue()}
            />
          )}
        </View>

        {/* Expanded FIFO list */}
        <If when={props.expanded}>
          <Scroll
            testID="quick-input-queue-list"
            class="px-1.5 pb-1.5"
            style={{ maxHeight: Math.max(64, Math.min(164, Math.floor(windowSize().height * 0.25))) }}
          >
            <View class="gap-0.5">
              <Each of={props.items} key={(item) => item.id}>
                {(item, index) => {
                  const isEditing = () => props.editingItemId === item().id;
                  const isDispatching = () => item().status === "dispatching";
                  const isFirst = () => index() === 0;
                  const isLast = () => index() >= props.items.length - 1;
                  const isDispatchLockedUp = () =>
                    index() === 1 && props.items[0]?.status === "dispatching";
                  const meta = () => statusMeta(item(), isEditing());
                  const canSendNow = () =>
                    !isDispatching() &&
                    !isEditing() && !item().requiresConfirmation &&
                    props.guardState.canSendManual;

                  return (
                    <View
                      testID={`quick-input-queue-item-${index()}`}
                      class={`min-h-[28px] px-1.5 py-0.5 rounded-(--radius-field) flex-row items-center gap-1.5 ${
                        isEditing()
                          ? "bg-button-tinted"
                          : glassOn()
                            ? "hover:bg-glass-hover"
                            : "hover:bg-panel-hover"
                      }`}
                      style={colorTransition()}
                    >
                      <Text
                        class="w-5 text-[11px] font-mono text-fg-secondary"
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {`#${index() + 1}`}
                      </Text>

                      <View
                        class="w-1.5 h-1.5 rounded-full"
                        style={{
                          backgroundColor: meta().dotColor(),
                          animationName: meta().pulse ? "pulse" : undefined,
                          animationDuration: 1400,
                          animationIterationCount: "infinite",
                        }}
                      />

                      <Text class="flex-1 min-w-0 line-clamp-1 text-[12px] text-foreground">
                        {collapseSingleLine(item().text, 64)}
                      </Text>

                      {meta().label ? (
                        <Text class={`text-[11px] font-medium ${meta().textClass}`}>
                          {meta().label}
                        </Text>
                      ) : null}

                      <View class="flex-row items-center">
                        <If when={props.items.length > 1}>
                          <IconButton
                            testID={`quick-input-queue-up-${index()}`}
                            hintAlign="end"
                            variant="pane"
                            icon="arrowUp"
                            size={12}
                            disabled={isFirst() || isDispatching() || isDispatchLockedUp()}
                            label="Move Queue Item Up"
                            onPress={() => props.controller.moveQueueItem(item().id, "up")}
                          />
                          <IconButton
                            testID={`quick-input-queue-down-${index()}`}
                            hintAlign="end"
                            variant="pane"
                            icon="arrowDown"
                            size={12}
                            disabled={isLast() || isDispatching()}
                            label="Move Queue Item Down"
                            onPress={() => props.controller.moveQueueItem(item().id, "down")}
                          />
                        </If>
                        <IconButton
                          testID={`quick-input-queue-edit-${index()}`}
                          hintAlign="end"
                          variant="pane"
                          icon="pencil"
                          size={12}
                          active={isEditing()}
                          disabled={isDispatching()}
                          label="Edit Queue Item"
                          onPress={() => props.controller.startEditQueueItem(item().id)}
                        />
                        <IconButton
                          testID={`quick-input-queue-send-${index()}`}
                          hintAlign="end"
                          variant="pane"
                          icon="play"
                          size={12}
                          disabled={!canSendNow()}
                          label="Send Queue Item Now"
                          onPress={() => void props.controller.sendQueuedItemNow(item().id)}
                        />
                        <IconButton
                          testID={`quick-input-queue-cancel-${index()}`}
                          hintAlign="end"
                          variant="pane"
                          icon="close"
                          size={12}
                          disabled={isDispatching()}
                          label="Remove Queue Item"
                          onPress={() => props.controller.cancelQueueItem(item().id)}
                        />
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </Scroll>
        </If>
      </View>
    </If>
  );
}
