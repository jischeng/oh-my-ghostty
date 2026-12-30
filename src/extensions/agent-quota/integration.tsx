// The Inspector is the lifetime of a quota subscription. Follow the same
// immutable PaneTarget as Git. All registered providers (built-ins + external
// plugin providers) run in isolated per-host-per-provider controllers and
// render together in one unified vertical scroll column, auto-hiding any
// provider unavailable on the focused host.

import { cleanup, computed, effect, linkedSignal, signal, Storage, untracked, View } from "nsh";
import { InspectorNote, type IconName } from "../../ui";
import { runPaneCommand } from "../../nex/actions";
import { focusedPaneId, focusedPaneTarget, paneInfo, status } from "../../nex/client";
import { sshTarget } from "../../nex/types";
import { openSettings, windowFocused } from "../../state/ui";
import { isQuotaSnapshotVisible, makeHostKey } from "./format";
import {
  createNshStorageAdapter,
  createRemoteRuntimeHostAdapter,
  inferProviderFromPane,
  targetFromRemoteRuntime,
} from "./host";
import { registeredQuotaProviders, type RegisteredQuotaProvider } from "./registry";
import { createAgentQuotaController } from "./store";
import type {
  AgentQuotaController,
  AgentQuotaProviderId,
  AgentQuotaSnapshot,
  RemoteRuntimePaneTarget,
} from "./types";
import { InspectorQuotaView } from "./ui/InspectorView";

const MAX_QUOTA_CACHE_ENTRIES = 48;

/** Target-keyed pure-data snapshot cache for zero-flash Inspector tab switching
 * across ALL visible providers. Keyed strictly by
 * `serverGeneration:pane:generation:location::provider` so hosts and sessions
 * can never bleed into each other. */
const quotaSnapshotCache = new Map<string, AgentQuotaSnapshot>();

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
  if (!isQuotaSnapshotVisible(snap)) {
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
  // Antigravity uses read-only `agy usage --json` and auto-refreshes cleanly
  // on panel open + TTL without requiring manual trigger.
  void props.antigravityManualQuota;
  return (
    <QuotaPanel
      current={focusedPaneTarget}
      run={runPaneCommand}
      activeProvider={inferProviderFromPane(paneInfo(focusedPaneId()))}
      focused={windowFocused()}
      antigravityManualQuota={false}
      unavailable={unavailable().text}
      unavailableIcon={unavailable().icon}
      unavailableTitle={unavailable().title}
      unavailableAction={unavailable().action}
    />
  );
}

interface MountedProviderSlot {
  readonly entry: RegisteredQuotaProvider;
  readonly controller: AgentQuotaController;
  readonly unsubscribe: () => void;
  readonly refresh: () => void;
}

