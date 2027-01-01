// Trusted, statically linked extensions. Commands use Nex's command table,
// preferences use its Settings and the same pane target drives every slot.
// All bundled extensions register into the reactive ExtensionRegistry so
// runtime `.nshpkg` overrides can cleanly supersede and roll back to them.
import { cleanup, computed, effect, signal, untracked } from "nsh";
import { forge } from "./forge/integration";
import { agentSessions } from "./agent-sessions/integration";
import type { Command } from "../state/commands";
import { registerAgentIcons } from "../state/agentIcons";
import { registerProgramMarkProvider, registerTabIconRenderer } from "../state/tabIcons";
import { classicAgentIcons } from "./agent-icons/classic";
import { ClassicIconSettings } from "./agent-icons/settings";
import { aiRename, AiRenameSettings } from "./ai-rename/integration";
import { settings, setSetting } from "../state/settings";
import { focusedWindow } from "nsh/desktop";
import { tabGroups } from "./tab-groups/integration";
import { mainWindow, openSettings } from "../state/ui";
import { renderFilesInspector } from "../inspector/files";
import { renderGitInspector } from "../inspector/git";
import { inspectorOpen, setInspectorVisible, toggleInspector } from "../inspector/state";
import { t, tEn } from "../state/i18n";
import { quickInput, QuickInputSettings, renderQuickInput, startQuickInput } from "./quick-input/integration";
import { AgentStatus } from "./agent-status/AgentStatus";
import { AgentQuotaInspector, canRefreshAgentQuota, refreshAgentQuota } from "./agent-quota/integration";
import {
  activeExtensions,
  extensionById,
  extensionCommands,
  isExtensionEnabled,
  reactiveArray,
  registerBuiltinExtension,
  setExtensionEnabled,
  type ExtensionDescriptor,
} from "./registry";

export type BuiltIn = ExtensionDescriptor;

