// Standalone NSH UI test harness for OMG 1.x Agent Quota views.
//
// Renders CompactQuotaView, InspectorQuotaView, and DetailQuotaView with
// switchable view mode, sanitized scenario/state, provenance override,
// container width (220/260/340/560), theme (dark/light/transparent glass),
// and refreshing toggle for anti-jitter geometry checks.

import { computed, mount, Scroll, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { buildQuotaWindow } from "../src/extensions/agent-quota/format";
import { registerQuotaProvider } from "../src/extensions/agent-quota/registry";
import type {
  AgentQuotaProviderId,
  AgentQuotaSnapshot,
  QuotaProvenance,
} from "../src/extensions/agent-quota/types";
import { CompactQuotaView } from "../src/extensions/agent-quota/ui/CompactView";
import { DetailQuotaView } from "../src/extensions/agent-quota/ui/DetailView";
import { InspectorQuotaView } from "../src/extensions/agent-quota/ui/InspectorView";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings, setSetting } from "../src/state/settings";
import { color, translucent } from "../src/ui";
import {
  ANTIGRAVITY_MOCK_MULTI_GROUP,
  CLAUDE_STATUS_LINE_ABSENT,
  CODEX_LIVE_HEALTHY,
  FIXTURE_NOW_MS,
  PROVIDER_UNAVAILABLE,
  QUOTA_UI_SCENARIO_LIST,
  QUOTA_UI_SCENARIOS,
  type QuotaUiScenarioId,
} from "./fixtures/agent-quota/snapshots";

type ViewMode = "compact" | "inspector" | "inspector-stack" | "detail";
type StackMode = "mixed" | "empty";
type ThemeMode = "dark" | "light" | "transparent";
type ProvenanceOverride = "snapshot" | QuotaProvenance;

const WIDTH_PRESETS = [220, 260, 340, 560] as const;

function applyProvenanceOverride(
  snapshot: AgentQuotaSnapshot,
  override: ProvenanceOverride,
): AgentQuotaSnapshot {
  if (override === "snapshot") return snapshot;
  return {
    ...snapshot,
    provenance: override,
    source: override === "mock" ? "mock" : snapshot.source,
    isStale: override === "live" ? false : snapshot.isStale,
  };
}

function HarnessPill(props: {
  label: string;
  active: boolean;
  onPress: () => void;
  testID: string;
}) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.active }}
      onPress={props.onPress}
      class={`h-[20px] px-2 rounded-[5px] items-center justify-center border shrink-0 ${
        props.active
          ? "bg-primary border-primary"
          : "bg-button border-separator hover:bg-tab-hover"
      }`}
      style={{ flexShrink: 0 }}
    >
      <Text
        class={`text-[10px] font-medium ${
          props.active ? "text-primary-foreground" : "text-foreground"
        }`}
        style={{ numberOfLines: 1 }}
      >
        {props.label}
      </Text>
    </View>
  );
}

