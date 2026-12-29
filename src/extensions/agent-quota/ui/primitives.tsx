// Token-only native NSH UI primitives for the OMG 1.x Agent Quota views.
//
// Rules:
// - Strictly theme.json semantic tokens + src/ui helpers (ZERO raw hex colors).
// - Never destructure `props` at the top of component bodies (NSH reactivity).
// - Tabular digits on every percentage, countdown, credit, and timestamp.
// - Fixed-box refresh slot so idle <-> refreshing <-> hidden never shifts layout.

import { Text, View, type FontVariantName } from "nsh";
import { Tooltip } from "nsh/base";
import {
  Button,
  color,
  colorTransition,
  Icon,
  IconButton,
  middleTruncate,
  ProgramGlyph,
  translucent,
  type ColorToken,
  type IconTone,
  type ProgramKind,
} from "../../../ui";
import {
  clampPercent,
  formatClockTime,
  formatRelativeAge,
  formatRemainingPercent,
  formatResetCountdown,
  hasWindowRolledOver,
  isFiniteNumber,
  providerDisplayName,
} from "../format";
import type {
  AgentQuotaProviderId,
  AgentQuotaSnapshot,
  AgentQuotaTone,
  AgentQuotaWindow,
  QuotaProvenance,
} from "../types";

export const TABULAR_NUMS_STYLE: { fontVariant: FontVariantName[] } = {
  fontVariant: ["tabular-nums"],
};

export const FIXED_REFRESH_SLOT_SIZE = 24;

export function toneColorToken(tone: AgentQuotaTone): ColorToken {
  switch (tone) {
    case "healthy":
      return "status-done";
    case "warning":
      return "status-blocked";
    case "danger":
      return "status-error";
    case "neutral":
    default:
      return "fg-muted";
  }
}

export function toneTextClass(tone: AgentQuotaTone): string {
  switch (tone) {
    case "healthy":
      return "text-status-done";
    case "warning":
      return "text-status-blocked";
    case "danger":
      return "text-status-error";
    case "neutral":
    default:
      return "text-fg-muted";
  }
}

export function providerProgramKind(provider: AgentQuotaProviderId): ProgramKind | null {
  switch (provider) {
    case "codex":
      return "codex";
    case "claude":
      return "claude";
    case "antigravity":
      return "antigravity";
    default:
      return null;
  }
}

/** Token-styled tooltip bubble for Views and Texts (never bare strings). */
export function quotaTooltip(text: string | null | undefined) {
  if (!text) return undefined;
  return (
    <Tooltip class="rounded-[6px] border border-panel-border bg-panel px-2 py-1">
      <Text class="text-[11px] text-popover-foreground">{text}</Text>
    </Tooltip>
  );
}

export function shouldHideRefreshAction(snapshot: Pick<AgentQuotaSnapshot, "availability">): boolean {
  return (
    snapshot.availability === "awaiting_manual_trigger" ||
    snapshot.availability === "claude_status_line_not_enabled"
  );
}

export function formatRefreshTooltip(
  snapshot: Pick<AgentQuotaSnapshot, "provider" | "lastSuccessAt" | "fetchedAt">,
  nowMs: number,
): string {
  const name = providerDisplayName(snapshot.provider);
  const ts = snapshot.lastSuccessAt ?? snapshot.fetchedAt;
  const rel = formatRelativeAge(ts, nowMs);
  const clock = formatClockTime(ts);
  if (rel && clock) {
    return `Refresh ${name} quota · Updated ${rel} (${clock})`;
  }
  if (rel) {
    return `Refresh ${name} quota · Updated ${rel}`;
  }
  return `Refresh ${name} quota`;
}

export function formatSourceCaption(source: AgentQuotaSnapshot["source"]): string | null {
  switch (source) {
    case "cli":
      return "CLI";
    case "local_transcript":
      return "transcript";
    case "status_line":
      return "statusLine";
    case "omg_seed":
      return "seed";
    case "mock":
      return "fixture";
    default:
      return null;
  }
}

/** Monochrome provider mark reusing src/ui's ProgramGlyph for built-in agents. */
export interface QuotaProviderMarkProps {
  provider: AgentQuotaProviderId;
  size?: number;
}

