// Right-Inspector single-provider view for OMG 1.x Agent Quota.
//
// Designed for narrow right-side Inspector panels (tested down to 220px–260px)
// with the unified 32pt `InspectorSectionHeader` + `InspectorPillSwitch`,
// transparent surface inheritance, clean typographic hierarchy, fixed-box
// refresh anti-jitter, passive read-only Claude/Antigravity hints, and tabular
// numerals throughout.

import { Scroll, signal, Text, View } from "nsh";
import { IconButton } from "../../../ui";
import { InspectorPillSwitch, InspectorRemoteBadge, InspectorSectionHeader } from "../../../ui/inspector";
import {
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
  /** Pin `InspectorSectionHeader` above an internal vertical `<Scroll>` body
   * when mounted inside a bounded `flex-1` Inspector panel. */
  scrollable?: boolean;
  testID?: string;
}

const INSPECTOR_NARROW_BREAKPOINT = 280;
const PROVIDER_PILLS = [
  { value: "codex" as const, label: "Codex", accessibilityLabel: "Codex" },
  { value: "claude" as const, label: "Claude", accessibilityLabel: "Claude" },
  { value: "antigravity" as const, label: "Agy", accessibilityLabel: "Antigravity", tooltip: "Antigravity" },
] as const;

export function InspectorQuotaView(props: InspectorQuotaViewProps) {
  const measuredWidth = signal<number | null>(null);
  const now = () => props.nowMs ?? Date.now();
  const effectiveWidth = () => props.width ?? measuredWidth() ?? 348;
  const narrow = () => effectiveWidth() < INSPECTOR_NARROW_BREAKPOINT;

  const hasWindows = () => props.snapshot.windows.length > 0;
  const showWindowList = () =>
    props.snapshot.availability === "available" || hasWindows();

  const updatedTimestamp = () =>
    props.snapshot.lastSuccessAt ?? props.snapshot.fetchedAt;

  const relativeAge = () => formatRelativeAge(updatedTimestamp(), now());
  const clockTime = () => formatClockTime(updatedTimestamp());
  const sourceCaption = () => formatSourceCaption(props.snapshot.source);

  const isRemote = () =>
    !!props.snapshot.hostLabel || props.snapshot.hostKey.startsWith("remote:");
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

  const hasMetadataCaption = () =>
    Boolean(
      props.snapshot.planLabel ||
      props.snapshot.accountDisplayLabel ||
      isRemote() ||
      hasWindows(),
    );

  const body = () => (
    <View class="px-3 pt-1 pb-3 gap-2.5 min-w-0">
      {/* Quiet single-line metadata caption inside body (remote badge ONLY when remote SSH) */}
      <If when={hasMetadataCaption()}>
        <View class="flex-row items-center gap-1.5 min-w-0">
          <If when={props.snapshot.planLabel}>
            {(planLabel) => (
              <Text
                testID="quota-inspector-plan"
                class="text-[11.5px] font-medium text-fg-secondary line-clamp-1 shrink-0"
                tooltip={quotaTooltip(planLabel(), "bottom", "end")}
              >
                {planLabel()}
              </Text>
            )}
          </If>
          <If when={props.snapshot.accountDisplayLabel} else={
            hasWindows() ? (
              <>
                {props.snapshot.planLabel ? <Text class="text-[11.5px] text-fg-muted shrink-0">·</Text> : null}
                <Text class="flex-1 text-[11.5px] text-fg-muted line-clamp-1">Account unconfirmed</Text>
              </>
            ) : null
          }>
            {(account) => (
              <>
                {props.snapshot.planLabel ? <Text class="text-[11.5px] text-fg-muted shrink-0">·</Text> : null}
                <Text
                  testID="quota-inspector-account"
                  class="flex-1 text-[11.5px] text-fg-muted line-clamp-1"
                  style={{ textOverflow: "ellipsis-middle" }}
                  tooltip={quotaTooltip(accountTooltip(), "bottom", "end")}
                >
                  {account()}
                </Text>
                <If when={!narrow() && props.snapshot.identityConfidence !== "verified"}>
                  <Text class="text-[10px] text-fg-muted shrink-0">
                    {props.snapshot.identityConfidence === "inferred" ? "inferred" : "unconfirmed"}
                  </Text>
                </If>
              </>
            )}
          </If>
          {isRemote() ? (
            <InspectorRemoteBadge
              testID="quota-inspector-host"
              host={remoteHost()}
              unavailable={props.snapshot.connectionState === "disconnected"}
              maxWidth={
                props.snapshot.planLabel || props.snapshot.accountDisplayLabel || hasWindows()
                  ? narrow() ? 96 : 124
                  : 200
              }
            />
          ) : null}
        </View>
      </If>

      {/* Body: quota windows rendered directly on the shared surface (no nested bordered card) */}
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
        <View class="w-full min-w-0 gap-3">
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
            <View class="w-full min-w-0">
              <Each of={props.snapshot.windows} key={(w) => w.id}>
                {(w, idx) => (
                  <View class={idx() > 0 ? "pt-3.5 mt-3.5 border-t border-separator/50" : ""}>
                    <QuotaWindowRow
                      inspector
                      testID={`quota-window-${w().id}`}
                      window={w()}
                      nowMs={now()}
                      narrow={narrow()}
                    />
                  </View>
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
        <View class="flex-row items-center justify-between gap-2 pt-1 min-w-0">
          <Text
            testID="quota-inspector-updated"
            class="flex-1 text-[11px] text-fg-muted"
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
                  class="text-[11px] text-fg-muted shrink-0"
                  style={{ flexShrink: 0, numberOfLines: 1 }}
                >
                  {src()}
                </Text>
              )}
            </If>
            <If when={clockTime()}>
              {(clock) => (
                <Text
                  class="text-[11px] text-fg-muted shrink-0"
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
          <If
            when={props.onSelectProvider}
            else={
              <>
                <QuotaProviderMark provider={props.snapshot.provider} size={14} />
                <Text
                  testID="quota-inspector-title"
                  role="header"
                  class="text-[13px] font-medium text-foreground line-clamp-1 shrink"
                >
                  {providerDisplayName(props.snapshot.provider)}
                </Text>
              </>
            }
          >
            {(select) => (
              <InspectorPillSwitch
                testID="quota-provider"
                label="Agent"
                options={PROVIDER_PILLS}
                value={props.snapshot.provider}
                compact={effectiveWidth() < 280}
                onChange={select()}
              />
            )}
          </If>
        }
        trailing={
          <>
            <If when={hasWindows()}>
              <QuotaProvenanceBadge
                testID="quota-inspector-provenance"
                provenance={props.snapshot.provenance}
                stale={props.snapshot.isStale}
                dotOnly={!!props.onSelectProvider && effectiveWidth() < 236}
                compact={!!props.onSelectProvider && effectiveWidth() < 300}
              />
            </If>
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
              isRefreshing={props.isRefreshing}
              hidden={
                props.snapshot.availability === "awaiting_manual_trigger" ||
                (props.snapshot.availability === "unavailable" && props.isRefreshing)
              }
              label={formatRefreshTooltip(props.snapshot, now())}
              onPress={props.onRefresh}
            />
          </>
        }
      />

      {props.scrollable ? (
        <Scroll class="flex-1 min-h-0" testID="quota-inspector-scroll">
          {body()}
        </Scroll>
      ) : (
        body()
      )}
    </View>
  );
}