export function QuotaPanel(props: {
  current: () => RemoteRuntimePaneTarget | null;
  run: typeof runPaneCommand;
  activeProvider: AgentQuotaProviderId | null;
  focused: boolean;
  /** Kept optional for caller compatibility; Antigravity auto-refreshes via `agy usage --json`. */
  antigravityManualQuota?: boolean;
  unavailable: string;
  unavailableIcon?: IconName;
  unavailableTitle?: string;
  unavailableAction?: { label: string; onPress: () => void; testID?: string };
}) {
  const snapshotsMap = linkedSignal<Record<string, AgentQuotaSnapshot>>(() => {
    const target = props.current();
    if (!target) return {};
    const seeded: Record<string, AgentQuotaSnapshot> = {};
    for (const entry of untracked(registeredQuotaProviders)) {
      const hit = readQuotaCache(target, entry.id);
      if (hit) seeded[entry.id] = hit;
    }
    return seeded;
  });
  const refreshingMap = linkedSignal<Record<string, boolean>>(() => {
    const target = props.current();
    if (!target) return {};
    const initial: Record<string, boolean> = {};
    for (const entry of untracked(registeredQuotaProviders)) {
      initial[entry.id] = !readQuotaCache(target, entry.id);
    }
    return initial;
  });
  const now = signal(Date.now());

  effect(() => {
    const target = props.current();
    const scope = targetFromRemoteRuntime(target);
    if (!target || !scope) {
      untracked(() => refreshAction.set(null));
      return;
    }

    const slots = new Map<AgentQuotaProviderId, MountedProviderSlot>();

    const updateRefreshAction = () => {
      if (props.current() !== target || slots.size === 0) {
        refreshAction.set(null);
        return;
      }
      const busyMap = untracked(refreshingMap);
      let anyIdle = false;
      for (const [id, slot] of slots.entries()) {
        if (slot.controller.isEnabled() && !busyMap[id]) {
          anyIdle = true;
          break;
        }
      }
      if (!anyIdle) {
        refreshAction.set(null);
        return;
      }
      refreshAction.set(() => {
        if (props.current() !== target) return;
        for (const slot of slots.values()) {
          slot.refresh();
        }
      });
    };

    const mountProvider = (entry: RegisteredQuotaProvider) => {
      const seededWarm = readQuotaCache(target, entry.id);

      // Real hosts must never substitute local quota for a remote CLI, even
      // for the same email. Keep one isolated controller + Storage key per
      // host and provider.
      const host = createRemoteRuntimeHostAdapter({
        getFocusedTarget: () => (props.current() === target ? target : null),
        runPaneCommand: (captured, argv, timeout) => props.run(captured, argv, timeout),
        storage: createNshStorageAdapter(
          Storage,
          `omg.agentQuota.v2.${entry.id}.${encodeURIComponent(makeHostKey(scope))}`,
        ),
      });

      const controller = createAgentQuotaController({
        host,
        providers: [entry.provider],
        initialTarget: scope,
        initialVisible: false,
        initialFocused: untracked(() => props.focused),
        settings: { antigravityManualQuota: false },
      });

      const refresh = () => {
        if (
          controller.isEnabled() &&
          props.current() === target &&
          !controller.isRefreshing(entry.id)
        ) {
          void controller.refresh(entry.id);
        }
      };

      const unsubscribe = controller.subscribe((state) => {
        if (props.current() !== target || !slots.has(entry.id)) return;
        const actuallyRefreshing = state.refreshingProviders.has(entry.id);
        const busy = seededWarm ? actuallyRefreshing : !state.visible || actuallyRefreshing;
        const incoming = state.snapshots[entry.id];
        if (incoming) {
          const isHydratingPlaceholder =
            !state.visible && incoming.availability === "unavailable" && incoming.windows.length === 0;
          const isAccountCheckPlaceholder =
            actuallyRefreshing &&
            incoming.availability === "unavailable" &&
            incoming.reason === "Checking the signed-in account…";
          if (!seededWarm || (!isHydratingPlaceholder && !isAccountCheckPlaceholder)) {
            snapshotsMap.update((prev) => ({ ...prev, [entry.id]: incoming }));
            if (state.visible && !isAccountCheckPlaceholder) {
              writeQuotaCache(target, entry.id, incoming);
            }
          }
        }
        refreshingMap.update((prev) =>
          prev[entry.id] === busy ? prev : { ...prev, [entry.id]: busy },
        );
        now.set(Date.now());
        updateRefreshAction();
      });

      slots.set(entry.id, { entry, controller, unsubscribe, refresh });
      untracked(() => controller.enable());
      // Hydrate persisted cache before the first inspect so warm snapshots
      // avoid redundant probes while closed controllers cannot start late work.
      void controller.hydrateFromStorage().then(() => controller.setVisible(true));
    };

    // Reactively mount/unmount providers as external plugins register or dispose.
    effect(() => {
      const registered = registeredQuotaProviders();
      const nextById = new Map(registered.map((e) => [e.id, e]));

      untracked(() => {
        for (const [id, slot] of Array.from(slots.entries())) {
          const next = nextById.get(id);
          if (!next || next !== slot.entry) {
            slot.unsubscribe();
            slot.controller.dispose();
            slots.delete(id);
            if (!next) {
              snapshotsMap.update((prev) => {
                if (!(id in prev)) return prev;
                const copy = { ...prev };
                delete copy[id];
                return copy;
              });
              refreshingMap.update((prev) => {
                if (!(id in prev)) return prev;
                const copy = { ...prev };
                delete copy[id];
                return copy;
              });
            }
          }
        }

        for (const entry of registered) {
          if (!slots.has(entry.id)) {
            mountProvider(entry);
          }
        }

        updateRefreshAction();
      });
    });

    effect(() => {
      const focused = props.focused;
      untracked(() => {
        for (const slot of slots.values()) {
          slot.controller.setWindowFocused(focused);
        }
      });
    });

    cleanup(() => {
      for (const slot of slots.values()) {
        slot.unsubscribe();
        slot.controller.dispose();
      }
      slots.clear();
      refreshAction.set(null);
    });
  });

  const orderedSnapshots = computed<readonly AgentQuotaSnapshot[]>(() => {
    const map = snapshotsMap();
    const list: AgentQuotaSnapshot[] = [];
    for (const entry of registeredQuotaProviders()) {
      const snap = map[entry.id];
      if (snap) list.push(snap);
    }
    return list;
  });

  const refreshingProviders = computed<ReadonlySet<string>>(() => {
    const busy = refreshingMap();
    const set = new Set<string>();
    for (const [id, active] of Object.entries(busy)) {
      if (active) set.add(id);
    }
    return set;
  });

  const remoteHostLabel = computed<string | undefined>(() => {
    const target = props.current();
    if (!target || target.location === "Local") return undefined;
    return target.location.Ssh.host;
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
        <InspectorQuotaView
          scrollable
          snapshots={orderedSnapshots()}
          refreshingProviders={refreshingProviders()}
          isRefreshing={refreshingProviders().size > 0}
          hostLabel={remoteHostLabel()}
          nowMs={now()}
          onRefresh={refreshAgentQuota}
        />
      </If>
    </View>
  );
}
