// Full multi-provider detail view for OMG 1.x Agent Quota.
//
// Pins the focused pane's active provider first, followed by remaining
// providers in canonical order (Codex -> Claude -> Antigravity -> custom).
// Uses transparent surfaces and subtle 1px hairlines (no opaque nested cards)
// so it adapts seamlessly to Dark, Light, and Glass/Transparent chrome.

import { signal, Text, View } from "nsh";
import {
  Button,
  color,
  EmptyState,
  Icon,
  middleTruncate,
  Pressable,
  translucent,
} from "../../../ui";
import {
  formatClockTime,
  formatRelativeAge,
  providerDisplayName,
  sortProviderSnapshots,
  worstQuotaTone,
} from "../format";
import type {
  AgentQuotaProviderId,
  AgentQuotaSnapshot,
  AgentQuotaTone,
} from "../types";
import {
  formatRefreshTooltip,
  formatSourceCaption,
  QuotaExtrasRows,
  QuotaFixedRefreshSlot,
  QuotaProvenanceBadge,
  QuotaProviderMark,
  QuotaStatusHint,
  QuotaToneDot,
  quotaTooltip,
  QuotaUnavailableBody,
  QuotaWindowRow,
  shouldHideRefreshAction,
  TABULAR_NUMS_STYLE,
} from "./primitives";

export interface DetailQuotaViewProps {
  snapshots: readonly AgentQuotaSnapshot[];
  /** Focused pane's active provider — pinned first with a quiet Active marker. */
  activeProvider?: AgentQuotaProviderId | null;
  /** Set of provider IDs currently refreshing. */
  refreshingProviders?: ReadonlySet<string>;
  /** Optional header-level host label (e.g. "dev@dev-box"). */
  hostLabel?: string;
  /** Explicit wall-clock ms for deterministic countdowns and ages. */
  nowMs?: number;
  /** Per-provider manual refresh handler. */
  onRefresh?: (provider: AgentQuotaProviderId) => void;
  /** Refresh-all action handler. */
  onRefreshAll?: () => void;
  /** Optional provider selection callback (e.g. to focus in Inspector). */
  onSelectProvider?: (provider: AgentQuotaProviderId) => void;
  /** Explicit width override for responsive testing; auto-measured via onLayout when omitted. */
  width?: number;
  testID?: string;
}

const DETAIL_NARROW_BREAKPOINT = 320;

function providerSectionTone(snapshot: AgentQuotaSnapshot): AgentQuotaTone {
  if (snapshot.availability === "error") return "danger";
  if (snapshot.availability === "disconnected" || snapshot.connectionState === "disconnected") {
    return "warning";
  }
  if (snapshot.availability === "available") {
    return worstQuotaTone(snapshot.windows);
  }
  return "neutral";
}