const bundledBuiltins: BuiltIn[] = [
  agentSessions,
  {
    id: "git", get title() { return t("ext.git.title"); }, setting: "gitInspectorEnabled",
    get description() { return t("ext.git.description"); },
    keywords: "git inspector diff history status changes",
    inspector: { get label() { return t("ext.git.label"); }, icon: "gitBranch", command: "view.toggleGit", render: renderGitInspector },
    commands: [
      { id: "view.toggleGit", get title() { return t("ext.git.toggle"); }, group: "View", mac: ["cmd+alt+g"], other: ["ctrl+alt+g"],
        palette: true, keywords: "toggle git inspector diff history status changes", run: () => toggleInspector("git") },
    ],
  },
  {
    id: "files", get title() { return t("ext.files.title"); }, setting: "filesInspectorEnabled",
    get description() { return t("ext.files.description"); },
    keywords: "files inspector directory browse tree explorer preview",
    inspector: { get label() { return t("ext.files.label"); }, icon: "folder", command: "view.toggleFiles", render: renderFilesInspector },
    commands: [
      { id: "view.toggleFiles", get title() { return t("ext.files.toggle"); }, group: "View", mac: ["cmd+alt+f"], other: ["ctrl+alt+f"],
        palette: true, keywords: "toggle files inspector directory browse tree explorer preview", run: () => toggleInspector("files") },
    ],
  },
  {
    id: "quick-input", get title() { return t("ext.quickInput.title"); }, setting: "quickInputEnabled",
    get description() { return t("ext.quickInput.description"); },
    keywords: "quick input composer draft queue history enter send",
    activate: startQuickInput, dispose: quickInput.dispose, preferences: QuickInputSettings,
    bottom: {
      icon: "keyboard", command: "quickInput.toggle", visible: quickInput.visible,
      toggle: quickInput.toggle, render: renderQuickInput,
    },
    commands: quickInput.getCommandDescriptors().map(c => ({
      ...c,
      // Ctrl+Shift+E is Split Down. Enter variants belong exclusively to
      // the focused composer, including while an IME has marked text.
      mac: c.id === "quickInput.toggle" ? ["cmd+shift+e"] : c.id === "quickInput.history" ? ["cmd+shift+h"] : undefined,
      other: c.id === "quickInput.toggle" ? ["ctrl+alt+e"] : c.id === "quickInput.history" ? ["ctrl+shift+h"] : undefined,
    })),
  },
  {
    id: "agent-quota", get title() { return t("ext.quota.title"); }, setting: "agentQuotaEnabled",
    get description() { return t("ext.quota.description"); },
    keywords: "agent quota usage limits subscription codex claude antigravity refresh",
    inspector: {
      get label() { return t("ext.quota.label"); }, icon: "activity", command: "view.toggleQuota",
      render: () => <AgentQuotaInspector />,
    },
    commands: [
      { id: "view.toggleQuota", get title() { return t("ext.quota.toggle"); }, group: "View", mac: ["cmd+alt+u"], other: ["ctrl+alt+u"],
        palette: true, keywords: "toggle agent quota inspector usage limits subscription codex claude", run: () => toggleInspector("agent-quota") },
      { id: "quota.refresh", get title() { return t("ext.quota.refresh"); }, group: "View", palette: true,
        keywords: "refresh agent quota", enabled: canRefreshAgentQuota, run: refreshAgentQuota },
    ],
  },
  {
    id: "classic-agent-icons", get title() { return t("ext.agentIcons.title"); }, setting: "classicAgentIconsEnabled",
    get description() { return t("ext.agentIcons.description"); },
    icon: "comfortable",
    keywords: "omg classic icons agent logos icon theme omg 0.x tab icons",
    agentIcons: [classicAgentIcons],
    preferences: ClassicIconSettings,
    commands: [],
  },
  {
    id: "ai-rename", get title() { return t("ext.aiRename.title"); }, setting: "aiRenameEnabled",
    get description() { return t("ext.aiRename.description"); },
    icon: "pencil",
    keywords: "ai rename titles auto naming llm provider regenerate",
    activate() {
      aiRename.enable();
      cleanup(aiRename.disable);
    },
    dispose: aiRename.dispose,
    preferences: AiRenameSettings,
    commands: [
      { id: "aiRename.settings", get title() { return t("ext.aiRename.settings"); }, group: "View", palette: true,
        keywords: "ai rename settings agent titles", run: () => openSettings("ai-rename") },
      { id: "aiRename.regenerate", get title() { return t("ext.aiRename.regenerate"); }, group: "Pane", palette: true,
        keywords: "regenerate ai title rename", enabled: aiRename.canRegenerate, run: aiRename.regenerate },
      { id: "aiRename.restore", get title() { return t("ext.aiRename.restore"); }, group: "Pane", palette: true,
        keywords: "restore auto naming ai rename title", enabled: aiRename.canRestore, run: aiRename.restore },
    ],
  },
  tabGroups,
  // Existing inspector numbers stay stable when this optional panel is enabled.
  {
    id: "agent-status", get title() { return t("ext.agentStatus.title"); }, setting: "agentStatusEnabled",
    get description() { return t("ext.agentStatus.description"); },
    keywords: "agent status progress waiting project host",
    inspector: { get label() { return t("ext.agentStatus.label"); }, icon: "layers", command: "view.toggleAgentStatus", render: () => <AgentStatus /> },
    commands: [
      { id: "view.toggleAgentStatus", get title() { return t("ext.agentStatus.toggle"); }, group: "View", palette: true,
        keywords: "toggle agent status agents work progress waiting project host", run: () => toggleInspector("agent-status") },
    ],
  },
  forge,
];

for (const ext of bundledBuiltins) registerBuiltinExtension(ext);

export const builtins: BuiltIn[] = reactiveArray(activeExtensions);
export const enabled = (ext: BuiltIn) => isExtensionEnabled(ext);
const sidebarHeadersList = computed(() => activeExtensions().filter(ext => ext.sidebarHeader));
const sidebarFootersList = computed(() => activeExtensions().filter(ext => ext.sidebarFooter));
const panePanelsList = computed(() => activeExtensions().filter(ext => ext.pane));
const bottomPanelsList = computed(() => activeExtensions().filter(ext => ext.bottom));
export const sidebarHeaders: BuiltIn[] = reactiveArray(sidebarHeadersList);
export const sidebarFooters: BuiltIn[] = reactiveArray(sidebarFootersList);
export const hasNewTabMenu = computed(() => activeExtensions().some(ext => ext.newTabMenu && enabled(ext)));
export const newTabMenuItems = (beforeOpen?: () => void) =>
  activeExtensions().flatMap(ext => ext.newTabMenu && enabled(ext) ? ext.newTabMenu(beforeOpen) : []);
