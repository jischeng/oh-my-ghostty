// Trusted, statically linked extensions. Commands use Nex's command table,
// preferences use its Settings and the same pane target drives every slot.
// All bundled extensions register into the reactive ExtensionRegistry so
// runtime `.nshpkg` overrides can cleanly supersede and roll back to them.
import { cleanup, computed, effect, signal, untracked, View } from "nsh";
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
import { quickInput, QuickInputSettings, renderQuickInput, startQuickInput } from "./quick-input/integration";
import { AgentStatus } from "./agent-status/AgentStatus";
import { AgentQuotaInspector, canRefreshAgentQuota, refreshAgentQuota } from "./agent-quota/integration";
import { Card, Row, Section, Switch } from "../ui";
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
    id: "git", title: "Git Inspector", setting: "gitInspectorEnabled",
    description: "View changes, diffs and recent commits beside the focused terminal.",
    inspector: { label: "Git", icon: "gitBranch", command: "view.toggleGit", render: renderGitInspector },
    commands: [
      { id: "view.toggleGit", title: "Toggle Git Inspector", group: "View", mac: ["cmd+alt+g"], other: ["ctrl+alt+g"],
        palette: true, keywords: "diff history status changes", run: () => toggleInspector("git") },
    ],
  },
  {
    id: "files", title: "Files Inspector", setting: "filesInspectorEnabled",
    description: "Browse the focused terminal’s directory and preview files on its host.",
    inspector: { label: "Files", icon: "folder", command: "view.toggleFiles", render: renderFilesInspector },
    commands: [
      { id: "view.toggleFiles", title: "Toggle Files Inspector", group: "View", mac: ["cmd+alt+f"], other: ["ctrl+alt+f"],
        palette: true, keywords: "files directory browse tree explorer preview", run: () => toggleInspector("files") },
    ],
  },
  {
    id: "quick-input", title: "Quick Input", setting: "quickInputEnabled",
    description: "Keep multiline drafts, queues and history per pane.",
    keywords: "composer draft queue history enter send",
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
    id: "agent-quota", title: "Agent Quota", setting: "agentQuotaEnabled",
    description: "Check subscription limits on the focused host in Inspector.",
    keywords: "usage limits subscription codex claude antigravity refresh",
    inspector: {
      label: "Quota", icon: "activity", command: "view.toggleQuota",
      render: () => <AgentQuotaInspector antigravityManualQuota={settings().antigravityManualQuota} />,
    },
    preferences: () => (
      <View testID="page-agent-quota">
        <Section title="Refresh">
          <Card>
            <Row first label="Check Antigravity manually" description="Run the usage command only when you press Refresh."
              control={<Switch testID="quota-manual" label="Check Antigravity manually" checked={settings().antigravityManualQuota}
                onChange={on => setSetting("antigravityManualQuota", on)} />} />
          </Card>
        </Section>
      </View>
    ),
    commands: [
      { id: "view.toggleQuota", title: "Toggle Agent Quota", group: "View", mac: ["cmd+alt+u"], other: ["ctrl+alt+u"],
        palette: true, keywords: "inspector usage limits subscription codex claude", run: () => toggleInspector("agent-quota") },
      { id: "quota.refresh", title: "Refresh Agent Quota", group: "View", palette: true,
        enabled: canRefreshAgentQuota, run: refreshAgentQuota },
    ],
  },
  {
    id: "classic-agent-icons", title: "OMG Classic Icons", setting: "classicAgentIconsEnabled",
    description: "Add the agent logos from OMG 0.x to tab icon settings.",
    icon: "comfortable",
    keywords: "agent logos icon theme omg 0.x tab icons",
    agentIcons: [classicAgentIcons],
    preferences: ClassicIconSettings,
    commands: [],
  },
  {
    id: "ai-rename", title: "AI Rename", setting: "aiRenameEnabled",
    description: "Show agent task titles. Manual names always take priority.",
    icon: "pencil",
    keywords: "titles auto naming llm provider regenerate",
    activate() {
      aiRename.enable();
      cleanup(aiRename.disable);
    },
    dispose: aiRename.dispose,
    preferences: AiRenameSettings,
    commands: [
      { id: "aiRename.settings", title: "AI Rename Settings...", group: "View", palette: true,
        keywords: "agent titles", run: () => openSettings("ai-rename") },
      { id: "aiRename.regenerate", title: "Regenerate AI Title", group: "Pane", palette: true,
        keywords: "ai rename", enabled: aiRename.canRegenerate, run: aiRename.regenerate },
      { id: "aiRename.restore", title: "Restore Auto-Naming", group: "Pane", palette: true,
        keywords: "ai rename title", enabled: aiRename.canRestore, run: aiRename.restore },
    ],
  },
  tabGroups,
  // Existing inspector numbers stay stable when this optional panel is enabled.
  {
    id: "agent-status", title: "Agent Status", setting: "agentStatusEnabled",
    description: "Group reported activity and progress by project directory or host.",
    inspector: { label: "Agents", icon: "layers", command: "view.toggleAgentStatus", render: () => <AgentStatus /> },
    commands: [
      { id: "view.toggleAgentStatus", title: "Toggle Agent Status", group: "View", palette: true,
        keywords: "agents work progress waiting project host", run: () => toggleInspector("agent-status") },
    ],
  },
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
  id: "view.toggleInspector", title: "Toggle Right Sidebar", group: "View",
  mac: ["cmd+shift+b"], other: ["ctrl+shift+b"], palette: true, keywords: "inspector panels",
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
