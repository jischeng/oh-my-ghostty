// Standalone mountable NSH test harness for Quick Input UI tests (`tests/quick-input-ui.test.tsx`).
// Mounts QuickInputPanel over a mock terminal surface with mock local + SSH panes,
// theme/glass controls, password/disconnect/agent triggers, and live telemetry readouts.

import { cleanup, mount, signal, Storage, Text, View } from "nsh";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings, setSetting, settings } from "../src/state/settings";
import { color, glassGround, glassOn } from "../src/ui";
import { createQuickInputController } from "../src/extensions/quick-input/controller";
import { createMockQuickInputHost } from "../src/extensions/quick-input/hostAdapter";
import { QuickInputPanel } from "../src/extensions/quick-input/QuickInputPanel";
import type {
  DeliveryOptions,
  DeliveryResult,
  DeliveryTargetRequest,
  PaneSnapshot,
  QuickInputConfig,
  QuickInputHost,
} from "../src/extensions/quick-input/types";

interface HarnessOptions {
  autoOpen?: boolean;
  compact?: boolean;
  config?: Partial<QuickInputConfig>;
}

const HARNESS_CONFIG_KEY = "harness.quickInput.options.v1";

function createInitialPanes(): PaneSnapshot[] {
  return [
    {
      paneId: 1,
      tabId: 10,
      sessionId: 100,
      cwd: "/work/app",
      title: "zsh — app",
      name: "local-dev",
      program: "zsh",
      pid: 1001,
      exited: null,
      readonly: false,
      location: "Local",
      connectionState: "Ready",
      contextGeneration: "gen-local-1",
      serverStatus: "connected",
      serverGeneration: 1,
      activity: "Idle",
      activityMessage: null,
      atPrompt: true,
      isPasswordInput: false,
      agentSession: {
        agentId: "claude-1",
        agentEpoch: 1,
        source: "claude",
        phase: "working",
        updatedAt: 1000,
      },
      lastOutputMs: 1000,
    },
    {
      paneId: 2,
      tabId: 10,
      sessionId: 100,
      cwd: "/srv/repo",
      title: "omgd",
      name: null,
      program: "omgd",
      pid: 2002,
      exited: null,
      readonly: false,
      location: { Ssh: { host: "alice@build", session: "pty-remote-1" } },
      connectionState: "Ready",
      contextGeneration: "gen-ssh-1",
      serverStatus: "connected",
      serverGeneration: 1,
      activity: "Working",
      activityMessage: "Running build",
      atPrompt: false,
      isPasswordInput: false,
      agentSession: {
        agentId: "codex-2",
        agentEpoch: 1,
        source: "codex",
        phase: "working",
        updatedAt: 1000,
      },
      lastOutputMs: 1000,
    },
  ];
}

function HarnessButton(props: { testID: string; label: string; onPress: () => void }) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class="h-5 px-1.5 rounded-[4px] bg-button items-center justify-center"
    >
      <Text class="text-[10px] text-foreground">{props.label}</Text>
    </View>
  );
}

