// Trusted, statically linked extensions. Commands use Nex's command table,
// preferences use its Settings and the same pane target drives every slot.
import { cleanup, computed, effect, signal, untracked, type JSX } from "nsh";
import type { Command } from "../state/commands";
import { registerAgentIcons, type AgentIconTheme } from "../state/agentIcons";
import { classicAgentIcons } from "./agent-icons/classic";
import { ClassicIconSettings } from "./agent-icons/settings";
import { aiRename, AiRenameSettings } from "./ai-rename/integration";
import { settings, setSetting, type Settings } from "../state/settings";
import { focusedWindow } from "nsh/desktop";
import { mainWindow, openSettings, editorOpen } from "../state/ui";
import { renderGitInspector } from "../inspector/git";
import { inspectorOpen, setInspectorVisible, toggleInspector } from "../inspector/state";
import { quickInput, QuickInputSettings, renderQuickInput, startQuickInput } from "./quick-input/integration";
import { AgentQuotaInspector, canRefreshAgentQuota, refreshAgentQuota } from "./agent-quota/integration";
import { Card, Row, Section, Switch } from "../ui";
import type { IconName } from "../ui";

type SwitchKey = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];

export interface BuiltIn {
  id: string;
  title: string;
  description: string;
  setting: SwitchKey;
  // Activation owns NSH effects and cleanup. Visible-only extensions can
  // simply use their component's mount/unmount lifetime.
  activate?: () => void;
  dispose?: () => void;
  inspector?: { label: string; icon: IconName; command: string; render: () => JSX.Element };
  bottom?: {
    icon: IconName;
    command: string;
    visible: () => boolean;
    toggle: () => void;
    render: () => JSX.Element;
  };
  agentIcons?: readonly AgentIconTheme[];
  preferences?: () => JSX.Element;
  commands: Command[];
}

export const builtins: BuiltIn[] = [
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
    id: "quick-input", title: "Quick Input", setting: "quickInputEnabled",
    description: "Keep multiline drafts, queues and history per pane.",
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
    inspector: {
      label: "Quota", icon: "activity", command: "view.toggleQuota",
      render: () => <AgentQuotaInspector antigravityManualQuota={settings().antigravityManualQuota} />,
    },
    preferences: () => (
      <Section title="Refresh">
        <Card>
          <Row first label="Check Antigravity manually" description="Run the usage command only when you press Refresh."
            control={<Switch testID="quota-manual" label="Check Antigravity manually" checked={settings().antigravityManualQuota}
              onChange={on => setSetting("antigravityManualQuota", on)} />} />
        </Card>
      </Section>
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
    agentIcons: [classicAgentIcons],
    preferences: ClassicIconSettings,
    commands: [],
  },
  {
    id: "ai-rename", title: "AI Rename", setting: "aiRenameEnabled",
    description: "Show agent task titles. Manual names always take priority.",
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
];

export const enabled = (ext: BuiltIn) => settings()[ext.setting];
export const bottomPanels = builtins.filter(ext => ext.bottom);
export const panels = computed(() => builtins.filter(ext => ext.inspector && enabled(ext)));
export const selectedPanel = computed(() => panels().find(ext => ext.id === settings().inspectorTab));
export const visiblePanel = computed(() => inspectorOpen() ? selectedPanel() : undefined);

export function toggleBuiltIn(ext: BuiltIn, on: boolean) {
  if (!on && visiblePanel() === ext) setInspectorVisible(false);
  setSetting(ext.setting, on);
}

export const builtinCommands: Command[] = builtins.flatMap(ext => ext.commands.map(c => ({
  ...c,
  available: () => enabled(ext),
  enabled: () => {
    const front = focusedWindow();
    return enabled(ext) && !(ext.bottom && editorOpen()) && (!front || !mainWindow() || front.id === mainWindow()?.id) && (!c.enabled || c.enabled());
  },
})));

export function startBuiltins(settingsLoaded: Promise<void>) {
  const ready = signal(false);
  void settingsLoaded.then(() => ready.set(true));
  for (const ext of builtins) {
    if (!ext.activate && !ext.agentIcons?.length) continue;
    const active = computed(() => ready() && enabled(ext));
    // Register resources once. Their availability follows the extension's
    // switch without writing signals from a reactive effect.
    for (const theme of ext.agentIcons ?? []) cleanup(registerAgentIcons(theme, active));
    if (!ext.activate) continue;
    effect(() => {
      if (active()) untracked(ext.activate!);
    });
    if (ext.dispose) cleanup(ext.dispose);
  }
}
