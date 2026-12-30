// Right-Inspector unified vertical Quota view for OMG 1.x Agent Quota.
//
// Design craft modeled on legacy OMG 0.x (InspectorAgentQuotaView +
// AgentQuotaPopoverController), adapted to OMG 1.0's borderless dark/light
// glass aesthetic:
// - Single pinned 32pt `InspectorSectionHeader` ("Quota" + optional remote
//   badge on left, fixed 24pt `↻` refresh-all slot on right, locked to 12px rails).
// - Zero horizontal provider switcher tabs: stacks ALL currently available
//   providers vertically in one calm scrollable column, auto-hiding
//   unavailable/unconfigured providers (e.g. Claude without statusLine).
// - Quiet borderless tonal provider cards with brand logo, provider name,
//   subtle plan pill, provenance dot, compact account caption, refined 5pt
//   progress meters with tabular numerals, extras, and quiet update footer.
// - Serene 2-tier `InspectorNote` when all providers are unavailable.

import { reduceMotion, Scroll, signal, Text, View } from "nsh";
import { appearance } from "../../../state/appearance";
import { color, duration, Icon, IconButton, motion, translucent } from "../../../ui";
import {
  InspectorNote,
  InspectorRemoteBadge,
  InspectorSectionHeader,
} from "../../../ui/inspector";
import {
  formatClockTime,
  formatRelativeAge,
  isQuotaSnapshotVisible,
} from "../format";
import { quotaProviderMeta } from "../registry";
import type { AgentQuotaProviderId, AgentQuotaSnapshot } from "../types";
import {
  formatRefreshTooltip,
  formatSourceCaption,
  QuotaExtrasRows,
  QuotaFixedRefreshSlot,
  QuotaProvenanceBadge,
  QuotaProviderMark,
  quotaProviderTitle,
  QuotaStatusHint,
  quotaTooltip,
  QuotaUnavailableBody,
  QuotaWindowRow,
  TABULAR_NUMS_STYLE,
} from "./primitives";

export interface InspectorQuotaViewProps {
  /** Multi-provider vertical stack (primary Inspector mode). Unavailable
   * providers are auto-hidden unless `hideUnavailable` is `false`. */
  snapshots?: readonly AgentQuotaSnapshot[];
  /** Single-provider snapshot mode (backward-compatible standalone usage). */
  snapshot?: AgentQuotaSnapshot;
  /** True while any provider (or the single snapshot) is refreshing. */
  isRefreshing?: boolean;
  /** Optional per-provider refreshing state for card-level feedback. */
  refreshingProviders?: ReadonlySet<string>;
  /** Explicit wall-clock ms for deterministic countdowns and relative age. */
  nowMs?: number;
  /** Header refresh-all action (and empty-state Refresh button). */
  onRefresh?: () => void;
  /** Optional per-provider refresh action (e.g. manual-trigger cards). */
  onRefreshProvider?: (id: AgentQuotaProviderId) => void;
  onOpenDetail?: () => void;
  /** @deprecated Horizontal switcher removed in favor of vertical stacking. */
  onSelectProvider?: (id: AgentQuotaProviderId) => void;
  /** Optional remote host label override (otherwise inferred from snapshots). */
  hostLabel?: string;
  /** Auto-hide unavailable/unconfigured providers in multi-provider mode (default `true`). */
  hideUnavailable?: boolean;
  /** Explicit width override for responsive testing; auto-measured via onLayout when omitted. */
  width?: number;
  /** Pin `InspectorSectionHeader` above an internal vertical `<Scroll>` body
   * when mounted inside a bounded `flex-1` Inspector panel. */
  scrollable?: boolean;
  testID?: string;
}

const INSPECTOR_NARROW_BREAKPOINT = 250;

function providerSortOrder(id: AgentQuotaProviderId): number {
  const meta = quotaProviderMeta(id);
  if (meta) return meta.order;
  if (id === "codex") return 10;
  if (id === "claude") return 20;
  if (id === "antigravity") return 30;
  return 100;
}