export function QuotaProviderMark(props: QuotaProviderMarkProps) {
  const size = () => props.size ?? 14;
  const kind = () => providerProgramKind(props.provider);
  return (
    <View
      class="items-center justify-center shrink-0"
      style={{ width: size(), height: size(), flexShrink: 0 }}
    >
      <If
        when={kind()}
        else={<Icon name="sparkles" size={size()} tone="foreground" />}
      >
        {(k) => <ProgramGlyph kind={k()} size={size()} />}
      </If>
    </View>
  );
}

/** Semantic status dot using theme.json status tokens. */
export interface QuotaToneDotProps {
  tone: AgentQuotaTone;
  size?: number;
  pulse?: boolean;
  label?: string;
  testID?: string;
}

export function QuotaToneDot(props: QuotaToneDotProps) {
  const s = () => props.size ?? 7;
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.label}
      class="rounded-full shrink-0"
      style={{
        width: s(),
        height: s(),
        flexShrink: 0,
        backgroundColor: color(toneColorToken(props.tone)),
        animationName: props.pulse ? "pulse" : undefined,
        animationDuration: props.pulse ? 1400 : undefined,
        animationIterationCount: props.pulse ? "infinite" : undefined,
      }}
    />
  );
}

/** Remaining-quota bar filled left-to-right with minimum visible fill for >0%. */
export interface QuotaBarProps {
  remainingPercent?: number;
  tone: AgentQuotaTone;
  isEnabled?: boolean;
  height?: number;
  label?: string;
  testID?: string;
}

export function QuotaBar(props: QuotaBarProps) {
  const height = () => props.height ?? 4;
  const enabled = () => props.isEnabled !== false;
  const clamped = () =>
    enabled() && isFiniteNumber(props.remainingPercent)
      ? clampPercent(props.remainingPercent)
      : 0;
  const hasVisibleFill = () => enabled() && isFiniteNumber(props.remainingPercent) && clamped() > 0;

  return (
    <View
      testID={props.testID}
      role="progressbar"
      accessibilityLabel={props.label ?? "Remaining quota"}
      accessibilityValue={
        enabled() && isFiniteNumber(props.remainingPercent)
          ? { min: 0, max: 100, now: Math.round(clamped()), text: formatRemainingPercent(clamped()) }
          : { text: enabled() ? "Unknown" : "Off" }
      }
      class="w-full rounded-full overflow-hidden"
      style={{
        height: height(),
        backgroundColor: translucent(color("fg-muted"), 0.18),
      }}
    >
      <View
        class="h-full rounded-full"
        style={{
          width: hasVisibleFill() ? `${clamped()}%` : 0,
          minWidth: hasVisibleFill() ? 4 : 0,
          backgroundColor: color(toneColorToken(props.tone)),
          ...colorTransition(),
        }}
      />
    </View>
  );
}

/** Low-noise provenance indicator clearly separating live, cached, and mock data. */
export interface QuotaProvenanceBadgeProps {
  provenance: QuotaProvenance;
  stale?: boolean;
  compact?: boolean;
  testID?: string;
}

