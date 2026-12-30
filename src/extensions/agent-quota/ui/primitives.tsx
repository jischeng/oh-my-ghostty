// Token-only native NSH UI primitives for the OMG 1.x Agent Quota views.
//
// Rules:
// - Strictly theme.json semantic tokens + src/ui helpers (ZERO raw hex colors).
// - Never destructure `props` at the top of component bodies (NSH reactivity).
// - Tabular digits on every percentage, countdown, credit, and timestamp.
// - Fixed-box refresh slot so idle <-> refreshing <-> hidden never shifts layout.

import { Text, View, type FontVariantName } from "nsh";
import { appearance } from "../../../state/appearance";
import {
  Button,
  color,
  colorTransition,
  Icon,
  InspectorRefresh as QuotaFixedRefreshSlot,
  middleTruncate,
  ProgramGlyph,
  tooltip as quotaTooltip,
  translucent,
  type ColorToken,
  type IconName,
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
import { quotaProviderMeta } from "../registry";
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

export { quotaTooltip };

export function shouldHideRefreshAction(snapshot: Pick<AgentQuotaSnapshot, "availability">): boolean {
  return (
    snapshot.availability === "awaiting_manual_trigger" ||
    snapshot.availability === "claude_status_line_not_enabled"
  );
}

export function quotaProviderTitle(provider: AgentQuotaProviderId): string {
  return quotaProviderMeta(provider)?.title ?? providerDisplayName(provider);
}

export function formatRefreshTooltip(
  snapshot: Pick<AgentQuotaSnapshot, "provider" | "lastSuccessAt" | "fetchedAt">,
  nowMs: number,
): string {
  const name = quotaProviderTitle(snapshot.provider);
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

/** Monochrome provider mark reusing src/ui's ProgramGlyph for built-in agents
 * and optional Lucide icons for plugin-registered quota providers. */
export interface QuotaProviderMarkProps {
  provider: AgentQuotaProviderId;
  icon?: IconName;
  size?: number;
}

export function QuotaProviderMark(props: QuotaProviderMarkProps) {
  const size = () => props.size ?? 15;
  const customIcon = () => props.icon ?? quotaProviderMeta(props.provider)?.icon;
  const kind = () => (customIcon() ? null : providerProgramKind(props.provider));
  return (
    <View
      class="items-center justify-center shrink-0"
      style={{ width: size(), height: size(), flexShrink: 0 }}
    >
      <If
        when={kind()}
        else={<Icon name={customIcon() ?? "sparkles"} size={size()} tone="foreground" />}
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

  const trackColor = () =>
    translucent(color("foreground"), appearance() === "dark" ? 0.11 : 0.09);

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
        backgroundColor: trackColor(),
      }}
    >
      <View
        class="h-full rounded-full"
        style={{
          width: hasVisibleFill() ? `${clamped()}%` : 0,
          minWidth: hasVisibleFill() ? Math.max(4, height()) : 0,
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
  /** Ultra-narrow mode: keep the semantic status dot + tooltip without overflowing text. */
  dotOnly?: boolean;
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
    if (props.provenance === "mock") return 0.11;
    if (props.stale) return 0.1;
    if (props.provenance === "live") return 0.09;
    return 0.06;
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
      class={`flex-row items-center justify-center rounded-full shrink-0 ${
        props.dotOnly ? "w-[18px]" : "gap-1 px-1.5"
      }`}
      style={{
        height: 18,
        flexShrink: 0,
        backgroundColor: translucent(color(accentToken()), bgAlpha()),
      }}
    >
      <View
        class="rounded-full shrink-0"
        style={{
          width: 5,
          height: 5,
          flexShrink: 0,
          backgroundColor: color(accentToken()),
        }}
      />
      {!props.dotOnly ? (
        <Text
          class={`text-[10px] font-medium ${textClass()}`}
          style={{ numberOfLines: 1 }}
        >
          {label()}
        </Text>
      ) : null}
    </View>
  );
}

// Keep the extension's public entry point while sharing the native action.
export { QuotaFixedRefreshSlot };
export type { InspectorRefreshProps as QuotaFixedRefreshSlotProps } from "../../../ui/inspector";

/** Compact inline status, setup, disconnect, or non-destructive warning hint. */
export interface QuotaStatusHintProps {
  tone: "neutral" | "warning" | "danger" | "info";
  icon?: "info" | "warning" | "errorCircle" | "plug" | "refresh";
  title?: string;
  message: string;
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
        title: "Custom status line",
        message:
          "Claude uses another command. Add a quota recorder to that command.",
      };
    }
    if (state === "unreadable") {
      return {
        title: "Claude settings.json is unreadable",
        message:
          "Check the syntax and permissions of your Claude settings.",
      };
    }
    if (state === "installed") {
      return {
        title: "Waiting for Claude statusLine",
        message:
          "Usage will appear after Claude Code writes its first report.",
      };
    }
    return {
      title: "Claude statusLine not enabled",
      message:
        "Configure a statusLine recorder in Claude Code to show usage here.",
    };
  };

  const disconnectedHint = () => {
    const host = props.snapshot.hostLabel ?? "remote host";
    return (
      props.snapshot.reason ??
      `Reconnect to ${host} to check quota.`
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
          message="Check Quota runs agy usage on this host."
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
        />
      </If>
      <If when={props.snapshot.availability === "disconnected"}>
        <QuotaStatusHint
          testID={`${prefix()}-disconnected-hint`}
          tone="warning"
          icon="plug"
          title={
            props.snapshot.hostLabel
              ? `Disconnected · ${middleTruncate(props.snapshot.hostLabel, 24)}`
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
  inspector?: boolean;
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

  // OMG 0.x Inspector craft: crisp single-baseline label + right-aligned
  // tabular percentage (tinted only on warning/danger) + quiet countdown above
  // a refined 5pt rounded progress meter. Stacks gracefully below 248px.
  if (props.inspector) {
    const usageClass = () => {
      if (!props.window.isEnabled || !isFiniteNumber(props.window.remainingPercent)) {
        return "text-fg-muted";
      }
      if (props.window.tone === "danger") return "text-status-error";
      if (props.window.tone === "warning") return "text-status-blocked";
      return "text-foreground";
    };
    const label = () => (
      <Text
        testID={props.testID ? `${props.testID}-label` : undefined}
        class="text-[12px] font-medium text-foreground line-clamp-1 flex-1"
        style={{ flexShrink: 1, minWidth: 0, textOverflow: "ellipsis" }}
        tooltip={quotaTooltip(props.window.label, "bottom", "end")}
      >
        {props.window.label}
      </Text>
    );
    const value = () => (
      <Text
        testID={props.testID ? `${props.testID}-usage` : undefined}
        class={`text-[12px] font-semibold shrink-0 ${usageClass()}`}
        style={{ ...TABULAR_NUMS_STYLE, flexShrink: 0, numberOfLines: 1 }}
      >
        {usageLabel()}
      </Text>
    );
    const resetInline = () => (
      <If
        when={countdown()}
        else={
          rolledOver() ? (
            <Text
              class="text-[10.5px] text-status-blocked shrink-0"
              style={{ flexShrink: 0, numberOfLines: 1 }}
            >
              Reset passed
            </Text>
          ) : null
        }
      >
        {(cd) => (
          <Text
            testID={props.testID ? `${props.testID}-countdown` : undefined}
            class="text-[11px] text-sidebar-label shrink-0"
            style={{ ...TABULAR_NUMS_STYLE, flexShrink: 0, numberOfLines: 1 }}
            tooltip={quotaTooltip(resetTooltip(), "bottom", "end")}
          >
            {props.narrow ? `Resets in ${cd()}` : cd()}
          </Text>
        )}
      </If>
    );

    return (
      <View testID={props.testID} class="w-full min-w-0 gap-1.5">
        <If
          when={props.narrow}
          else={
            <View class="flex-row items-baseline justify-between gap-2 min-w-0">
              {label()}
              <View class="flex-row items-baseline gap-1.5 shrink-0" style={{ flexShrink: 0 }}>
                {value()}
                {resetInline()}
              </View>
            </View>
          }
        >
          <View class="w-full min-w-0 gap-0.5">
            {label()}
            <View class="flex-row items-baseline justify-between gap-1.5 min-w-0">
              {value()}
              {resetInline()}
            </View>
          </View>
        </If>
        <QuotaBar
          testID={props.testID ? `${props.testID}-bar` : undefined}
          height={5}
          remainingPercent={props.window.remainingPercent}
          tone={props.window.tone}
          isEnabled={props.window.isEnabled}
          label={`${props.window.label}: ${usageLabel()}`}
        />
      </View>
    );
  }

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
                    class="text-[11px] text-sidebar-label"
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
                  class="text-[11px] text-sidebar-label shrink-0"
                  style={{ ...TABULAR_NUMS_STYLE, flexShrink: 0, numberOfLines: 1 }}
                  tooltip={quotaTooltip(resetTooltip())}
                >
                  {`Resets in ${cd()}`}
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
        <View
          class="h-px mb-0.5"
          style={{ backgroundColor: translucent(color("foreground"), 0.065) }}
        />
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
