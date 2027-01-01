import { computed, platform, signal, untracked } from "nsh";
import { Nex } from "nex-native";
import { renamePane, renameTab } from "../../nex/actions";
import { currentTab, focusedPaneId, model, paneInfo, status } from "../../nex/client";
import { resolveTarget } from "../../nex/target";
import type { PaneInfo } from "../../nex/types";
import manifest from "../../../nsh.json";
import { resolvedLocale } from "../../state/i18n";
import { showToast } from "../../state/toasts";
import { tabTitle, titleProvider } from "../../workspace/titles";
import {
  AiRenameSettingsPage, createAiRenameExtension, createMemorySecretStoreHost, createNexWorkspaceHost,
  createTitleStore, makeConversationKey, sanitizeTitle, type SecretStoreHost,
} from "./index";
import { createCommitModel } from "./commit";
import { createLiveAgentSessions, decoratedTitle } from "./live";

function secrets(): SecretStoreHost {
  if (platform.os !== "macos") return { ...createMemorySecretStoreHost(), ephemeral: true };
  return {
    // Same prefix as the native side's OMG_APP_ID: the bundle ID of this build.
    has: (id) => Nex.hasPluginSecret(manifest.id + "." + id),
    get: (id) => Nex.aiRenameKey(id),
    set: (id, key) => Nex.setAiRenameKey(id, key),
    delete: (id) => Nex.setAiRenameKey(id, null),
  };
}

function createRuntime() {
  const workspace = createNexWorkspaceHost({ includePaneText: false });
  const agentSessions = createLiveAgentSessions(model, status);
  const titleStore = createTitleStore({ storage: null, maxRecords: 128 });
  const ext = createAiRenameExtension({
    host: {
      workspace, agentSessions, secrets: secrets(),
      titleSlots: {
        getTabManualTitle: (id) => workspace.getTab(id)?.tab.name ?? null,
        getPaneManualTitle: (id) => paneInfo(id)?.name ?? null,
        setTabManualTitle: renameTab,
        setPaneManualTitle: renamePane,
      },
    },
    titleStore,
    locale: () => resolvedLocale(),
  });

  function title(pane: PaneInfo): string | null {
    if (pane.name || pane.password_input !== false || !resolveTarget(null, pane, status())) return null;
    const { mode, maxWidth } = ext.configStore.config();
    const binding = agentSessions.resolvePaneBinding(pane.id);
    const key = binding && makeConversationKey(binding.scope, binding.agent, binding.conversationId);
    titleStore.revision();
    const value = titleStore.getVisibleTitle(key, mode) ??
      (mode === "off" ? null : binding?.programStatusTitle ?? decoratedTitle(pane));
    return value ? sanitizeTitle(value, { maxWidth }) : null;
  }

  function canRestore() {
    return status().state === "connected" && !!(currentTab()?.name || paneInfo(focusedPaneId())?.name);
  }

  function canRegenerate() {
    const id = focusedPaneId();
    return id !== null && !canRestore() && ext.configStore.externalAiReady() &&
      !!agentSessions.resolvePaneBinding(id) && !ext.status().manualRenamingTabIds.length;
  }

  return { ext, title, titleStore, canRestore, canRegenerate };
}

type Runtime = ReturnType<typeof createRuntime>;
const ready = signal<Runtime | null>(null);
let current: Runtime | null = null;
let disposed = false;
let pendingSave: Promise<void> = Promise.resolve();

function enable() {
  if (disposed || current) return;
  const runtime = current = createRuntime();
  void pendingSave.then(async () => {
    if (current !== runtime) return;
    await runtime.ext.start();
    if (current !== runtime) return;
    // The host's built-in switch is the only source of activation.
    runtime.ext.enable();
    titleProvider.set(runtime.title);
    ready.set(runtime);
  });
}

function disable() {
  if (!current) return;
  const runtime = current;
  current = null;
  ready.set(null);
  if (untracked(titleProvider) === runtime.title) titleProvider.set(null);
  pendingSave = Promise.all([pendingSave, runtime.ext.configStore.flush()]).then(() => {});
  runtime.ext.dispose();
  runtime.titleStore.dispose();
}

function regenerate(runtime: Runtime) {
  return runtime.ext.regenerateFocusedTab({ focusedOnly: true });
}

// Only the active runtime can resolve a secret. The Git extension sees
// the destination and a cancellable one-shot operation, never the key.
export const commitDraftModel = computed(() => {
  const runtime = ready();
  return runtime ? createCommitModel(runtime.ext.configStore, () => runtime === ready(), resolvedLocale()) : null;
});

export const aiRename = {
  enable,
  disable,
  dispose() { disposed = true; disable(); },
  active: () => !!ready(),
  canRegenerate: () => !!ready()?.canRegenerate(),
  canRestore: () => !!ready()?.canRestore(),
  regenerate() {
    const runtime = ready();
    if (!runtime?.canRegenerate()) return;
    const original = focusedPaneId();
    void regenerate(runtime).then((result) => {
      if (ready() !== runtime || original !== focusedPaneId() || result.ok || result.outcome === "rejected_or_cancelled") return;
      showToast({ kind: "error", title: "Could not generate a title", body: result.error });
    });
  },
  restore() {
    const runtime = ready();
    if (runtime?.canRestore()) void runtime.ext.restoreAutoNamingFocusedTab();
  },
};

export function AiRenameSettings() {
  return (
    <If when={ready()}>
      {(runtime) => (
        <AiRenameSettingsPage
          {...runtime().ext.getSettingsProps()}
          managed
          currentTabLabel={() => currentTab() ? tabTitle(currentTab()!) : null}
          isCurrentTabLocked={() => runtime().canRestore()}
          canRegenerate={() => runtime().canRegenerate()}
          onRegenerateCurrent={() => regenerate(runtime())}
        />
      )}
    </If>
  );
}