export function QuotaProvenanceBadge(props: QuotaProvenanceBadgeProps) {
  const label = () => {
    if (props.provenance === "mock") return "Mock";
    if (props.provenance === "live") return props.stale ? "Stale" : "Live";
    return props.stale ? (props.compact ? "Stale" : "Cached · Stale") : "Cached";
  };

  const accentToken = (): ColorToken => {
    if (props.provenance === "mock") return "chart-5";
    if (props.stale) return "status-blocked";
    if (props.provenance === "live") return "status-done";
    return "fg-secondary";
  };

  const bgAlpha = () => {
    if (props.provenance === "mock") return 0.14;
    if (props.stale) return 0.14;
    if (props.provenance === "live") return 0.12;
    return 0.1;
  };

  const borderAlpha = () => {
    if (props.provenance === "mock") return 0.32;
    if (props.stale) return 0.3;
    if (props.provenance === "live") return 0.28;
    return 0.22;
  };

  const textClass = () => {
    if (props.provenance === "mock") return "text-chart-5";
    if (props.stale) return "text-status-blocked";
    if (props.provenance === "live") return "text-status-done";
    return "text-fg-secondary";
  };

  const tooltipText = () => {
    if (props.provenance === "mock") return "Simulated mock fixture data — not live usage";
    if (props.provenance === "live" && !props.stale) return "Live quota fetched from provider";
    if (props.stale) return "Cached quota past freshness TTL — refresh to update";
    return "Cached quota snapshot";
  };

  return (
    <View
      testID={props.testID}
      accessibilityLabel={`Provenance: ${label()}`}
      tooltip={quotaTooltip(tooltipText())}
      class="flex-row items-center gap-1 rounded-[5px] border px-1.5 shrink-0"
      style={{
        height: 18,
        flexShrink: 0,
        backgroundColor: translucent(color(accentToken()), bgAlpha()),
        borderColor: translucent(color(accentToken()), borderAlpha()),
      }}
    >
      <If when={props.provenance === "live" && !props.stale}>
        <View
          class="rounded-full shrink-0"
          style={{
            width: 5,
            height: 5,
            flexShrink: 0,
            backgroundColor: color("status-done"),
          }}
        />
      </If>
      <Text
        class={`text-[10px] font-medium ${textClass()}`}
        style={{ numberOfLines: 1 }}
      >
        {label()}
      </Text>
    </View>
  );
}

/**
 * Fixed 24x24 refresh slot so idle, refreshing, and hidden states always occupy
 * identical bounding geometry (zero layout shift).
 */
export interface QuotaFixedRefreshSlotProps {
  isRefreshing?: boolean;
  hidden?: boolean;
  disabled?: boolean;
  label: string;
  onPress?: () => void;
  testID?: string;
  buttonTestID?: string;
}

export function QuotaFixedRefreshSlot(props: QuotaFixedRefreshSlotProps) {
  return (
    <View
      testID={props.testID}
      class="items-center justify-center shrink-0"
      style={{
        width: FIXED_REFRESH_SLOT_SIZE,
        height: FIXED_REFRESH_SLOT_SIZE,
        flexShrink: 0,
      }}
    >
      <If when={!props.hidden}>
        <If
          when={props.isRefreshing}
          else={
            <IconButton
              testID={props.buttonTestID ?? (props.testID ? `${props.testID}-btn` : undefined)}
              variant="pane"
              icon="refresh"
              size={13}
              label={props.label}
              disabled={props.disabled || !props.onPress}
              onPress={props.onPress}
            />
          }
        >
          <View
            testID={props.testID ? `${props.testID}-spinner` : undefined}
            role="status"
            accessibilityLabel={`Refreshing: ${props.label}`}
            accessibilityState={{ busy: true }}
            class="items-center justify-center"
            style={{
              width: FIXED_REFRESH_SLOT_SIZE,
              height: FIXED_REFRESH_SLOT_SIZE,
            }}
          >
            <View
              style={{
                width: 13,
                height: 13,
                animationName: "spin",
                animationDuration: 900,
                animationTimingFunction: "linear",
                animationIterationCount: "infinite",
              }}
            >
              <Icon name="spinner" size={13} tone="status-working" />
            </View>
          </View>
        </If>
      </If>
    </View>
  );
}

/** Compact inline status, setup, disconnect, or non-destructive warning hint. */
export interface QuotaStatusHintProps {
  tone: "neutral" | "warning" | "danger" | "info";
  icon?: "info" | "warning" | "errorCircle" | "plug" | "refresh";
  title?: string;
  message: string;
  detailMono?: string;
  actionLabel?: string;
  actionDisabled?: boolean;
  onAction?: () => void;
  testID?: string;
  actionTestID?: string;
}