function cardSurfaceStyle() {
  const dark = appearance() === "dark";
  if (dark) {
    return {
      backgroundColor: translucent(color("foreground"), 0.045),
    };
  }
  return {
    backgroundColor: translucent(color("pane"), 0.86),
    boxShadow: "0 1px 2px rgba(0,0,0,0.045)",
  };
}

function hairlineColor(): string {
  const dark = appearance() === "dark";
  return translucent(color("foreground"), dark ? 0.065 : 0.06);
}

function planTagFill(): string {
  const dark = appearance() === "dark";
  return translucent(color("foreground"), dark ? 0.075 : 0.06);
}

interface QuotaProviderCardProps {
  snapshot: AgentQuotaSnapshot;
  isRefreshing?: boolean;
  nowMs: number;
  effectiveWidth: number;
  narrow: boolean;
  /** Preserve legacy single-provider testIDs when rendered in standalone single-snapshot mode. */
  single?: boolean;
  /** Suppress per-card remote host badge when the pinned header already shows it. */
  hideRemoteBadge?: boolean;
  onRefresh?: () => void;
}

function QuotaProviderCard(props: QuotaProviderCardProps) {
  const pid = () => props.snapshot.provider;
  const title = () => quotaProviderTitle(pid());
  const hasWindows = () => props.snapshot.windows.length > 0;
  const showWindowList = () =>
    props.snapshot.availability === "available" || hasWindows();
  const updatedTimestamp = () =>
    props.snapshot.lastSuccessAt ?? props.snapshot.fetchedAt;
  const relativeAge = () => formatRelativeAge(updatedTimestamp(), props.nowMs);
  const clockTime = () => formatClockTime(updatedTimestamp());
  const sourceCaption = () => formatSourceCaption(props.snapshot.source);
  const isRemote = () =>
    !props.hideRemoteBadge &&
    (!!props.snapshot.hostLabel || props.snapshot.hostKey.startsWith("remote:"));
  const remoteHost = () => props.snapshot.hostLabel || "Remote";

  const accountTooltip = () => {
    const label = props.snapshot.accountDisplayLabel;
    if (!label) return undefined;
    if (props.snapshot.identityConfidence === "verified") return label;
    if (props.snapshot.identityConfidence === "inferred") {
      return `${label} (inferred locally — isolated per host)`;
    }
    return `${label} (unconfirmed — isolated per host)`;
  };

  const hasSubHeader = () =>
    Boolean(props.snapshot.accountDisplayLabel || isRemote());

  return (
    <View
      testID={`quota-provider-card-${pid()}`}
      class={`w-full min-w-0 rounded-[10px] ${props.narrow ? "px-2.5 py-2 gap-2" : "px-3 py-2.5 gap-2.5"}`}
      style={cardSurfaceStyle()}
    >
      {/* Provider identity header: brand logo + title + subtle plan tag + provenance */}
      <View class="w-full min-w-0 gap-0.5">
        <View class="flex-row items-center gap-1.5 min-w-0">
          <QuotaProviderMark provider={pid()} size={15} />
          <Text
            testID={`quota-provider-name-${pid()}`}
            class="text-[13px] font-semibold text-foreground line-clamp-1 shrink"
            style={{ flexShrink: 1, minWidth: 0, textOverflow: "ellipsis" }}
          >
            {title()}
          </Text>
          <If when={props.snapshot.planLabel}>
            {(planLabel) => (
              <View
                testID={props.single ? "quota-inspector-plan" : `quota-provider-plan-${pid()}`}
                class="rounded-[4px] px-1.5 items-center justify-center shrink-0"
                style={{
                  height: 17,
                  flexShrink: 0,
                  backgroundColor: planTagFill(),
                }}
                tooltip={quotaTooltip(planLabel(), "bottom", "end")}
              >
                <Text
                  class="text-[10px] font-medium text-fg-secondary"
                  style={{ numberOfLines: 1 }}
                >
                  {planLabel()}
                </Text>
              </View>
            )}
          </If>
          <View class="flex-1" />
          <If when={hasWindows()}>
            <QuotaProvenanceBadge
              testID={props.single ? "quota-inspector-provenance" : `quota-provider-provenance-${pid()}`}
              provenance={props.snapshot.provenance}
              stale={props.snapshot.isStale}
              dotOnly={props.effectiveWidth < 236}
              compact={props.effectiveWidth < 250}
            />
          </If>
        </View>

        <If when={hasSubHeader()}>
          <View class="flex-row items-center gap-1.5 min-w-0 pt-0.5">
            <If when={props.snapshot.accountDisplayLabel}>
              {(account) => (
                <>
                  <Text
                    testID={props.single ? "quota-inspector-account" : `quota-provider-account-${pid()}`}
                    class="flex-1 text-[11px] text-fg-muted line-clamp-1"
                    style={{ textOverflow: "ellipsis-middle" }}
                    tooltip={quotaTooltip(accountTooltip(), "bottom", "end")}
                  >
                    {account()}
                  </Text>
                  <If when={!props.narrow && props.snapshot.identityConfidence !== "verified"}>
                    <Text class="text-[10px] text-fg-muted shrink-0" style={{ flexShrink: 0 }}>
                      {props.snapshot.identityConfidence === "inferred" ? "inferred" : "unconfirmed"}
                    </Text>
                  </If>
                </>
              )}
            </If>
            {isRemote() ? (
              <InspectorRemoteBadge
                testID={props.single ? "quota-inspector-host" : `quota-provider-host-${pid()}`}
                host={remoteHost()}
                unavailable={props.snapshot.connectionState === "disconnected"}
                maxWidth={props.snapshot.accountDisplayLabel ? (props.narrow ? 88 : 116) : 196}
              />
            ) : null}
          </View>
        </If>
      </View>

      {/* Subtle hairline separating provider header from quota meters (OMG 0.x style) */}
      <View class="h-px w-full" style={{ backgroundColor: hairlineColor() }} />

      {/* Quota windows or passive state body */}
      <If
        when={showWindowList()}
        else={
          <QuotaUnavailableBody
            snapshot={props.snapshot}
            isRefreshing={props.isRefreshing}
            onRefresh={
              props.snapshot.availability === "awaiting_manual_trigger"
                ? props.onRefresh
                : undefined
            }
            testIDPrefix={props.single ? "quota-inspector" : `quota-provider-${pid()}`}
          />
        }
      >
        <View class="w-full min-w-0 gap-2.5">
          <If when={props.snapshot.connectionState === "disconnected"}>
            <QuotaStatusHint
              testID={props.single ? "quota-inspector-disconnected-banner" : `quota-provider-${pid()}-disconnected-banner`}
              tone="warning"
              icon="plug"
              message="Disconnected. Showing the last report from this host."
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
            <View class="w-full min-w-0 gap-2.5">
              <Each of={props.snapshot.windows} key={(w) => w.id}>
                {(w, idx) => {
                  const groupChanged = () => {
                    const i = idx();
                    if (i <= 0) return false;
                    const prev = props.snapshot.windows[i - 1];
                    return Boolean(prev?.group && w().group && prev.group !== w().group);
                  };
                  return (
                    <View class={groupChanged() ? "pt-1" : ""}>
                      <QuotaWindowRow
                        inspector
                        testID={props.single ? `quota-window-${w().id}` : `quota-provider-${pid()}-window-${w().id}`}
                        window={w()}
                        nowMs={props.nowMs}
                        narrow={props.narrow}
                      />
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <QuotaExtrasRows
            snapshot={props.snapshot}
            testIDPrefix={props.single ? "quota-inspector" : `quota-provider-${pid()}`}
          />

          <If when={props.snapshot.connectionState !== "disconnected" && props.snapshot.refreshError}>
            {(err) => (
              <QuotaStatusHint
                testID={props.single ? "quota-inspector-refresh-error" : `quota-provider-${pid()}-refresh-error`}
                tone="warning"
                icon="warning"
                message={`Refresh failed: ${err()}`}
              />
            )}
          </If>
        </View>
      </If>

      {/* Quiet card footer: relative age + optional source & clock time */}
      <If when={relativeAge() || sourceCaption()}>
        <View class="flex-row items-center justify-between gap-2 pt-0.5 min-w-0">
          <Text
            testID={props.single ? "quota-inspector-updated" : `quota-provider-updated-${pid()}`}
            class="flex-1 text-[10.5px] text-fg-muted"
            style={{
              ...TABULAR_NUMS_STYLE,
              flexShrink: 1,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {relativeAge() ? `Updated ${relativeAge()}` : ""}
          </Text>
          <View class="flex-row items-center gap-1.5 shrink-0" style={{ flexShrink: 0 }}>
            <If when={!props.narrow ? sourceCaption() : null}>
              {(src) => (
                <Text
                  class="text-[10.5px] text-fg-muted shrink-0"
                  style={{ flexShrink: 0, numberOfLines: 1 }}
                >
                  {src()}
                </Text>
              )}
            </If>
            <If when={clockTime()}>
              {(clock) => (
                <Text
                  class="text-[10.5px] text-fg-muted shrink-0"
                  style={{ ...TABULAR_NUMS_STYLE, flexShrink: 0, numberOfLines: 1 }}
                >
                  {clock()}
                </Text>
              )}
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}

export function InspectorQuotaView(props: InspectorQuotaViewProps) {
  const measuredWidth = signal<number | null>(null);
  const now = () => props.nowMs ?? Date.now();
  const effectiveWidth = () => props.width ?? measuredWidth() ?? 348;
  const narrow = () => effectiveWidth() < INSPECTOR_NARROW_BREAKPOINT;

  const isMultiMode = () => props.snapshots !== undefined;
  const allSnapshots = (): readonly AgentQuotaSnapshot[] => {
    if (props.snapshots !== undefined) return props.snapshots;
    return props.snapshot ? [props.snapshot] : [];
  };

  const visibleSnapshots = (): readonly AgentQuotaSnapshot[] => {
    const raw = allSnapshots();
    if (!isMultiMode()) return raw;
    const filtered = props.hideUnavailable === false ? raw : raw.filter(isQuotaSnapshotVisible);
    if (filtered.length <= 1) return filtered;
    return [...filtered].sort((a, b) => {
      const diff = providerSortOrder(a.provider) - providerSortOrder(b.provider);
      if (diff !== 0) return diff;
      return a.provider.localeCompare(b.provider);
    });
  };

  const headerRefreshing = () =>
    Boolean(props.isRefreshing) || (props.refreshingProviders?.size ?? 0) > 0;

  const headerRemoteHost = () => {
    if (props.hostLabel) return props.hostLabel;
    const remote = allSnapshots().find(
      (s) => Boolean(s.hostLabel) || s.hostKey.startsWith("remote:"),
    );
    return remote ? (remote.hostLabel || "Remote") : undefined;
  };

  const allDisconnected = () => {
    const raw = allSnapshots();
    return (
      raw.length > 0 &&
      raw.every(
        (s) => s.availability === "disconnected" || s.connectionState === "disconnected",
      )
    );
  };

  const hideHeaderRefresh = () => {
    if (isMultiMode()) return false;
    const single = props.snapshot;
    if (!single) return false;
    return (
      single.availability === "awaiting_manual_trigger" ||
      (single.availability === "unavailable" && Boolean(props.isRefreshing))
    );
  };

  const headerRefreshLabel = () => {
    if (!isMultiMode() && props.snapshot) {
      return formatRefreshTooltip(props.snapshot, now());
    }
    return "Refresh all quotas";
  };

  const emptySubtitle = () => {
    const host = headerRemoteHost();
    if (host) {
      return `No configured quota providers found on ${host}.`;
    }
    return "Sign in to Codex, Claude, or Antigravity, or install a quota plugin.";
  };

  const disconnectedSubtitle = () => {
    const host = headerRemoteHost();
    return host
      ? `Reconnect to ${host} to check quotas.`
      : "Reconnect to this host to check quotas.";
  };

  const emptyOrLoadingView = () => (
    <If
      when={headerRefreshing()}
      else={
        <If
          when={allDisconnected()}
          else={
            <InspectorNote
              testID="quota-inspector-empty"
              icon="activity"
              title="No active quotas detected"
              text={emptySubtitle()}
              action={
                props.onRefresh
                  ? {
                      label: "Refresh",
                      testID: "quota-inspector-empty-refresh",
                      onPress: props.onRefresh,
                    }
                  : undefined
              }
            />
          }
        >
          <InspectorNote
            testID="quota-inspector-disconnected-empty"
            icon="plug"
            tone="status-blocked"
            title="Remote host disconnected"
            text={disconnectedSubtitle()}
            action={
              props.onRefresh
                ? {
                    label: "Retry",
                    testID: "quota-inspector-empty-refresh",
                    onPress: props.onRefresh,
                  }
                : undefined
            }
          />
        </If>
      }
    >
      <View
        testID="quota-inspector-loading"
        class="flex-1 items-center justify-center gap-2 px-5 pt-3 pb-[12%]"
      >
        <View
          style={
            reduceMotion() || !duration(motion.hover)
              ? { width: 15, height: 15 }
              : {
                  width: 15,
                  height: 15,
                  animationName: "spin",
                  animationDuration: 900,
                  animationTimingFunction: "linear",
                  animationIterationCount: "infinite",
                }
          }
        >
          <Icon name="spinner" size={15} tone="fg-secondary" />
        </View>
        <Text class="text-[12px] text-fg-secondary">Checking quotas…</Text>
      </View>
    </If>
  );

  const cardsList = () => (
    <View
      testID="quota-inspector-list"
      class="px-3 pt-1 pb-3 gap-2.5 min-w-0"
    >
      <Each of={visibleSnapshots()} key={(s) => `${s.provider}::${s.hostKey}`}>
        {(snap) => (
          <QuotaProviderCard
            snapshot={snap()}
            single={!isMultiMode()}
            hideRemoteBadge={isMultiMode() && Boolean(headerRemoteHost())}
            isRefreshing={
              props.refreshingProviders
                ? props.refreshingProviders.has(snap().provider)
                : props.isRefreshing
            }
            nowMs={now()}
            effectiveWidth={effectiveWidth()}
            narrow={narrow()}
            onRefresh={
              props.onRefreshProvider
                ? () => props.onRefreshProvider?.(snap().provider)
                : props.onRefresh
            }
          />
        )}
      </Each>
    </View>
  );

  const hasCards = () => visibleSnapshots().length > 0;

  return (
    <View
      testID={props.testID ?? "quota-inspector-view"}
      class={props.scrollable ? "flex-1 min-h-0 w-full min-w-0" : "w-full min-w-0"}
      onLayout={(e) => {
        if (props.width === undefined && e.bounds.size.width > 0) {
          measuredWidth.set(e.bounds.size.width);
        }
      }}
    >
      <InspectorSectionHeader
        testID="quota-inspector-header"
        leading={
          <>
            <Text
              testID="quota-inspector-title"
              role="header"
              class="text-[13px] font-medium text-foreground line-clamp-1 shrink"
            >
              Quota
            </Text>
            <If when={isMultiMode() ? headerRemoteHost() : undefined}>
              {(host) => (
                <InspectorRemoteBadge
                  testID="quota-inspector-host"
                  host={host()}
                  unavailable={allDisconnected()}
                  maxWidth={narrow() ? 92 : 136}
                />
              )}
            </If>
          </>
        }
        trailing={
          <>
            <If when={props.onOpenDetail}>
              <IconButton
                testID="quota-inspector-open-detail"
                variant="pane"
                icon="externalLink"
                size={13}
                label="Open all providers"
                hintAlign="end"
                onPress={props.onOpenDetail}
              />
            </If>
            <QuotaFixedRefreshSlot
              testID="quota-inspector-refresh-slot"
              buttonTestID="quota-inspector-refresh-btn"
              isRefreshing={headerRefreshing()}
              hidden={hideHeaderRefresh()}
              label={headerRefreshLabel()}
              onPress={props.onRefresh}
            />
          </>
        }
      />

      <If
        when={hasCards()}
        else={
          props.scrollable ? (
            <View class="flex-1 min-h-0 w-full min-w-0">
              {emptyOrLoadingView()}
            </View>
          ) : (
            emptyOrLoadingView()
          )
        }
      >
        {props.scrollable ? (
          <Scroll class="flex-1 min-h-0" testID="quota-inspector-scroll">
            {cardsList()}
          </Scroll>
        ) : (
          cardsList()
        )}
      </If>
    </View>
  );
}