export const tabMenuItems = (tab: number) => activeExtensions().flatMap(ext => ext.tabMenu && enabled(ext) ? [ext.tabMenu(tab)] : []);
export const panePanels: BuiltIn[] = reactiveArray(panePanelsList);
export const bottomPanels: BuiltIn[] = reactiveArray(bottomPanelsList);
// Persist IDs, not positions. Ignore stale IDs, keep disabled entries in
// place and append newly installed panels in registration order.
export const orderedPanels = computed(() => {
  const saved = settings().inspectorOrder;
  const remaining = new Map(activeExtensions().filter(ext => ext.inspector).map(ext => [ext.id, ext]));
  const ordered: BuiltIn[] = [];
  for (const id of saved) {
    const panel = remaining.get(id);
    if (panel) {
      ordered.push(panel);
      remaining.delete(id);
    }
  }
  return [...ordered, ...remaining.values()];
});
export const panels = computed(() => orderedPanels().filter(enabled));
export const selectedPanel = computed(() => panels().find(ext => ext.id === settings().inspectorTab));
export const visiblePanel = computed(() => inspectorOpen() ? selectedPanel() : undefined);

export const preferredPanel = computed(() => selectedPanel() ?? panels()[0]);

export function toggleRightSidebar() {
  const panel = preferredPanel();
  if (panel) toggleInspector(panel.id);
}

/** Drop into another visible slot. An extension disabled in Plugins keeps
 * its saved position, even when its neighbours move across it. */
export function movePanel(id: string, destination: string) {
  const visible = panels().map(ext => ext.id);
  const from = visible.indexOf(id);
  const to = visible.indexOf(destination);
  if (from < 0 || to < 0 || from === to) return;
  visible.splice(from, 1);
  visible.splice(to, 0, id);
  let index = 0;
  setSetting("inspectorOrder", orderedPanels().map(ext => enabled(ext) ? visible[index++] : ext.id));
}

export function toggleBuiltIn(ext: BuiltIn, on: boolean) {
  if (!on && visiblePanel()?.id === ext.id) setInspectorVisible(false);
  setExtensionEnabled(ext, on);
}

function mainWindowActive() {
  const front = focusedWindow();
  return !front || !mainWindow() || front.id === mainWindow()?.id;
}

export const toggleInspectorCommand: Command = {
  id: "view.toggleInspector", get title() { return t("cmd.view.toggleInspector"); }, group: "View",
  mac: ["cmd+shift+b"], other: ["ctrl+shift+b"], palette: true,
  keywords: `${tEn("cmd.view.toggleInspector")} inspector panels`,
  available: () => panels().length > 0,
  enabled: () => panels().length > 0 && mainWindowActive(),
  run: toggleRightSidebar,
};

const builtinCommandsList = computed<Command[]>(() => [toggleInspectorCommand, ...extensionCommands()]);
export const builtinCommands: Command[] = reactiveArray(builtinCommandsList);

export function startBuiltins(settingsLoaded: Promise<void>) {
  const ready = signal(false);
  void settingsLoaded.then(() => ready.set(true));
  for (const ext of bundledBuiltins) {
    if (!ext.activate && !ext.agentIcons?.length && !ext.programMarkProviders?.length && !ext.tabIconRenderers?.length) continue;
    // Superseded built-ins deactivate cleanly while a runtime override owns their id,
    // and reactivate automatically if the runtime extension is disposed.
    const active = computed(() => ready() && extensionById(ext.id) === ext && enabled(ext));
    // Register resources once. Their availability follows the extension's
    // switch without writing signals from a reactive effect.
    for (const theme of ext.agentIcons ?? []) cleanup(registerAgentIcons(theme, active));
    for (const provider of ext.programMarkProviders ?? []) cleanup(registerProgramMarkProvider(provider, active));
    for (const renderer of ext.tabIconRenderers ?? []) cleanup(registerTabIconRenderer(renderer, active));
    if (!ext.activate) continue;
    effect(() => {
      if (active()) untracked(ext.activate!);
    });
    if (ext.dispose) cleanup(ext.dispose);
  }
}