export function QuotaStatusHint(props: QuotaStatusHintProps) {
  const accentToken = (): ColorToken => {
    switch (props.tone) {
      case "danger":
        return "status-error";
      case "warning":
        return "status-blocked";
      case "info":
        return "status-working";
      case "neutral":
      default:
        return "fg-muted";
    }
  };

  const iconTone = (): IconTone => accentToken();

  const iconName = () => {
    if (props.icon) return props.icon;
    switch (props.tone) {
      case "danger":
        return "errorCircle";
      case "warning":
        return "warning";
      case "info":
      case "neutral":
      default:
        return "info";
    }
  };

  return (
    <View
      testID={props.testID}
      class="w-full min-w-0 gap-1.5 rounded-[6px] px-2 py-1.5"
      style={{
        borderLeftWidth: 2,
        borderLeftColor: color(accentToken()),
        backgroundColor: translucent(color(accentToken()), 0.08),
      }}
    >
      <View class="flex-row items-start gap-1.5 min-w-0">
        <View class="pt-[2px] shrink-0" style={{ flexShrink: 0 }}>
          <Icon name={iconName()} size={12} tone={iconTone()} />
        </View>
        <View class="flex-1 min-w-0 gap-0.5" style={{ flexShrink: 1, minWidth: 0 }}>
          <If when={props.title}>
            {(t) => (
              <Text class="text-[12px] font-medium text-foreground">
                {t()}
              </Text>
            )}
          </If>
          <Text class="text-[11px] text-fg-secondary">{props.message}</Text>
          <If when={props.detailMono}>
            {(cmd) => (
              <Text
                class="w-full font-mono text-[10px] text-fg-muted"
                style={{
                  flexShrink: 1,
                  minWidth: 0,
                  numberOfLines: 1,
                  textOverflow: "ellipsis-middle",
                }}
                tooltip={quotaTooltip(cmd())}
              >
                {middleTruncate(cmd(), 36)}
              </Text>
            )}
          </If>
        </View>
      </View>
      <If when={props.actionLabel && props.onAction}>
        <View class="flex-row items-center pt-0.5">
          <Button
            testID={props.actionTestID}
            label={props.actionLabel!}
            variant="tinted"
            size="sm"
            icon="refresh"
            disabled={props.actionDisabled}
            onPress={props.onAction}
          />
        </View>
      </If>
    </View>
  );
}

/** Passive read-only state body when snapshot has no active quota windows. */
export interface QuotaUnavailableBodyProps {
  snapshot: AgentQuotaSnapshot;
  isRefreshing?: boolean;
  onRefresh?: () => void;
  testIDPrefix?: string;
}

