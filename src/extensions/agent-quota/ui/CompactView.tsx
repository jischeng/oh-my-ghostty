// Compact / status-bar summary view for OMG 1.x Agent Quota.
//
// Shows active (or worst-pressure) provider, semantic tone dot, tightest window
// remaining percentage + reset countdown, and concise stale/disconnected/mock/
// cached markers without opaque decorative cards or layout shift.

import { signal, Text, View } from "nsh";
import { glassOn, middleTruncate, Pressable } from "../../../ui";
import {
  formatRemainingPercent,
  formatResetCountdown,
  isFiniteNumber,
  providerDisplayName,
  sortProviderSnapshots,
  tightestQuotaWindow,
  TONE_SEVERITY,
  worstQuotaTone,
} from "../format";
import type {
  AgentQuotaProviderId,
  AgentQuotaSnapshot,
  AgentQuotaTone,
} from "../types";
import {
  formatRefreshTooltip,
  QuotaFixedRefreshSlot,
  QuotaProvenanceBadge,
  QuotaProviderMark,
  QuotaToneDot,
  quotaTooltip,
  shouldHideRefreshAction,
  TABULAR_NUMS_STYLE,
  toneTextClass,
} from "./primitives";

export interface CompactQuotaViewProps {
  /** Single explicit snapshot to summarize. Takes precedence over `snapshots`. */
  snapshot?: AgentQuotaSnapshot;
  /** Multi-provider list; picks `activeProvider` if matched, else worst-pressure provider. */
  snapshots?: readonly AgentQuotaSnapshot[];
  /** Focused pane's active provider (preferred when selecting from `snapshots`). */
  activeProvider?: AgentQuotaProviderId | null;
  /** True while the displayed provider is refreshing. */
  isRefreshing?: boolean;
  /** Explicit wall-clock ms for deterministic countdowns/ages. Defaults to Date.now(). */
  nowMs?: number;
  /** Explicit container width for narrow degradation; auto-measured via onLayout when omitted. */
  width?: number;
  /** Invoked when the user presses the compact summary (e.g. to open Inspector/Detail). */
  onSelect?: () => void;
  /** Invoked when the user presses the inline refresh control (if provided). */
  onRefresh?: (provider: AgentQuotaProviderId) => void;
  testID?: string;
}

function snapshotSeverity(snapshot: AgentQuotaSnapshot): number {
  if (snapshot.availability === "error") return 6;
  if (snapshot.availability === "disconnected" || snapshot.connectionState === "disconnected") {
    return 5;
  }
  if (snapshot.availability === "available") {
    const tone = worstQuotaTone(snapshot.windows);
    return 1 + TONE_SEVERITY[tone];
  }
  return 0;
}

function resolveCompactSnapshot(
  snapshot: AgentQuotaSnapshot | undefined,
  snapshots: readonly AgentQuotaSnapshot[] | undefined,
  activeProvider: AgentQuotaProviderId | null | undefined,
): AgentQuotaSnapshot | undefined {
  if (snapshot) return snapshot;
  if (!snapshots || snapshots.length === 0) return undefined;
  if (activeProvider) {
    const active = snapshots.find((s) => s.provider === activeProvider);
    if (active) return active;
  }
  const ordered = sortProviderSnapshots(snapshots, activeProvider);
  let chosen = ordered[0];
  let bestScore = snapshotSeverity(chosen);
  let bestRemaining = tightestQuotaWindow(chosen.windows)?.remainingPercent ?? Number.POSITIVE_INFINITY;

  for (let i = 1; i < ordered.length; i += 1) {
    const candidate = ordered[i]!;
    const score = snapshotSeverity(candidate);
    const rem = tightestQuotaWindow(candidate.windows)?.remainingPercent ?? Number.POSITIVE_INFINITY;
    if (score > bestScore || (score === bestScore && rem < bestRemaining)) {
      chosen = candidate;
      bestScore = score;
      bestRemaining = rem;
    }
  }
  return chosen;
}

