// Native Nex quick-action controls and status presentation helpers for
// OMG 1.x AI Rename. Built strictly from `src/ui` components and semantic
// `theme.json` tokens (zero raw hex colors, pure NSH signals).

import { signal, Text, View } from "nsh";
import { Badge, Button, Card, Icon, Row, Section, type IconName, type IconTone } from "../../../ui";
import type {
  AiRenameErrorCode,
  AiRenameRuntimeStatus,
  ManualRenameResult,
  RestoreAutoResult,
} from "../types";

export interface AiRenameActionFeedback {
  kind: "success" | "error" | "info";
  message: string;
}

export interface RuntimeStatusPresentation {
  icon: IconName;
  tone: IconTone;
  badgeLabel: string;
  badgeTone: "neutral" | "success" | "accent";
  title: string;
  detail: string;
}

function headlineForError(code: AiRenameErrorCode): string {
  switch (code) {
    case "auth_failed":
      return "API authentication failed";
    case "rate_limited":
      return "Provider rate limit reached";
    case "timeout":
      return "AI request timed out";
    case "invalid_endpoint":
      return "Invalid AI endpoint URL";
    case "network":
      return "Could not reach AI endpoint";
    case "empty_output":
      return "Model returned an empty title";
    case "truncated_output":
      return "Model output was truncated";
    case "malformed_response":
      return "Unexpected provider response";
    case "response_too_large":
      return "Provider response exceeded size limit";
    case "redirected":
      return "Provider endpoint redirected (blocked)";
    case "paused":
      return "Temporarily paused after errors";
    case "privacy_opt_in_required":
      return "External AI opt-in is off";
    case "unconfigured":
      return "AI provider not configured";
    case "cancelled":
      return "Title generation cancelled";
    default:
      return "AI Rename encountered an error";
  }
}

/** Maps reactive `AiRenameRuntimeStatus` to native `StatusCard` + `Badge` copy
 * and semantic theme tones. */
export function describeRuntimeStatus(status: AiRenameRuntimeStatus): RuntimeStatusPresentation {
  if (!status.enabled) {
    return {
      icon: "info",
      tone: "fg-muted",
      badgeLabel: "Disabled",
      badgeTone: "neutral",
      title: "AI Rename is disabled",
      detail: "Background naming and manual regeneration are paused.",
    };
  }

  if (status.circuit.state === "auth_blocked") {
    return {
      icon: "errorCircle",
      tone: "status-error",
      badgeLabel: "Auth Blocked",
      badgeTone: "neutral",
      title: "API authentication failed",
      detail:
        status.circuit.lastError?.message ??
        status.lastError?.message ??
        "Update your API key or endpoint settings to resume external AI requests.",
    };
  }

  if (status.circuit.state === "paused") {
    return {
      icon: "warning",
      tone: "status-blocked",
      badgeLabel: "Paused",
      badgeTone: "neutral",
      title: "Temporarily paused after errors",
      detail:
        status.circuit.lastError?.message ??
        status.lastError?.message ??
        "Automatic external AI requests are cooling down before retrying.",
    };
  }

  if (status.generatingCount > 0 || status.manualRenamingTabIds.length > 0) {
    const modelDetail = status.activeModel
      ? `Generating with ${status.activeProviderName ?? "AI Provider"} (${status.activeModel})…`
      : "Generating concise session title…";
    return {
      icon: "spinner",
      tone: "status-working",
      badgeLabel: "Generating",
      badgeTone: "accent",
      title: "Generating title…",
      detail: modelDetail,
    };
  }

  if (status.lastError && status.lastError.code !== "cancelled") {
    return {
      icon: "warning",
      tone: "status-error",
      badgeLabel: "Error",
      badgeTone: "neutral",
      title: headlineForError(status.lastError.code),
      detail: status.lastError.message,
    };
  }

  if (status.privacyOptInRequired) {
    return {
      icon: "info",
      tone: "status-blocked",
      badgeLabel: "Local Only",
      badgeTone: "neutral",
      title: "External AI opt-in is off",
      detail:
        "Provider is saved, but outbound requests stay blocked until you allow external AI requests. Using local fallback.",
    };
  }

  if (status.externalAiReady) {
    const provider = status.activeProviderName ?? "AI Provider";
    return {
      icon: "doneCircle",
      tone: "status-done",
      badgeLabel: "AI Ready",
      badgeTone: "success",
      title: `Ready with ${provider}`,
      detail: status.activeModel
        ? `Model: ${status.activeModel} · Redacted context only`
        : "Redacted context only",
    };
  }

  if (status.mode === "off") {
    return {
      icon: "info",
      tone: "fg-secondary",
      badgeLabel: "Manual Only",
      badgeTone: "neutral",
      title: "Background naming is off",
      detail: "Use Manual Regenerate when you want to generate a title on demand.",
    };
  }

  if (status.mode === "native") {
    return {
      icon: "sparkles",
      tone: "fg-secondary",
      badgeLabel: "Agent Only",
      badgeTone: "neutral",
      title: "Using agent native titles",
      detail: "Shows titles reported by coding agents without calling an external model.",
    };
  }

  return {
    icon: "sparkles",
    tone: "fg-secondary",
    badgeLabel: "Local Fallback",
    badgeTone: "neutral",
    title: "Using local fallback titles",
    detail: "Configure a provider and enable external AI opt-in below to summarize with an LLM.",
  };
}