export function QuotaUnavailableBody(props: QuotaUnavailableBodyProps) {
  const prefix = () => props.testIDPrefix ?? "quota";

  const claudeHint = () => {
    const state = props.snapshot.claudeStatusLineState ?? "absent";
    if (state === "foreign") {
      return {
        title: "Claude statusLine uses another command",
        message:
          "Read-only check: OMG will not overwrite your ~/.claude/settings.json. Chain a passive quota recorder manually to surface Claude usage here.",
        detailMono: props.snapshot.claudeForeignCommand,
      };
    }
    if (state === "unreadable") {
      return {
        title: "Claude settings.json is unreadable",
        message:
          "Read-only check: fix JSON syntax in ~/.claude/settings.json manually so OMG can detect passive Claude statusLine usage.",
        detailMono: undefined,
      };
    }
    if (state === "installed") {
      return {
        title: "Waiting for Claude statusLine",
        message:
          "Passive statusLine recorder is detected. Run a turn in Claude Code to populate claude-usage.json.",
        detailMono: undefined,
      };
    }
    return {
      title: "Claude statusLine not enabled",
      message:
        "Read-only check: configure a passive statusLine command in ~/.claude/settings.json manually to report Claude quota without API calls.",
      detailMono: undefined,
    };
  };

  const disconnectedHint = () => {
    const host = props.snapshot.hostLabel ? `@${props.snapshot.hostLabel}` : "remote host";
    return (
      props.snapshot.reason ??
      `SSH session to ${host} is offline. Reconnect to check remote quota; local Mac quota is never substituted.`
    );
  };

  return (
    <View class="w-full min-w-0">
      <If when={props.snapshot.availability === "awaiting_manual_trigger"}>
        <QuotaStatusHint
          testID={`${prefix()}-manual-trigger-hint`}
          tone="info"
          icon="info"
          title="Manual quota check"
          message="Runs agy usage only when triggered. Click Check Quota to fetch current limits."
          actionLabel={props.isRefreshing ? "Checking…" : "Check Quota"}
          actionDisabled={props.isRefreshing}
          onAction={props.onRefresh}
          actionTestID={`${prefix()}-manual-check-btn`}
        />
      </If>
      <If when={props.snapshot.availability === "claude_status_line_not_enabled"}>
        <QuotaStatusHint
          testID={`${prefix()}-claude-statusline-hint`}
          tone={props.snapshot.claudeStatusLineState === "unreadable" ? "warning" : "neutral"}
          icon={props.snapshot.claudeStatusLineState === "unreadable" ? "warning" : "info"}
          title={claudeHint().title}
          message={claudeHint().message}
          detailMono={claudeHint().detailMono}
        />
      </If>
      <If when={props.snapshot.availability === "disconnected"}>
        <QuotaStatusHint
          testID={`${prefix()}-disconnected-hint`}
          tone="warning"
          icon="plug"
          title={
            props.snapshot.hostLabel
              ? `Disconnected · @${middleTruncate(props.snapshot.hostLabel, 24)}`
              : "Remote disconnected"
          }
          message={disconnectedHint()}
        />
      </If>
      <If when={props.snapshot.availability === "unavailable"}>
        <If
          when={props.isRefreshing}
          else={
            <QuotaStatusHint
              testID={`${prefix()}-unavailable-hint`}
              tone="neutral"
              icon="info"
              title="Quota unavailable"
              message={props.snapshot.reason ?? "No quota data reported for this provider."}
              actionLabel={props.onRefresh ? "Retry" : undefined}
              onAction={props.onRefresh}
              actionTestID={`${prefix()}-retry-btn`}
            />
          }
        >
          <View
            testID={`${prefix()}-checking-state`}
            class="flex-row items-center gap-2 py-1 min-w-0"
          >
            <View
              style={{
                width: 12,
                height: 12,
                flexShrink: 0,
                animationName: "spin",
                animationDuration: 900,
                animationTimingFunction: "linear",
                animationIterationCount: "infinite",
              }}
            >
              <Icon name="spinner" size={12} tone="status-working" />
            </View>
            <Text class="text-[12px] text-fg-secondary">Checking quota…</Text>
          </View>
        </If>
      </If>
      <If when={props.snapshot.availability === "error"}>
        <QuotaStatusHint
          testID={`${prefix()}-error-hint`}
          tone="danger"
          icon="errorCircle"
          title="Quota check failed"
          message={props.snapshot.reason ?? "Unable to read quota from provider."}
          actionLabel={props.onRefresh ? "Retry" : undefined}
          actionDisabled={props.isRefreshing}
          onAction={props.onRefresh}
          actionTestID={`${prefix()}-retry-btn`}
        />
      </If>
    </View>
  );
}

/** Single quota window row with responsive narrow stacking and tabular numerals. */
export interface QuotaWindowRowProps {
  window: AgentQuotaWindow;
  nowMs: number;
  narrow?: boolean;
  testID?: string;
}