function QuickInputHarnessApp() {
  applyAppearance();

  const ready = signal(false);
  const compact = signal(false);
  const activePaneId = signal(1);
  const deliveredCount = signal(0);
  const lastDelivery = signal("none");
  const focusRestoreCount = signal(0);
  const lastFocusRestore = signal("none");
  const passwordActive = signal(false);
  let reconnectSeq = 1;
  let agentEventSeq = 1;

  const mockHost = createMockQuickInputHost({
    initialPanes: createInitialPanes(),
    focusedPaneId: 1,
    initialNow: Date.now(),
  });

  // Bridge host to NSH's real Storage + native timers so headless `nsh test`
  // storage fixtures and waits work seamlessly with QuickInputController.
  const bridgedHost: QuickInputHost = {
    getFocusedPane: () => mockHost.getFocusedPane(),
    getPane: (paneId) => mockHost.getPane(paneId),
    listPanes: () => mockHost.listPanes(),
    subscribePaneChanges: (listener) => mockHost.subscribePaneChanges(listener),
    subscribeAgentEvents: (listener) => mockHost.subscribeAgentEvents(listener),
    deliverText: async (
      target: DeliveryTargetRequest,
      payload: string,
      options: DeliveryOptions,
    ): Promise<DeliveryResult> => {
      const result = await mockHost.deliverText(target, payload, options);
      if (result.ok) {
        deliveredCount.set(mockHost.deliveries.length);
        lastDelivery.set(`${target.paneId}:${payload}`);
      }
      return result;
    },
    isPasswordInput: (paneId) => mockHost.isPasswordInput?.(paneId) ?? false,
    verifyAgentForeground: (paneId, expectedAgentId) =>
      mockHost.verifyAgentForeground
        ? mockHost.verifyAgentForeground(paneId, expectedAgentId)
        : Promise.resolve(true),
    acknowledgeAgentState: (paneId) => mockHost.acknowledgeAgentState?.(paneId),
    restoreTerminalFocus: (paneId) => {
      mockHost.restoreTerminalFocus(paneId);
      focusRestoreCount.set(mockHost.focusRestores.length);
      lastFocusRestore.set(String(paneId ?? activePaneId()));
    },
    onFocusChange: (focused) => mockHost.onFocusChange?.(focused),
    storage: {
      getItem: (key) => Storage.getItem(key),
      setItem: (key, value) => Storage.setItem(key, value),
      removeItem: (key) => Storage.removeItem(key),
    },
    now: () => Date.now(),
    timers: {
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: (id) => clearTimeout(id),
    },
  };

  const controller = createQuickInputController(bridgedHost, {
    preEnterDelayMs: 0,
    multilinePreEnterDelayMs: 0,
    autoDeliverySettleMs: 10,
    persistenceDebounceMs: 20,
  });

  cleanup(() => {
    controller.dispose();
  });

  void (async () => {
    await loadSettings();
    let opts: HarnessOptions = {};
    try {
      const raw = await Storage.getItem(HARNESS_CONFIG_KEY);
      if (raw) opts = JSON.parse(raw) as HarnessOptions;
    } catch {
      // Ignore malformed harness options.
    }
    if (opts.compact) compact.set(true);
    if (opts.config) controller.updateConfig(opts.config);
    await controller.enable();
    if (opts.autoOpen) controller.open({ focus: true });
    ready.set(true);
  })();

  const focusPane = (paneId: number) => {
    activePaneId.set(paneId);
    mockHost.setFocusedPane(paneId);
    const snap = mockHost.getPane(paneId);
    passwordActive.set(!!snap?.isPasswordInput);
  };

  const togglePassword = () => {
    const id = activePaneId();
    const next = !passwordActive();
    passwordActive.set(next);
    mockHost.setPasswordInput(id, next);
  };

  const triggerDisconnect = () => {
    const id = activePaneId();
    mockHost.updatePane(id, { connectionState: "Reconnecting" });
  };

  const triggerReconnect = () => {
    const id = activePaneId();
    reconnectSeq += 1;
    mockHost.updatePane(id, {
      connectionState: "Ready",
      contextGeneration: `gen-reconnected-${id}-${reconnectSeq}`,
    });
  };

  const emitAgentCompleted = () => {
    const id = activePaneId();
    const pane = mockHost.getPane(id);
    const seq = agentEventSeq++;
    mockHost.emitAgentEvent({
      eventId: `evt-${seq}`,
      paneId: id,
      agentId: pane?.agentSession?.agentId ?? `agent-${id}`,
      agentEpoch: pane?.agentSession?.agentEpoch ?? 1,
      turnId: `turn-${seq}`,
      kind: "completed",
      timestamp: Date.now(),
    });
  };

  const toggleEnabled = () => {
    if (controller.enabled()) {
      controller.disable();
    } else {
      void controller.enable();
    }
  };

  const toggleGlass = () => {
    setSetting("interfaceStyle", settings().interfaceStyle === "glass" ? "classic" : "glass");
  };

  return (
    <View
      testID="quick-input-harness"
      class={`flex-1 flex-col ${glassOn() ? "" : "bg-chrome"}`}
      style={glassOn() ? glassGround(color("chrome"), true) : undefined}
    >
      {/* Ultra-compact control bar (fits on one 28pt row even at 420px width) */}
      <View class="h-7 px-1.5 flex-row items-center gap-1 border-b border-pane-border">
        <HarnessButton testID="harness-pane-1" label="P1" onPress={() => focusPane(1)} />
        <HarnessButton testID="harness-pane-2" label="P2" onPress={() => focusPane(2)} />
        <HarnessButton testID="harness-toggle-open" label="QI" onPress={() => controller.toggle()} />
        <HarnessButton testID="harness-toggle-password" label="PW" onPress={togglePassword} />
        <HarnessButton testID="harness-disconnect" label="Off" onPress={triggerDisconnect} />
        <HarnessButton testID="harness-reconnect" label="On" onPress={triggerReconnect} />
        <HarnessButton testID="harness-agent-done" label="Done" onPress={emitAgentCompleted} />
        <HarnessButton testID="harness-toggle-enabled" label="En" onPress={toggleEnabled} />
        <HarnessButton testID="harness-toggle-glass" label="Glass" onPress={toggleGlass} />
      </View>

      {/* Mock terminal area with deterministic telemetry readouts */}
      <View
        testID="mock-terminal"
        class="flex-1 min-h-0 px-3 py-2 gap-1 bg-pane"
      >
        <If when={ready()}>
          <Text testID="harness-ready" class="text-[11px] text-fg-muted">
            {`pane:${activePaneId()} enabled:${controller.enabled() ? "yes" : "no"} glass:${glassOn() ? "yes" : "no"}`}
          </Text>
        </If>
        <Text testID="harness-delivered-count" class="text-[11px] text-fg-secondary">
          {`delivered:${deliveredCount()}`}
        </Text>
        <Text testID="harness-last-delivery" class="text-[11px] text-fg-secondary">
          {`last:${lastDelivery()}`}
        </Text>
        <Text testID="harness-focus-restores" class="text-[11px] text-fg-secondary">
          {`restores:${focusRestoreCount()}:${lastFocusRestore()}`}
        </Text>
      </View>

      {/* Docked Quick Input extension surface */}
      <View class={compact() ? "" : "px-2 pb-2"}>
        <QuickInputPanel controller={controller} compact={compact()} />
      </View>
    </View>
  );
}

mount(QuickInputHarnessApp);
