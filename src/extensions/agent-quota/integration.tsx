// The Inspector is the lifetime of a quota subscription. Follow the same
// immutable PaneTarget as Git. Only the selected provider gets to run.
import { cleanup, computed, effect, linkedSignal, signal, Storage, untracked, View } from "nsh";
import { InspectorNote, type IconName } from "../../ui";
import { runPaneCommand } from "../../nex/actions";
import { focusedPaneId, focusedPaneTarget, paneInfo, status } from "../../nex/client";
import { sshTarget } from "../../nex/types";
import { openSettings, windowFocused } from "../../state/ui";
import { makeHostKey } from "./format";
import { createNshStorageAdapter, createRemoteRuntimeHostAdapter, inferProviderFromPane, targetFromRemoteRuntime } from "./host";
import { createBuiltInQuotaProviders } from "./providers/index";
import { createAgentQuotaController } from "./store";
import type { AgentQuotaProviderId, AgentQuotaSnapshot, RemoteRuntimePaneTarget } from "./types";
import { InspectorQuotaView } from "./ui/InspectorView";

const providers = createBuiltInQuotaProviders();

const MAX_QUOTA_CACHE_ENTRIES = 16;
const MAX_CHOICE_CACHE_ENTRIES = 8;

/** Target-keyed pure-data snapshot cache for zero-flash Inspector tab switching.
 * Keyed strictly by serverGeneration:pane:generation:location::provider so hosts
 * and sessions can never bleed into each other. */
const quotaSnapshotCache = new Map<string, AgentQuotaSnapshot>();
const quotaChoiceCache = new Map<string, AgentQuotaProviderId>();

function targetIdentityKey(target: RemoteRuntimePaneTarget): string {
  const loc =
    target.location === "Local"
      ? "local"
      : `ssh:${target.location.Ssh.host}:${target.location.Ssh.session}`;
  return `${target.serverGeneration}:${target.pane}:${target.generation}:${loc}`;
}

function quotaCacheKey(target: RemoteRuntimePaneTarget, providerId: AgentQuotaProviderId): string {
  return `${targetIdentityKey(target)}::${providerId}`;
}

function readQuotaCache(
  target: RemoteRuntimePaneTarget | null,
  providerId: AgentQuotaProviderId,
): AgentQuotaSnapshot | null {
  if (!target) return null;
  const key = quotaCacheKey(target, providerId);
  const hit = quotaSnapshotCache.get(key);
  if (!hit) return null;
  quotaSnapshotCache.delete(key);
  quotaSnapshotCache.set(key, hit);
  return hit.provenance === "mock" ? hit : { ...hit, provenance: "cached" };
}

function writeQuotaCache(
  target: RemoteRuntimePaneTarget,
  providerId: AgentQuotaProviderId,
  snap: AgentQuotaSnapshot,
) {
  const key = quotaCacheKey(target, providerId);
  if (snap.availability === "unavailable" && snap.windows.length === 0) {
    quotaSnapshotCache.delete(key);
    return;
  }
  quotaSnapshotCache.delete(key);
  quotaSnapshotCache.set(key, snap);
  while (quotaSnapshotCache.size > MAX_QUOTA_CACHE_ENTRIES) {
    const oldest = quotaSnapshotCache.keys().next().value;
    if (oldest === undefined) break;
    quotaSnapshotCache.delete(oldest);
  }
}

function rememberChoice(target: RemoteRuntimePaneTarget | null, providerId: AgentQuotaProviderId) {
  if (!target) return;
  const key = targetIdentityKey(target);
  quotaChoiceCache.delete(key);
  quotaChoiceCache.set(key, providerId);
  while (quotaChoiceCache.size > MAX_CHOICE_CACHE_ENTRIES) {
    const oldest = quotaChoiceCache.keys().next().value;
    if (oldest === undefined) break;
    quotaChoiceCache.delete(oldest);
  }
}

// Commands can never refresh a provider left behind by a focus change or
// start probes while this panel is unmounted.
const refreshAction = signal<(() => void) | null>(null);

export function canRefreshAgentQuota() {
  return refreshAction() !== null;
}

export function refreshAgentQuota() {
  refreshAction()?.();
}

function unavailableState(): {
  icon: IconName;
  title?: string;
  text: string;
  action?: { label: string; onPress: () => void; testID?: string };
} {
  if (status().state !== "connected") return { icon: "activity", text: "Waiting for the session server…" };
  const pane = paneInfo(focusedPaneId());
  if (!pane || pane.exited != null) return { icon: "activity", text: "Select a running terminal." };
  const ssh = sshTarget(pane);
  if (ssh) return { icon: "cloud", text: `Waiting for a verified connection to ${ssh.host}…` };
  if (pane.context.location === "Unknown") {
    return {
      icon: "cloud",
      title: "Unmanaged SSH host",
      text: "Add this host in Remote Hosts to enable Files, Git, and Quota.",
      action: {
        label: "Open Remote Hosts",
        testID: "agent-quota-open-remote-hosts",
        onPress: () => openSettings("remote-hosts"),
      },
    };
  }
  return { icon: "activity", text: "Waiting for a verified working directory…" };
}

