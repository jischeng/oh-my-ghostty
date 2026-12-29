// Right-Inspector single-provider view for OMG 1.x Agent Quota.
//
// Designed for narrow right-side Inspector panels (tested down to 220px–260px)
// with transparent surface inheritance, clean typographic hierarchy, fixed-box
// refresh anti-jitter, passive read-only Claude/Antigravity hints, and tabular
// numerals throughout.

import { signal, Text, View } from "nsh";
import { IconButton, InspectorContext, InspectorHeading, InspectorHostLabel, PopupSelect } from "../../../ui";
import {
  CANONICAL_PROVIDER_ORDER,
  formatClockTime,
  formatRelativeAge,
  providerDisplayName,
} from "../format";
import type { AgentQuotaProviderId, AgentQuotaSnapshot } from "../types";
import {
  formatRefreshTooltip,
  formatSourceCaption,
  QuotaExtrasRows,
  QuotaFixedRefreshSlot,
  QuotaProvenanceBadge,
  QuotaProviderMark,
  QuotaStatusHint,
  quotaTooltip,
  QuotaUnavailableBody,
  QuotaWindowRow,
  TABULAR_NUMS_STYLE,
} from "./primitives";

export interface InspectorQuotaViewProps {
  snapshot: AgentQuotaSnapshot;
  isRefreshing?: boolean;
  /** Explicit wall-clock ms for deterministic countdowns and relative age. */
  nowMs?: number;
  onRefresh?: () => void;
  onOpenDetail?: () => void;
  onSelectProvider?: (id: AgentQuotaProviderId) => void;
  /** Explicit width override for responsive testing; auto-measured via onLayout when omitted. */
  width?: number;
  testID?: string;
}

const INSPECTOR_NARROW_BREAKPOINT = 280;

