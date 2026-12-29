// Standalone Settings harness for `tests/ai-rename-settings.test.tsx`.
// Mounts `AiRenameSettingsPage` in isolation with NSH `Storage` and an
// in-memory `SecretStoreHost` (never touching real user credentials or files).

import { computed, mount, Scroll, signal, Text, View } from "nsh";
import {
  createAiRenameConfigStore,
  createMemorySecretStoreHost,
  isExternalAiReady,
  resolveActiveProvider,
} from "../../../src/extensions/ai-rename/config";
import type {
  AiRenameCircuitState,
  AiRenameErrorInfo,
  AiRenameRuntimeStatus,
  ManualRenameResult,
  RestoreAutoResult,
} from "../../../src/extensions/ai-rename/types";
import { AiRenameSettingsPage } from "../../../src/extensions/ai-rename/ui/AiRenameSettingsPage";

const secretStore = createMemorySecretStoreHost();
const configStore = createAiRenameConfigStore({
  secrets: secretStore,
  persistDelayMs: 0,
});
void configStore.load();

type Scenario = "normal" | "paused" | "auth_blocked" | "timeout" | "regenerate_error";

const scenario = signal<Scenario>("normal");
const currentTabTitle = signal<string>("Fix SSH reconnect");
const tabLocked = signal<boolean>(true);
const regenCount = signal<number>(0);

const runtimeStatus = computed<AiRenameRuntimeStatus>(() => {
  const cfg = configStore.config();
  const active = resolveActiveProvider(cfg);
  const ready = isExternalAiReady(cfg);
  const sc = scenario();

  let circuit: AiRenameCircuitState = {
    state: "closed",
    consecutiveFailures: 0,
    pausedUntil: null,
    inFlight: 0,
    queued: 0,
    lastError: null,
  };
  let lastError: AiRenameErrorInfo | null = null;

  if (sc === "paused") {
    lastError = {
      code: "network",
      message: "Paused for 5m after 3 consecutive failures.",
      occurredAt: 1_700_000_000_000,
    };
    circuit = {
      state: "paused",
      consecutiveFailures: 3,
      pausedUntil: 1_700_000_300_000,
      inFlight: 0,
      queued: 0,
      lastError,
    };
  } else if (sc === "auth_blocked") {
    lastError = {
      code: "auth_failed",
      httpStatus: 401,
      message: "HTTP 401 Unauthorized from provider.",
      occurredAt: 1_700_000_000_000,
    };
    circuit = {
      state: "auth_blocked",
      consecutiveFailures: 1,
      pausedUntil: null,
      inFlight: 0,
      queued: 0,
      lastError,
    };
  } else if (sc === "timeout") {
    lastError = {
      code: "timeout",
      message: "Request exceeded 15s timeout.",
      occurredAt: 1_700_000_000_000,
    };
  }

  return {
    enabled: cfg.enabled,
    mode: cfg.mode,
    externalAiReady: ready,
    privacyOptInRequired: cfg.enabled && active !== null && !cfg.allowExternalRequests,
    activeProviderName: active?.name ?? null,
    activeModel: active && cfg.route ? cfg.route.model : null,
    generatingCount: 0,
    generatingKeys: [],
    manualRenamingTabIds: [],
    circuit,
    lastError,
    lastRenamedAt: null,
  };
});

async function onRegenerateCurrent(): Promise<ManualRenameResult> {
  if (scenario() === "regenerate_error") {
    return {
      ok: false,
      tabId: 1,
      title: null,
      source: null,
      outcome: "timeout",
      error: "Request timed out while contacting provider.",
      processedPaneIds: [1],
    };
  }
  const n = regenCount() + 1;
  regenCount.set(n);
  const nextTitle = `AI Title #${n}`;
  currentTabTitle.set(nextTitle);
  tabLocked.set(false);
  return {
    ok: true,
    tabId: 1,
    title: nextTitle,
    source: "generated",
    outcome: "ok",
    processedPaneIds: [1],
  };
}

async function onRestoreAutoCurrent(): Promise<RestoreAutoResult> {
  const wasLocked = tabLocked();
  tabLocked.set(false);
  if (wasLocked) currentTabTitle.set("Auto Session Title");
  return {
    ok: wasLocked,
    tabId: 1,
    clearedManualTitle: wasLocked,
    unlocked: wasLocked,
    triggeredRegenerate: wasLocked,
  };
}

const secretStateText = computed(() => {
  const map = configStore.secretPresence();
  const hasAny = Object.values(map).some(Boolean);
  return hasAny ? "secret:present" : "secret:empty";
});

mount(() => (
  <View class="flex-1 bg-settings-detail">
    <Scroll class="flex-1" testID="harness-scroll">
      <View class="self-center w-full max-w-[600px] px-5 pt-3 pb-8">
        <AiRenameSettingsPage
          configStore={configStore}
          status={runtimeStatus}
          currentTabLabel={currentTabTitle}
          isCurrentTabLocked={tabLocked}
          onRegenerateCurrent={onRegenerateCurrent}
          onRestoreAutoCurrent={onRestoreAutoCurrent}
        />
        <View class="flex-row flex-wrap items-center gap-2 pt-3 border-t border-separator">
          <Text testID="harness-secret-state" class="text-[11px] text-fg-muted">
            {secretStateText()}
          </Text>
          {(["normal", "paused", "auth_blocked", "timeout", "regenerate_error"] as Scenario[]).map((s) => (
            <View
              role="button"
              testID={`harness-scenario-${s}`}
              accessibilityLabel={`scenario-${s}`}
              onPress={() => scenario.set(s)}
              class="px-2 py-1 rounded-[5px] bg-button"
            >
              <Text class="text-[11px] text-foreground">{s}</Text>
            </View>
          ))}
          <View
            role="button"
            testID="harness-toggle-lock"
            accessibilityLabel="toggle-lock"
            onPress={() => tabLocked.update((v) => !v)}
            class="px-2 py-1 rounded-[5px] bg-button"
          >
            <Text class="text-[11px] text-foreground">toggle-lock</Text>
          </View>
        </View>
      </View>
    </Scroll>
  </View>
));