function compactToneFor(snapshot: AgentQuotaSnapshot): AgentQuotaTone {
  if (snapshot.availability === "error") return "danger";
  if (snapshot.availability === "disconnected" || snapshot.connectionState === "disconnected") {
    return "warning";
  }
  if (snapshot.availability === "available") {
    return worstQuotaTone(snapshot.windows);
  }
  return "neutral";
}

export function CompactQuotaView(props: CompactQuotaViewProps) {
  const measuredWidth = signal<number | null>(null);
  const now = () => props.nowMs ?? Date.now();
  const effectiveWidth = () => props.width ?? measuredWidth() ?? 320;
  const ultraNarrow = () => effectiveWidth() < 260;

  const snap = () =>
    resolveCompactSnapshot(props.snapshot, props.snapshots, props.activeProvider);

  const tightest = () => {
    const s = snap();
    return s && s.availability === "available" ? tightestQuotaWindow(s.windows) : undefined;
  };

  const primaryMetric = () => {
    const s = snap();
    if (!s) return { text: "—", tone: "neutral" as AgentQuotaTone, shortWindow: "" };
    if (s.availability === "awaiting_manual_trigger") {
      return { text: "Check", tone: "neutral" as AgentQuotaTone, shortWindow: "" };
    }
    if (s.availability === "claude_status_line_not_enabled") {
      return { text: "Setup", tone: "neutral" as AgentQuotaTone, shortWindow: "" };
    }
    if (s.availability === "disconnected") {
      return { text: "Offline", tone: "warning" as AgentQuotaTone, shortWindow: "" };
    }
    if (s.availability === "error") {
      return { text: "Error", tone: "danger" as AgentQuotaTone, shortWindow: "" };
    }
    if (s.availability === "unavailable") {
      return {
        text: props.isRefreshing ? "Checking…" : "—",
        tone: "neutral" as AgentQuotaTone,
        shortWindow: "",
      };
    }
    const w = tightest();
    if (w && isFiniteNumber(w.remainingPercent)) {
      return {
        text: formatRemainingPercent(w.remainingPercent),
        tone: w.tone,
        shortWindow: w.shortLabel,
      };
    }
    if (s.windows.length > 0 && s.windows.every((item) => !item.isEnabled)) {
      return { text: "Off", tone: "neutral" as AgentQuotaTone, shortWindow: "" };
    }
    return { text: "—", tone: "neutral" as AgentQuotaTone, shortWindow: "" };
  };

  const countdown = () => {
    const w = tightest();
    if (!w) return null;
    return formatResetCountdown(w.resetsAt, now());
  };

  const summaryAria = () => {
    const s = snap();
    if (!s) return "Agent Quota: unavailable";
    const name = providerDisplayName(s.provider);
    const metric = primaryMetric().text;
    const cd = countdown();
    const prov = s.provenance;
    const host = s.hostLabel ? ` on ${s.hostLabel}` : "";
    return `${name}${host} quota: ${metric}${cd ? `, resets in ${cd}` : ""} (${prov})`;
  };

  const hoverClass = () =>
    props.onSelect
      ? glassOn()
        ? "hover:bg-glass-hover active:bg-glass-pressed"
        : "hover:bg-tab-hover active:bg-toolbar-pressed"
      : "";

  const summaryContent = () => {
    const s = snap();
    if (!s) {
      return (
        <View class="flex-row items-center gap-1.5 min-w-0">
          <QuotaToneDot tone="neutral" size={6} />
          <Text class="text-[12px] text-fg-muted" style={{ numberOfLines: 1 }}>
            Quota · —
          </Text>
        </View>
      );
    }

    const metric = primaryMetric();
    const cd = countdown();
    const isDisconnectedCached =
      s.availability === "available" && s.connectionState === "disconnected";

    return (
      <View class="flex-1 flex-row items-center gap-1.5 min-w-0" style={{ flexShrink: 1, minWidth: 0 }}>
        <QuotaToneDot
          testID="quota-compact-tone-dot"
          tone={compactToneFor(s)}
          size={6}
          pulse={s.connectionState === "connecting"}
        />
        <QuotaProviderMark provider={s.provider} size={12} />
        <Text
          testID="quota-compact-provider"
          class="text-[12px] font-medium text-foreground"
          style={{ flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}
        >
          {providerDisplayName(s.provider)}
        </Text>
        <If when={!ultraNarrow() && metric.shortWindow.length > 0}>
          <Text
            class="text-[11px] text-fg-tertiary shrink-0"
            style={{ flexShrink: 0, numberOfLines: 1 }}
          >
            {metric.shortWindow}
          </Text>
        </If>
        <Text
          testID="quota-compact-metric"
          class={`text-[12px] font-medium shrink-0 ${toneTextClass(metric.tone)}`}
          style={{ ...TABULAR_NUMS_STYLE, flexShrink: 0, numberOfLines: 1 }}
        >
          {metric.text}
        </Text>
        <If when={!ultraNarrow() ? cd : null}>
          {(resetCd) => (
            <Text
              testID="quota-compact-countdown"
              class="text-[11px] text-fg-muted shrink-0"
              style={{ ...TABULAR_NUMS_STYLE, flexShrink: 0, numberOfLines: 1 }}
              tooltip={quotaTooltip(`Resets in ${resetCd()}`)}
            >
              {`· ${resetCd()}`}
            </Text>
          )}
        </If>
        <If when={!ultraNarrow() && isDisconnectedCached}>
          <Text
            testID="quota-compact-offline-tag"
            class="text-[10px] font-medium text-status-blocked shrink-0"
            style={{ flexShrink: 0, numberOfLines: 1 }}
          >
            Offline
          </Text>
        </If>
        <If when={!ultraNarrow() ? s.hostLabel : undefined}>
          {(host) => (
            <Text
              testID="quota-compact-host"
              class="text-[10px] text-fg-tertiary"
              style={{ flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis-middle" }}
              tooltip={quotaTooltip(`Remote host: ${host()}`)}
            >
              {`@${middleTruncate(host(), 12)}`}
            </Text>
          )}
        </If>
        <QuotaProvenanceBadge
          testID="quota-compact-provenance"
          provenance={s.provenance}
          stale={s.isStale}
          compact
        />
      </View>
    );
  };

  return (
    <View
      testID={props.testID ?? "quota-compact-view"}
      class="w-full flex-row items-center gap-1 min-w-0"
      style={{ minHeight: 26 }}
      onLayout={(e) => {
        if (props.width === undefined) {
          measuredWidth.set(e.bounds.size.width);
        }
      }}
    >
      <If
        when={props.onSelect}
        else={
          <View
            class="flex-1 flex-row items-center px-1.5 py-1 rounded-[6px] min-w-0"
            style={{ flexShrink: 1, minWidth: 0 }}
            accessibilityLabel={summaryAria()}
          >
            {summaryContent()}
          </View>
        }
      >
        <Pressable
          testID="quota-compact-select"
          label={summaryAria()}
          onPress={props.onSelect}
          class={`flex-1 shrink flex-row items-center px-1.5 py-1 rounded-[6px] min-w-0 ${hoverClass()}`}
        >
          {summaryContent()}
        </Pressable>
      </If>
      <If when={props.onRefresh ? snap() : undefined}>
        {(s) => (
          <QuotaFixedRefreshSlot
            testID="quota-compact-refresh-slot"
            buttonTestID="quota-compact-refresh-btn"
            isRefreshing={props.isRefreshing}
            hidden={shouldHideRefreshAction(s())}
            label={formatRefreshTooltip(s(), now())}
            onPress={() => props.onRefresh?.(s().provider)}
          />
        )}
      </If>
    </View>
  );
}