export function InspectorQuotaView(props: InspectorQuotaViewProps) {
  const measuredWidth = signal<number | null>(null);
  const now = () => props.nowMs ?? Date.now();
  const effectiveWidth = () => props.width ?? measuredWidth() ?? 260;
  const narrow = () => effectiveWidth() < INSPECTOR_NARROW_BREAKPOINT;

  const hasWindows = () => props.snapshot.windows.length > 0;
  const showWindowList = () =>
    props.snapshot.availability === "available" || hasWindows();

  const updatedTimestamp = () =>
    props.snapshot.lastSuccessAt ?? props.snapshot.fetchedAt;

  const relativeAge = () => formatRelativeAge(updatedTimestamp(), now());
  const clockTime = () => formatClockTime(updatedTimestamp());
  const sourceCaption = () => formatSourceCaption(props.snapshot.source);

  const host = () => (
    <InspectorHostLabel testID="quota-inspector-host" ownLine={narrow()}
      remote={!!props.snapshot.hostLabel || props.snapshot.hostKey.startsWith("remote:")}
      host={props.snapshot.hostLabel || (props.snapshot.hostKey.startsWith("remote:") ? "Remote" : "Local")} />
  );
  const plan = () => props.snapshot.planLabel ? (
    <Text testID="quota-inspector-plan" class="text-[11px] text-fg-secondary line-clamp-1 shrink"
      tooltip={quotaTooltip(props.snapshot.planLabel, "bottom", "end")}>{props.snapshot.planLabel}</Text>
  ) : null;
  const accountTooltip = () => {
    const label = props.snapshot.accountDisplayLabel;
    if (!label) return undefined;
    if (props.snapshot.identityConfidence === "verified") return label;
    if (props.snapshot.identityConfidence === "inferred") {
      return `${label} (inferred locally — isolated per host)`;
    }
    return `${label} (unconfirmed — isolated per host)`;
  };

  return (
    <View
      testID={props.testID ?? "quota-inspector-view"}
      class="w-full min-w-0 pb-3"
      onLayout={(e) => {
        if (props.width === undefined) {
          measuredWidth.set(e.bounds.size.width);
        }
      }}
    >
      <InspectorContext
        title={<>
          <QuotaProviderMark provider={props.snapshot.provider} size={16} />
          {props.onSelectProvider ? (
            <PopupSelect
              label="Agent"
              testID="quota-provider"
              options={CANONICAL_PROVIDER_ORDER.map((value) => ({ value, label: providerDisplayName(value) }))}
              value={props.snapshot.provider}
              onChange={props.onSelectProvider}
            />
          ) : (
            <Text testID="quota-inspector-title" role="header" class="text-[13px] font-semibold text-foreground line-clamp-1 shrink">
              {providerDisplayName(props.snapshot.provider)}
            </Text>
          )}
          {!narrow() ? plan() : null}
        </>}
        actions={<>
          {!narrow() ? host() : null}
          <If when={props.onOpenDetail}>
            <IconButton testID="quota-inspector-open-detail" variant="pane" icon="externalLink"
              label="Open all providers" hintAlign="end" onPress={props.onOpenDetail} />
          </If>
          <QuotaFixedRefreshSlot
            testID="quota-inspector-refresh-slot"
            buttonTestID="quota-inspector-refresh-btn"
            isRefreshing={props.isRefreshing}
            hidden={props.snapshot.availability === "awaiting_manual_trigger" ||
              (props.snapshot.availability === "unavailable" && props.isRefreshing)}
            label={formatRefreshTooltip(props.snapshot, now())}
            onPress={props.onRefresh}
          />
        </>}
      >
        <If when={narrow()}>
          <View class="flex-row items-center gap-2 min-w-0">
            {host()}
            {plan()}
          </View>
        </If>
        <If when={props.snapshot.accountDisplayLabel} else={
          hasWindows() ? <Text class="text-[11px] text-fg-secondary">Account unconfirmed</Text> : null
        }>
          {(account) => (
            <View class="flex-row items-center gap-1.5 min-w-0">
              <Text
                testID="quota-inspector-account"
                class="flex-1 text-[11px] text-fg-secondary line-clamp-1"
                style={{ textOverflow: "ellipsis-middle" }}
                tooltip={quotaTooltip(accountTooltip(), "bottom", "end")}
              >
                {account()}
              </Text>
              <If when={props.snapshot.identityConfidence !== "verified"}>
                <Text class="text-[11px] text-fg-secondary shrink-0">
                  {props.snapshot.identityConfidence === "inferred" ? "inferred" : "unconfirmed"}
                </Text>
              </If>
            </View>
          )}
        </If>
      </InspectorContext>
      <View class="h-px bg-separator" />
      <If when={hasWindows()}>
        <InspectorHeading title="Usage limits" trailing={
          <QuotaProvenanceBadge
            testID="quota-inspector-provenance"
            provenance={props.snapshot.provenance}
            stale={props.snapshot.isStale}
          />
        } />
      </If>
      <View class="px-3 gap-2.5 min-w-0" style={{ paddingTop: hasWindows() ? 0 : 12 }}>
        {/* Body: quota windows (preserving cached data on disconnect/error) or passive state */}
        <If
          when={showWindowList()}
          else={
            <QuotaUnavailableBody
              snapshot={props.snapshot}
              isRefreshing={props.isRefreshing}
              onRefresh={props.snapshot.availability === "awaiting_manual_trigger" ? props.onRefresh : undefined}
              testIDPrefix="quota-inspector"
            />
          }
        >
          <View class="w-full min-w-0 gap-2.5">
            <If when={props.snapshot.connectionState === "disconnected"}>
              <QuotaStatusHint
                testID="quota-inspector-disconnected-banner"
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
              <View class="w-full min-w-0 gap-4 rounded-(--radius-card) bg-pane border border-pane-border p-2.5">
                <Each of={props.snapshot.windows} key={(w) => w.id}>
                  {(w) => (
                    <QuotaWindowRow inspector
                      testID={`quota-window-${w().id}`}
                      window={w()}
                      nowMs={now()}
                      narrow={narrow()}
                    />
                  )}
                </Each>
              </View>
            </If>

            <QuotaExtrasRows snapshot={props.snapshot} testIDPrefix="quota-inspector" />

            <If when={props.snapshot.connectionState !== "disconnected" && props.snapshot.refreshError}>
              {(err) => (
                <QuotaStatusHint
                  testID="quota-inspector-refresh-error"
                  tone="warning"
                  icon="warning"
                  message={`Refresh failed: ${err()}`}
                />
              )}
            </If>
          </View>
        </If>

        {/* Footer: refreshed age, clock time, and source */}
        <If when={relativeAge() || sourceCaption()}>
          <View class="flex-row items-center justify-between gap-2 pt-0.5 min-w-0">
            <Text
              testID="quota-inspector-updated"
              class="flex-1 text-[11px] text-fg-secondary"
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
              <If when={!narrow() ? sourceCaption() : null}>
                {(src) => (
                  <Text
                    class="text-[11px] text-fg-secondary shrink-0"
                    style={{ flexShrink: 0, numberOfLines: 1 }}
                  >
                    {src()}
                  </Text>
                )}
              </If>
              <If when={clockTime()}>
                {(clock) => (
                  <Text
                    class="text-[11px] text-fg-secondary shrink-0"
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
    </View>
  );
}