export function DetailQuotaView(props: DetailQuotaViewProps) {
  const measuredWidth = signal<number | null>(null);
  const now = () => props.nowMs ?? Date.now();
  const effectiveWidth = () => props.width ?? measuredWidth() ?? 480;
  const narrow = () => effectiveWidth() < DETAIL_NARROW_BREAKPOINT;

  const ordered = () =>
    sortProviderSnapshots(props.snapshots, props.activeProvider);

  const anyRefreshing = () => (props.refreshingProviders?.size ?? 0) > 0;

  const headerHost = () => {
    if (props.hostLabel) return props.hostLabel;
    const remote = ordered().find((s) => !!s.hostLabel);
    return remote?.hostLabel;
  };

  return (
    <View
      testID={props.testID ?? "quota-detail-view"}
      class="w-full min-w-0 px-3 py-2.5 gap-3"
      onLayout={(e) => {
        if (props.width === undefined) {
          measuredWidth.set(e.bounds.size.width);
        }
      }}
    >
      {/* Top header */}
      <View class="flex-row items-center justify-between gap-2 min-w-0">
        <View
          class="flex-1 flex-row items-center gap-2 min-w-0"
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          <Text
            testID="quota-detail-title"
            role="header"
            class="text-[14px] font-semibold text-foreground shrink-0"
            style={{ flexShrink: 0, numberOfLines: 1 }}
          >
            Agent Quota
          </Text>
          <If
            when={headerHost()}
            else={
              <Text
                testID="quota-detail-host"
                class="text-[11px] text-fg-tertiary shrink-0"
                style={{ flexShrink: 0, numberOfLines: 1 }}
              >
                Local
              </Text>
            }
          >
            {(host) => (
              <View
                testID="quota-detail-host"
                class="flex-row items-center gap-1 min-w-0"
                style={{ flexShrink: 1, minWidth: 0 }}
                tooltip={quotaTooltip(`Target host: ${host()}`)}
              >
                <Icon name="server" size={11} tone="fg-muted" />
                <Text
                  class="text-[11px] text-fg-muted"
                  style={{
                    flexShrink: 1,
                    minWidth: 0,
                    numberOfLines: 1,
                    textOverflow: "ellipsis-middle",
                  }}
                >
                  {`@${middleTruncate(host(), narrow() ? 14 : 28)}`}
                </Text>
              </View>
            )}
          </If>
        </View>

        <If when={props.onRefreshAll}>
          <If
            when={narrow()}
            else={
              <View
                testID="quota-detail-refresh-all-slot"
                class="items-end justify-center shrink-0"
                style={{ minWidth: 94, height: 24, flexShrink: 0 }}
              >
                <Button
                  testID="quota-detail-refresh-all"
                  label="Refresh All"
                  variant="quiet"
                  size="sm"
                  icon={anyRefreshing() ? "spinner" : "refresh"}
                  disabled={anyRefreshing()}
                  onPress={props.onRefreshAll}
                  tooltip="Refresh all automatic quota providers"
                />
              </View>
            }
          >
            <QuotaFixedRefreshSlot
              testID="quota-detail-refresh-all-slot"
              buttonTestID="quota-detail-refresh-all"
              isRefreshing={anyRefreshing()}
              label="Refresh all providers"
              onPress={props.onRefreshAll}
            />
          </If>
        </If>
      </View>

      {/* Multi-provider list */}
      <If
        when={ordered().length > 0}
        else={<EmptyState text="No agent quota providers available." />}
      >
        <View testID="quota-detail-list" class="w-full min-w-0 gap-3">
          <Each of={ordered()} key={(s) => `${s.provider}::${s.hostKey}`}>
            {(snap, index) => (
              <DetailProviderSection
                snapshot={snap()}
                first={index() === 0}
                active={!!props.activeProvider && props.activeProvider === snap().provider}
                isRefreshing={props.refreshingProviders?.has(snap().provider) ?? false}
                nowMs={now()}
                narrow={narrow()}
                onRefresh={props.onRefresh ? () => props.onRefresh?.(snap().provider) : undefined}
                onSelect={
                  props.onSelectProvider
                    ? () => props.onSelectProvider?.(snap().provider)
                    : undefined
                }
              />
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

interface DetailProviderSectionProps {
  snapshot: AgentQuotaSnapshot;
  first: boolean;
  active: boolean;
  isRefreshing: boolean;
  nowMs: number;
  narrow: boolean;
  onRefresh?: () => void;
  onSelect?: () => void;
}

function DetailProviderSection(props: DetailProviderSectionProps) {
  const pid = () => props.snapshot.provider;
  const hasWindows = () => props.snapshot.windows.length > 0;
  const showWindowList = () =>
    props.snapshot.availability === "available" || hasWindows();
  const updatedTs = () => props.snapshot.lastSuccessAt ?? props.snapshot.fetchedAt;
  const relAge = () => formatRelativeAge(updatedTs(), props.nowMs);
  const clock = () => formatClockTime(updatedTs());
  const sourceCaption = () => formatSourceCaption(props.snapshot.source);

  const titleCluster = () => (
    <View
      class="flex-1 flex-row items-center gap-1.5 min-w-0"
      style={{ flexShrink: 1, minWidth: 0 }}
    >
      <QuotaToneDot
        testID={`quota-detail-dot-${pid()}`}
        tone={providerSectionTone(props.snapshot)}
        size={7}
        pulse={props.snapshot.connectionState === "connecting"}
      />
      <QuotaProviderMark provider={props.snapshot.provider} size={14} />
      <Text
        testID={`quota-detail-name-${pid()}`}
        class="text-[13px] font-semibold text-foreground"
        style={{
          flexShrink: 1,
          minWidth: 0,
          numberOfLines: 1,
          textOverflow: "ellipsis",
        }}
      >
        {providerDisplayName(props.snapshot.provider)}
      </Text>
      <If when={props.active}>
        <View
          testID={`quota-detail-active-${pid()}`}
          class="rounded-[4px] px-1.5 shrink-0 items-center justify-center"
          style={{
            height: 16,
            flexShrink: 0,
            backgroundColor: translucent(color("status-working"), 0.14),
          }}
        >
          <Text
            class="text-[10px] font-medium text-status-working"
            style={{ numberOfLines: 1 }}
          >
            Active
          </Text>
        </View>
      </If>
      <If when={!props.narrow ? props.snapshot.planLabel : undefined}>
        {(plan) => (
          <Text
            testID={`quota-detail-plan-${pid()}`}
            class="text-[11px] font-medium text-fg-secondary shrink-0"
            style={{ flexShrink: 0, numberOfLines: 1 }}
          >
            {plan()}
          </Text>
        )}
      </If>
    </View>
  );

  return (
    <View
      testID={`quota-detail-section-${pid()}`}
      class="w-full min-w-0 gap-2"
    >
      <If when={!props.first}>
        <View class="h-px bg-separator mb-1" />
      </If>

      {/* Provider header row */}
      <View class="flex-row items-center justify-between gap-2 min-w-0">
        <If when={props.onSelect} else={titleCluster()}>
          <Pressable
            testID={`quota-detail-select-${pid()}`}
            label={`Focus ${providerDisplayName(props.snapshot.provider)}`}
            onPress={props.onSelect}
            class="flex-1 shrink flex-row items-center min-w-0 rounded-[5px]"
          >
            {titleCluster()}
          </Pressable>
        </If>

        <View class="flex-row items-center gap-1.5 shrink-0" style={{ flexShrink: 0 }}>
          <QuotaProvenanceBadge
            testID={`quota-detail-provenance-${pid()}`}
            provenance={props.snapshot.provenance}
            stale={props.snapshot.isStale}
            compact={props.narrow}
          />
          <QuotaFixedRefreshSlot
            testID={`quota-detail-refresh-slot-${pid()}`}
            buttonTestID={`quota-detail-refresh-${pid()}`}
            isRefreshing={props.isRefreshing}
            hidden={shouldHideRefreshAction(props.snapshot)}
            label={formatRefreshTooltip(props.snapshot, props.nowMs)}
            onPress={props.onRefresh}
          />
        </View>
      </View>

      {/* Account, plan (narrow), host, source & freshness metadata */}
      <View class="w-full min-w-0 gap-0.5">
        <View class="flex-row items-center flex-wrap gap-x-2 gap-y-0.5 min-w-0">
          <If when={props.narrow ? props.snapshot.planLabel : undefined}>
            {(plan) => (
              <Text
                testID={`quota-detail-plan-${pid()}`}
                class="text-[11px] font-medium text-fg-secondary shrink-0"
                style={{ flexShrink: 0, numberOfLines: 1 }}
              >
                {plan()}
              </Text>
            )}
          </If>
          <If when={props.snapshot.accountDisplayLabel}>
            {(account) => (
              <Text
                testID={`quota-detail-account-${pid()}`}
                class="text-[11px] text-fg-secondary"
                style={{
                  flexShrink: 1,
                  minWidth: 0,
                  numberOfLines: 1,
                  textOverflow: "ellipsis-middle",
                }}
                tooltip={quotaTooltip(account())}
              >
                {middleTruncate(account(), props.narrow ? 24 : 42)}
              </Text>
            )}
          </If>
          <If
            when={props.snapshot.hostLabel}
            else={
              <Text
                class="text-[11px] text-fg-tertiary shrink-0"
                style={{ flexShrink: 0, numberOfLines: 1 }}
              >
                Local
              </Text>
            }
          >
            {(host) => (
              <Text
                testID={`quota-detail-host-${pid()}`}
                class="text-[11px] text-fg-muted"
                style={{
                  flexShrink: 1,
                  minWidth: 0,
                  numberOfLines: 1,
                  textOverflow: "ellipsis-middle",
                }}
                tooltip={quotaTooltip(`Remote host: ${host()}`)}
              >
                {`@${middleTruncate(host(), props.narrow ? 16 : 28)}`}
              </Text>
            )}
          </If>
        </View>

        <If when={relAge() || sourceCaption()}>
          <View class="flex-row items-center gap-1.5 min-w-0">
            <If when={relAge()}>
              {(age) => (
                <Text
                  testID={`quota-detail-updated-${pid()}`}
                  class="text-[10px] text-fg-tertiary shrink-0"
                  style={{ ...TABULAR_NUMS_STYLE, flexShrink: 0, numberOfLines: 1 }}
                >
                  {clock() ? `Updated ${age()} · ${clock()}` : `Updated ${age()}`}
                </Text>
              )}
            </If>
            <If when={sourceCaption()}>
              {(src) => (
                <Text
                  class="text-[10px] text-fg-tertiary shrink-0"
                  style={{ flexShrink: 0, numberOfLines: 1 }}
                >
                  {relAge() ? `· ${src()}` : src()}
                </Text>
              )}
            </If>
          </View>
        </If>
      </View>

      {/* Windows, extras, warnings, or passive unavailable body */}
      <If
        when={showWindowList()}
        else={
          <QuotaUnavailableBody
            snapshot={props.snapshot}
            isRefreshing={props.isRefreshing}
            onRefresh={props.onRefresh}
            testIDPrefix={`quota-detail-${pid()}`}
          />
        }
      >
        <View class="w-full min-w-0 gap-2">
          <If when={props.snapshot.connectionState === "disconnected"}>
            <QuotaStatusHint
              testID={`quota-detail-${pid()}-disconnected-banner`}
              tone="warning"
              icon="plug"
              message={
                props.snapshot.hostLabel
                  ? `Disconnected from @${middleTruncate(props.snapshot.hostLabel, 22)} — showing cached remote snapshot.`
                  : "Remote host disconnected — showing cached remote snapshot."
              }
            />
          </If>

          <If
            when={hasWindows()}
            else={
              <Text class="text-[12px] text-fg-muted">
                No rate-limit windows reported.
              </Text>
            }
          >
            <View class="w-full min-w-0 gap-2">
              <Each of={props.snapshot.windows} key={(w) => w.id}>
                {(w) => (
                  <QuotaWindowRow
                    testID={`quota-detail-${pid()}-window-${w().id}`}
                    window={w()}
                    nowMs={props.nowMs}
                    narrow={props.narrow}
                  />
                )}
              </Each>
            </View>
          </If>

          <QuotaExtrasRows
            snapshot={props.snapshot}
            testIDPrefix={`quota-detail-${pid()}`}
          />

          <If when={props.snapshot.refreshError}>
            {(err) => (
              <QuotaStatusHint
                testID={`quota-detail-${pid()}-refresh-error`}
                tone="warning"
                icon="warning"
                message={`Refresh failed: ${err()}`}
              />
            )}
          </If>
        </View>
      </If>
    </View>
  );
}