export function QuotaWindowRow(props: QuotaWindowRowProps) {
  const countdown = () =>
    props.window.isEnabled
      ? formatResetCountdown(props.window.resetsAt, props.nowMs)
      : null;

  const rolledOver = () => hasWindowRolledOver(props.window, props.nowMs);

  const usageLabel = () => {
    if (!props.window.isEnabled) return "Off";
    if (!isFiniteNumber(props.window.remainingPercent)) return "—";
    return formatRemainingPercent(props.window.remainingPercent);
  };

  const resetTooltip = () => {
    const cd = countdown();
    if (cd) return `Resets in ${cd}`;
    if (rolledOver()) return "Reset window elapsed — refresh to update";
    return undefined;
  };

  return (
    <View testID={props.testID} class="w-full min-w-0 gap-1">
      <If
        when={props.narrow}
        else={
          <View class="flex-row items-baseline justify-between gap-2 min-w-0">
            <Text
              testID={props.testID ? `${props.testID}-label` : undefined}
              class="flex-1 text-[12px] text-foreground"
              style={{
                flexShrink: 1,
                minWidth: 0,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
              tooltip={quotaTooltip(props.window.label)}
            >
              {props.window.label}
            </Text>
            <View class="flex-row items-baseline gap-1.5 shrink-0" style={{ flexShrink: 0 }}>
              <Text
                testID={props.testID ? `${props.testID}-usage` : undefined}
                class={`text-[12px] font-medium ${toneTextClass(props.window.tone)}`}
                style={{ ...TABULAR_NUMS_STYLE, numberOfLines: 1 }}
              >
                {usageLabel()}
              </Text>
              <If when={countdown()}>
                {(cd) => (
                  <Text
                    testID={props.testID ? `${props.testID}-countdown` : undefined}
                    class="text-[11px] text-fg-muted"
                    style={{ ...TABULAR_NUMS_STYLE, numberOfLines: 1 }}
                    tooltip={quotaTooltip(resetTooltip())}
                  >
                    {`· ${cd()}`}
                  </Text>
                )}
              </If>
            </View>
          </View>
        }
      >
        <View class="w-full min-w-0 gap-0.5">
          <Text
            testID={props.testID ? `${props.testID}-label` : undefined}
            class="w-full text-[12px] text-foreground"
            style={{
              flexShrink: 1,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
            tooltip={quotaTooltip(props.window.label)}
          >
            {props.window.label}
          </Text>
          <View class="flex-row items-baseline justify-between gap-2 min-w-0">
            <Text
              testID={props.testID ? `${props.testID}-usage` : undefined}
              class={`text-[11px] font-medium shrink-0 ${toneTextClass(props.window.tone)}`}
              style={{ ...TABULAR_NUMS_STYLE, flexShrink: 0, numberOfLines: 1 }}
            >
              {usageLabel()}
            </Text>
            <If when={countdown()}>
              {(cd) => (
                <Text
                  testID={props.testID ? `${props.testID}-countdown` : undefined}
                  class="text-[11px] text-fg-muted shrink-0"
                  style={{ ...TABULAR_NUMS_STYLE, flexShrink: 0, numberOfLines: 1 }}
                  tooltip={quotaTooltip(resetTooltip())}
                >
                  {cd()}
                </Text>
              )}
            </If>
          </View>
        </View>
      </If>
      <QuotaBar
        testID={props.testID ? `${props.testID}-bar` : undefined}
        remainingPercent={props.window.remainingPercent}
        tone={props.window.tone}
        isEnabled={props.window.isEnabled}
        label={`${props.window.label}: ${usageLabel()}`}
      />
    </View>
  );
}

/** Optional read-only extras rows (Codex credits & reset card count). */
export interface QuotaExtrasRowsProps {
  snapshot: AgentQuotaSnapshot;
  testIDPrefix?: string;
}

export function QuotaExtrasRows(props: QuotaExtrasRowsProps) {
  const hasCredits = () => !!props.snapshot.credits;
  const hasResetCards = () =>
    isFiniteNumber(props.snapshot.resetCreditsCount) && props.snapshot.resetCreditsCount > 0;
  const prefix = () => props.testIDPrefix ?? "quota";

  return (
    <If when={hasCredits() || hasResetCards()}>
      <View class="w-full min-w-0 gap-1 pt-1">
        <View class="h-px bg-separator mb-0.5" />
        <If when={props.snapshot.credits}>
          {(credits) => (
            <View
              testID={`${prefix()}-credits-row`}
              class="flex-row items-baseline justify-between gap-2 min-w-0"
            >
              <Text
                class="flex-1 text-[11px] text-fg-secondary"
                style={{ flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}
              >
                {credits().label}
              </Text>
              <Text
                class="font-mono text-[11px] font-medium text-foreground shrink-0"
                style={{ ...TABULAR_NUMS_STYLE, flexShrink: 0, numberOfLines: 1 }}
              >
                {credits().value}
              </Text>
            </View>
          )}
        </If>
        <If when={hasResetCards()}>
          <View
            testID={`${prefix()}-reset-cards-row`}
            class="flex-row items-baseline justify-between gap-2 min-w-0"
          >
            <Text
              class="flex-1 text-[11px] text-fg-secondary"
              style={{ flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}
            >
              Reset Cards
            </Text>
            <Text
              class="text-[11px] font-medium text-foreground shrink-0"
              style={{ ...TABULAR_NUMS_STYLE, flexShrink: 0, numberOfLines: 1 }}
            >
              {String(props.snapshot.resetCreditsCount)}
            </Text>
          </View>
        </If>
      </View>
    </If>
  );
}