export function AgentQuotaInspector(props: { antigravityManualQuota?: boolean }) {
  const unavailable = () => unavailableState();
  return (
    <QuotaPanel
      current={focusedPaneTarget}
      run={runPaneCommand}
      activeProvider={inferProviderFromPane(paneInfo(focusedPaneId()))}
      focused={windowFocused()}
      antigravityManualQuota={props.antigravityManualQuota ?? true}
      unavailable={unavailable().text}
      unavailableIcon={unavailable().icon}
      unavailableTitle={unavailable().title}
      unavailableAction={unavailable().action}
    />
  );
}

export function QuotaPanel(props: {
  current: () => RemoteRuntimePaneTarget | null;
  run: typeof runPaneCommand;
  activeProvider: AgentQuotaProviderId | null;
  focused: boolean;
  antigravityManualQuota: boolean;
  unavailable: string;
  unavailableIcon?: IconName;
  unavailableTitle?: string;
  unavailableAction?: { label: string; onPress: () => void; testID?: string };
}) {
  const currentPane = computed(() => props.current()?.pane);
  const active = computed(() => props.activeProvider);
  const choice = linkedSignal(() => {
    currentPane();
    const detected = active();
    if (detected) return detected;
    const t = untracked(props.current);
    return t ? (quotaChoiceCache.get(targetIdentityKey(t)) ?? null) : null;
  });
  const provider = computed(() => providers.find((p) => p.id === choice()) ?? providers[0]!);
  const snapshot = linkedSignal<AgentQuotaSnapshot | null>(() => {
    const target = props.current();
    const selected = provider();
    return readQuotaCache(target, selected.id);
  });
  const refreshing = signal(false);
  const now = signal(Date.now());

  effect(() => {
    const selected = provider();
    const target = props.current();
    const scope = targetFromRemoteRuntime(target);
    if (!target || !scope) return;

    const seededWarm = readQuotaCache(target, selected.id);

    // The previous standalone store can share reports for matching verified
    // emails. Real hosts must never substitute local quota for a remote CLI,
    // even for the same email. Use one isolated store per host and provider.
    const host = createRemoteRuntimeHostAdapter({
      getFocusedTarget: () => props.current() === target ? target : null,
      runPaneCommand: (captured, argv, timeout) => props.run(captured, argv, timeout),
      storage: createNshStorageAdapter(Storage,
        `omg.agentQuota.v2.${selected.id}.${encodeURIComponent(makeHostKey(scope))}`),
    });
    const controller = createAgentQuotaController({
      host,
      providers: [selected],
      initialTarget: scope,
      initialVisible: false,
      initialFocused: untracked(() => props.focused),
      settings: { antigravityManualQuota: untracked(() => props.antigravityManualQuota) },
    });
    const refresh = () => {
      if (controller.isEnabled() && props.current() === target && !controller.isRefreshing(selected.id)) {
        void controller.refresh(selected.id);
      }
    };
    const unsubscribe = controller.subscribe((state) => {
      if (props.current() !== target) return;
      const actuallyRefreshing = state.refreshingProviders.has(selected.id);
      const busy = seededWarm ? actuallyRefreshing : (!state.visible || actuallyRefreshing);
      const incoming = state.snapshots[selected.id]!;
      const isHydratingPlaceholder =
        !state.visible && incoming.availability === "unavailable" && incoming.windows.length === 0;
      const isAccountCheckPlaceholder =
        actuallyRefreshing &&
        incoming.availability === "unavailable" &&
        incoming.reason === "Checking the signed-in account…";
      if (!seededWarm || (!isHydratingPlaceholder && !isAccountCheckPlaceholder)) {
        snapshot.set(incoming);
        if (state.visible && !isAccountCheckPlaceholder) {
          writeQuotaCache(target, selected.id, incoming);
        }
      }
      refreshing.set(busy);
      now.set(Date.now());
      refreshAction.set(state.enabled && !busy ? refresh : null);
    });
    untracked(() => controller.enable());
    // Wait for the cache before the first inspect. A closed or replaced
    // controller cannot arm its timer or start a late request.
    void controller.hydrateFromStorage().then(() => controller.setVisible(true));
    effect(() => {
      const focused = props.focused;
      untracked(() => controller.setWindowFocused(focused));
    });
    effect(() => {
      const manual = props.antigravityManualQuota;
      untracked(() => controller.setSettings({ antigravityManualQuota: manual }));
    });
    cleanup(() => {
      unsubscribe();
      controller.dispose();
      refreshAction.set(null);
    });
  });

  return (
    <View class="flex-1 min-h-0" testID="agent-quota-inspector">
      <If
        when={props.current()}
        else={
          <InspectorNote
            testID="agent-quota-unavailable"
            icon={props.unavailableIcon ?? "activity"}
            title={props.unavailableTitle}
            text={props.unavailable}
            action={props.unavailableAction}
          />
        }
      >
        <If when={snapshot()} else={<View class="flex-1" />}>
          {(data) => (
            <InspectorQuotaView
              scrollable
              snapshot={data()}
              nowMs={now()}
              isRefreshing={refreshing()}
              onRefresh={refreshAgentQuota}
              onSelectProvider={(id) => {
                rememberChoice(props.current(), id);
                choice.set(id);
              }}
            />
          )}
        </If>
      </If>
    </View>
  );
}