function AgentQuotaHarness() {
  void loadSettings();
  applyAppearance();

  const viewMode = signal<ViewMode>("inspector");
  const stackMode = signal<StackMode>("mixed");
  const pluginState = signal<"off" | "available" | "unavailable">("off");
  let pluginDisposer: (() => void) | null = null;
  const scenarioId = signal<QuotaUiScenarioId>("healthy");
  const provenanceOverride = signal<ProvenanceOverride>("snapshot");
  const stageWidth = signal<number>(260);
  const themeMode = signal<ThemeMode>("dark");
  const refreshing = signal<boolean>(false);

  const refreshCount = signal(0);
  const lastRefreshProvider = signal("none");
  const selectCount = signal(0);
  const openDetailCount = signal(0);
  const refreshAllCount = signal(0);
  const selectedProvider = signal("none");

  const setThemeMode = (mode: ThemeMode) => {
    themeMode.set(mode);
    if (mode === "light") {
      setSetting("colorScheme", "light");
      setSetting("interfaceStyle", "classic");
    } else if (mode === "transparent") {
      setSetting("colorScheme", "dark");
      setSetting("interfaceStyle", "glass");
    } else {
      setSetting("colorScheme", "dark");
      setSetting("interfaceStyle", "classic");
    }
  };

  const scenario = computed(() => QUOTA_UI_SCENARIOS[scenarioId()]);
  const primarySnapshot = computed(() =>
    applyProvenanceOverride(scenario().primary, provenanceOverride()),
  );
  const detailSnapshots = computed(() =>
    scenario().detailSnapshots.map((snap) =>
      applyProvenanceOverride(snap, provenanceOverride()),
    ),
  );
  const stackSnapshots = computed<readonly AgentQuotaSnapshot[]>(() => {
    const base: AgentQuotaSnapshot[] =
      stackMode() === "empty"
        ? [PROVIDER_UNAVAILABLE, CLAUDE_STATUS_LINE_ABSENT]
        : [CODEX_LIVE_HEALTHY, CLAUDE_STATUS_LINE_ABSENT, ANTIGRAVITY_MOCK_MULTI_GROUP];
    const pState = pluginState();
    if (pState !== "off") {
      base.push(
        pState === "available"
          ? {
              provider: "cursor",
              hostKey: "local",
              availability: "available",
              provenance: "live",
              source: "cli",
              accountEmail: "dev@cursor.example",
              accountId: "dev@cursor.example",
              accountDisplayLabel: "dev@cursor.example",
              identityConfidence: "verified",
              planLabel: "Pro",
              windows: [
                buildQuotaWindow({
                  id: "fast",
                  label: "Fast Requests",
                  shortLabel: "fast",
                  kind: "other",
                  usedPercent: 36,
                  resetsAt: FIXTURE_NOW_MS + 3 * 3_600_000,
                }),
              ],
              fetchedAt: FIXTURE_NOW_MS - 60_000,
              lastSuccessAt: FIXTURE_NOW_MS - 60_000,
              isStale: false,
            }
          : {
              provider: "cursor",
              hostKey: "local",
              availability: "unavailable",
              provenance: "live",
              identityConfidence: "unconfirmed",
              windows: [],
              isStale: false,
              reason: "Not configured",
            },
      );
    }
    return base.map((snap) => applyProvenanceOverride(snap, provenanceOverride()));
  });

  const setPlugin = (next: "off" | "available" | "unavailable") => {
    if (next === "off") {
      pluginDisposer?.();
      pluginDisposer = null;
      pluginState.set("off");
      return;
    }
    if (!pluginDisposer) {
      pluginDisposer = registerQuotaProvider({
        id: "cursor",
        title: "Cursor Pro",
        icon: "globe",
        order: 40,
        fetch: () => null,
      });
    }
    pluginState.set(next);
  };
  const refreshingSet = computed<ReadonlySet<string>>(() => {
    if (!refreshing()) return new Set<string>();
    return new Set<string>([
      primarySnapshot().provider,
      ...detailSnapshots().map((s) => s.provider),
    ]);
  });

  const handleRefresh = (provider: AgentQuotaProviderId) => {
    refreshCount.update((n) => n + 1);
    lastRefreshProvider.set(provider);
  };

  const handleSelect = () => {
    selectCount.update((n) => n + 1);
  };

  const handleOpenDetail = () => {
    openDetailCount.update((n) => n + 1);
  };

  const handleRefreshAll = () => {
    refreshAllCount.update((n) => n + 1);
  };

  const handleSelectProvider = (provider: AgentQuotaProviderId) => {
    selectedProvider.set(provider);
  };

  const stageGroundStyle = () => {
    if (themeMode() === "transparent") {
      return {
        width: stageWidth(),
        backgroundColor: translucent(color("chrome"), 0.55),
        borderColor: color("glass-rim"),
      };
    }
    return {
      width: stageWidth(),
      backgroundColor: color("chrome"),
      borderColor: color("pane-border"),
    };
  };

  return (
    <Window id="main" title="OMG Agent Quota Harness">
      <View testID="quota-harness-root" class="flex-1 bg-background p-2.5 gap-2">
        {/* Control bar */}
        <View class="gap-1.5 pb-1.5 border-b border-separator">
          <View class="flex-row items-center flex-wrap gap-1.5">
            <Text class="text-[10px] font-semibold text-fg-muted">View:</Text>
            {(["compact", "inspector", "inspector-stack", "detail"] as const).map((m) => (
              <HarnessPill
                testID={`harness-mode-${m}`}
                label={m}
                active={viewMode() === m}
                onPress={() => viewMode.set(m)}
              />
            ))}
            <HarnessPill
              testID="harness-stack-mixed"
              label="Stack:Mixed"
              active={stackMode() === "mixed"}
              onPress={() => stackMode.set("mixed")}
            />
            <HarnessPill
              testID="harness-stack-empty"
              label="Stack:Empty"
              active={stackMode() === "empty"}
              onPress={() => stackMode.set("empty")}
            />
            <HarnessPill
              testID="harness-plugin-avail"
              label="Plugin:On"
              active={pluginState() === "available"}
              onPress={() => setPlugin("available")}
            />
            <HarnessPill
              testID="harness-plugin-unavail"
              label="Plugin:Unavail"
              active={pluginState() === "unavailable"}
              onPress={() => setPlugin("unavailable")}
            />
            <HarnessPill
              testID="harness-plugin-off"
              label="Plugin:Dispose"
              active={pluginState() === "off"}
              onPress={() => setPlugin("off")}
            />

            <Text class="text-[10px] font-semibold text-fg-muted ml-1">Width:</Text>
            {WIDTH_PRESETS.map((w) => (
              <HarnessPill
                testID={`harness-width-${w}`}
                label={`${w}px`}
                active={stageWidth() === w}
                onPress={() => stageWidth.set(w)}
              />
            ))}

            <Text class="text-[10px] font-semibold text-fg-muted ml-1">Theme:</Text>
            {(["dark", "light", "transparent"] as const).map((t) => (
              <HarnessPill
                testID={`harness-theme-${t}`}
                label={t}
                active={themeMode() === t}
                onPress={() => setThemeMode(t)}
              />
            ))}

            <Text class="text-[10px] font-semibold text-fg-muted ml-1">Prov:</Text>
            {(["snapshot", "live", "cached", "mock"] as const).map((p) => (
              <HarnessPill
                testID={`harness-prov-${p}`}
                label={p}
                active={provenanceOverride() === p}
                onPress={() => provenanceOverride.set(p)}
              />
            ))}

            <HarnessPill
              testID="harness-toggle-refreshing"
              label={refreshing() ? "Refreshing: ON" : "Refreshing: OFF"}
              active={refreshing()}
              onPress={() => refreshing.update((v) => !v)}
            />
          </View>

          <View class="flex-row items-center flex-wrap gap-1">
            <Text class="text-[10px] font-semibold text-fg-muted">Scenario:</Text>
            {QUOTA_UI_SCENARIO_LIST.map((sc) => (
              <HarnessPill
                testID={`harness-scenario-${sc.id}`}
                label={sc.label}
                active={scenarioId() === sc.id}
                onPress={() => scenarioId.set(sc.id)}
              />
            ))}
          </View>

          {/* Callback telemetry for automated headless assertions */}
          <View class="flex-row items-center flex-wrap gap-3">
            <Text testID="harness-refresh-count" class="font-mono text-[10px] text-fg-muted">
              {`refresh:${refreshCount()}`}
            </Text>
            <Text testID="harness-last-refresh" class="font-mono text-[10px] text-fg-muted">
              {`lastRefresh:${lastRefreshProvider()}`}
            </Text>
            <Text testID="harness-select-count" class="font-mono text-[10px] text-fg-muted">
              {`select:${selectCount()}`}
            </Text>
            <Text testID="harness-open-detail-count" class="font-mono text-[10px] text-fg-muted">
              {`openDetail:${openDetailCount()}`}
            </Text>
            <Text testID="harness-refresh-all-count" class="font-mono text-[10px] text-fg-muted">
              {`refreshAll:${refreshAllCount()}`}
            </Text>
            <Text testID="harness-selected-provider" class="font-mono text-[10px] text-fg-muted">
              {`selectedProvider:${selectedProvider()}`}
            </Text>
          </View>
        </View>

        {/* Measured stage */}
        <Scroll class="flex-1">
          <View class="items-start py-1">
            <View
              testID="quota-stage"
              class="rounded-[10px] border overflow-hidden"
              style={stageGroundStyle()}
            >
              <If when={viewMode() === "compact"}>
                <View class="p-1.5">
                  <CompactQuotaView
                    snapshot={primarySnapshot()}
                    isRefreshing={refreshing()}
                    nowMs={FIXTURE_NOW_MS}
                    width={stageWidth() - 12}
                    onSelect={handleSelect}
                    onRefresh={handleRefresh}
                  />
                </View>
              </If>
              <If when={viewMode() === "inspector"}>
                <InspectorQuotaView
                  snapshot={primarySnapshot()}
                  isRefreshing={refreshing()}
                  nowMs={FIXTURE_NOW_MS}
                  width={stageWidth()}
                  onRefresh={() => handleRefresh(primarySnapshot().provider)}
                  onOpenDetail={handleOpenDetail}
                />
              </If>
              <If when={viewMode() === "inspector-stack"}>
                <InspectorQuotaView
                  snapshots={stackSnapshots()}
                  isRefreshing={refreshing()}
                  nowMs={FIXTURE_NOW_MS}
                  width={stageWidth()}
                  onRefresh={handleRefreshAll}
                />
              </If>
              <If when={viewMode() === "detail"}>
                <DetailQuotaView
                  snapshots={detailSnapshots()}
                  activeProvider={scenario().activeProvider}
                  refreshingProviders={refreshingSet()}
                  nowMs={FIXTURE_NOW_MS}
                  width={stageWidth()}
                  onRefresh={handleRefresh}
                  onRefreshAll={handleRefreshAll}
                  onSelectProvider={handleSelectProvider}
                />
              </If>
            </View>
          </View>
        </Scroll>
      </View>
    </Window>
  );
}

mount(AgentQuotaHarness);
