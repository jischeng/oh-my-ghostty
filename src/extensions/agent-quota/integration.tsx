// The Inspector is the lifetime of a quota subscription. Follow the same
// immutable PaneTarget as Git. Only the selected provider gets to run.
import { cleanup, computed, effect, linkedSignal, Scroll, signal, Storage, untracked } from "nsh";
import { InspectorNote } from "../../ui";
import { runPaneCommand } from "../../nex/actions";
import { focusedPaneId, focusedPaneTarget, paneInfo, status } from "../../nex/client";
import { sshTarget } from "../../nex/types";
import { windowFocused } from "../../state/ui";
import { makeHostKey } from "./format";
import { createNshStorageAdapter, createRemoteRuntimeHostAdapter, inferProviderFromPane, targetFromRemoteRuntime } from "./host";
import { createBuiltInQuotaProviders } from "./providers/index";
import { createAgentQuotaController } from "./store";
import type { AgentQuotaProviderId, AgentQuotaSnapshot, RemoteRuntimePaneTarget } from "./types";
import { InspectorQuotaView } from "./ui/InspectorView";

const providers = createBuiltInQuotaProviders();

// Commands can never refresh a provider left behind by a focus change or
// start probes while this panel is unmounted.
const refreshAction = signal<(() => void) | null>(null);

export function canRefreshAgentQuota() {
  return refreshAction() !== null;
}

export function refreshAgentQuota() {
  refreshAction()?.();
}

function unavailableReason() {
  if (status().state !== "connected") return "Waiting for the session server…";
  const pane = paneInfo(focusedPaneId());
  if (!pane || pane.exited != null) return "Select a running terminal.";
  const ssh = sshTarget(pane);
  if (ssh) return `Waiting for a verified connection to ${ssh.host}…`;
  if (pane.context.location === "Unknown") return "Use Connect via OMG SSH to check remote quota.";
  return "Waiting for a verified working directory…";
}

export function AgentQuotaInspector(props: { antigravityManualQuota?: boolean }) {
  return (
    <QuotaPanel
      current={focusedPaneTarget}
      run={runPaneCommand}
      activeProvider={inferProviderFromPane(paneInfo(focusedPaneId()))}
      focused={windowFocused()}
      antigravityManualQuota={props.antigravityManualQuota ?? true}
      unavailable={unavailableReason()}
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
}) {
  const currentPane = computed(() => props.current()?.pane);
  const active = computed(() => props.activeProvider);
  const choice = linkedSignal(() => {
    currentPane();
    return active();
  });
  const provider = computed(() => providers.find((p) => p.id === choice()) ?? providers[0]!);
  const snapshot = linkedSignal<AgentQuotaSnapshot | null>(() => {
    props.current();
    provider();
    return null;
  });
  const refreshing = signal(false);
  const now = signal(Date.now());

  effect(() => {
    const selected = provider();
    const target = props.current();
    const scope = targetFromRemoteRuntime(target);
    if (!target || !scope) return;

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
      const busy = !state.visible || state.refreshingProviders.has(selected.id);
      snapshot.set(state.snapshots[selected.id]!);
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
    <Scroll class="flex-1" testID="agent-quota-inspector">
      <If when={snapshot()} else={
        <InspectorNote testID="agent-quota-unavailable" icon="activity" text={props.unavailable} />
      }>
        {(data) => (
          <InspectorQuotaView
            snapshot={data()}
            nowMs={now()}
            isRefreshing={refreshing()}
            onRefresh={refreshAgentQuota}
            onSelectProvider={(id) => choice.set(id)}
          />
        )}
      </If>
    </Scroll>
  );
}