export interface AiRenameActionsProps {
  /** Extension master enabled state accessor. */
  enabled: () => boolean;
  /** Reactive runtime status accessor. */
  status: () => AiRenameRuntimeStatus;
  /** Optional active tab display label accessor. */
  currentTabLabel?: () => string | null;
  /** Whether the current tab has a manual title lock eligible for unlock/restore. */
  isCurrentTabLocked?: () => boolean;
  canRegenerate?: () => boolean;
  /** Manually regenerate the current tab/session title. */
  onRegenerateCurrent: () => Promise<ManualRenameResult>;
  /** Clear manual override / lock and restore automatic naming on the current tab. */
  onRestoreAutoCurrent: () => Promise<RestoreAutoResult>;
  /** Optional section title (default `"Quick Actions"`). */
  sectionTitle?: string;
  /** Omit the outer `Section` wrapper when embedding inline. */
  compact?: boolean;
}

function feedbackTextClass(kind: AiRenameActionFeedback["kind"]): string {
  if (kind === "success") return "text-success";
  if (kind === "error") return "text-status-error";
  return "text-fg-secondary";
}

function feedbackIcon(kind: AiRenameActionFeedback["kind"]): { name: IconName; tone: IconTone } {
  if (kind === "success") return { name: "doneCircle", tone: "status-done" };
  if (kind === "error") return { name: "errorCircle", tone: "status-error" };
  return { name: "info", tone: "fg-secondary" };
}

export function AiRenameActions(props: AiRenameActionsProps) {
  const regenerating = signal(false);
  const restoring = signal(false);
  const feedback = signal<AiRenameActionFeedback | null>(null);

  const busy = () => regenerating() || restoring();
  const canRegenerate = () =>
    props.enabled() && !busy() && !props.isCurrentTabLocked?.() &&
    (props.canRegenerate?.() ?? true) && props.status().manualRenamingTabIds.length === 0;
  const locked = () => (props.isCurrentTabLocked ? props.isCurrentTabLocked() : true);
  const canRestore = () => props.enabled() && !busy() && locked();

  const handleRegenerate = async () => {
    if (!canRegenerate()) return;
    regenerating.set(true);
    feedback.set(null);
    try {
      const result = await props.onRegenerateCurrent();
      if (result.ok && result.title) {
        feedback.set({ kind: "success", message: `Renamed to “${result.title}”.` });
      } else {
        const detail =
          result.error ??
          (result.outcome ? `Could not regenerate title (${result.outcome}).` : "Could not regenerate title.");
        feedback.set({ kind: "error", message: detail });
      }
    } catch (err) {
      feedback.set({ kind: "error", message: String((err as Error)?.message ?? err) });
    } finally {
      regenerating.set(false);
    }
  };

  const handleRestore = async () => {
    if (!canRestore()) return;
    restoring.set(true);
    feedback.set(null);
    try {
      const result = await props.onRestoreAutoCurrent();
      if (result.ok) {
        feedback.set({
          kind: "success",
          message: result.triggeredRegenerate
            ? "Automatic naming restored and refreshed."
            : "Automatic naming restored.",
        });
      } else {
        feedback.set({ kind: "info", message: "Current tab already uses automatic naming." });
      }
    } catch (err) {
      feedback.set({ kind: "error", message: String((err as Error)?.message ?? err) });
    } finally {
      restoring.set(false);
    }
  };

  const tabBadge = () => {
    if (!props.enabled()) return { label: "Disabled", tone: "neutral" as const };
    if (props.isCurrentTabLocked?.()) return { label: "Manual Lock", tone: "accent" as const };
    return { label: "Auto", tone: "success" as const };
  };

  const content = (
    <View testID="ai-rename-actions">
      <Card>
        {props.currentTabLabel ? (
          <Row
            first
            testID="ai-rename-current-tab-row"
            label="Current tab"
            description={props.currentTabLabel() ?? "No active tab"}
            control={
              <View testID="ai-rename-tab-lock-badge">
                <Badge label={tabBadge().label} tone={tabBadge().tone} />
              </View>
            }
          />
        ) : null}
        <Row
          first={!props.currentTabLabel}
          disabled={!canRegenerate()}
          label="Regenerate current title"
          description="Requires an agent-reported title and an enabled provider."
          control={
            <Button
              testID="ai-rename-action-regenerate"
              variant="primary"
              icon={regenerating() ? "spinner" : "sparkles"}
              label={regenerating() ? "Regenerating…" : "Regenerate Title"}
              disabled={!canRegenerate()}
              onPress={() => void handleRegenerate()}
            />
          }
        />
        <Row
          disabled={!props.enabled() || !locked()}
          label="Restore automatic naming"
          description="Clears the tab name, or the focused pane name if the tab is unnamed."
          control={
            <Button
              testID="ai-rename-action-restore-auto"
              variant="secondary"
              icon="resetKey"
              label={restoring() ? "Restoring…" : "Restore Auto-Naming"}
              disabled={!canRestore()}
              onPress={() => void handleRestore()}
            />
          }
        />
        {feedback() ? (
          <View>
            <View class="h-px bg-separator" />
            <View testID="ai-rename-action-feedback" class="flex-row items-center gap-2 py-2.5">
              <Icon name={feedbackIcon(feedback()!.kind).name} size={14} tone={feedbackIcon(feedback()!.kind).tone} />
              <Text class={`flex-1 text-[12px] ${feedbackTextClass(feedback()!.kind)}`}>{feedback()!.message}</Text>
            </View>
          </View>
        ) : null}
      </Card>
    </View>
  );

  if (props.compact) return content;

  return (
    <Section
      title={props.sectionTitle ?? "Quick Actions"}
      footnote="Only Restore Auto-Naming clears a manual name."
    >
      {content}
    </Section>
  );
}
