import { batch } from "nsh";
import { type MenuItem } from "nsh/desktop";
import { Acp } from "nex-native";
import { focusedPaneId, focusedPaneTarget } from "../../nex/client";
import type { PaneTarget } from "../../nex/target";
import { t } from "../../state/i18n";
import { settings } from "../../state/settings";
import { showToast } from "../../state/toasts";
import { confirmClose, find, openSettings, selectedPanes, terminalRef } from "../../state/ui";
import type { BuiltIn } from "../builtins";
import { createPaneHost } from "../paneHost";
import { AgentPane } from "./AgentPane";
import { allAgents, agentFor } from "./catalog";
import { Preferences } from "./Preferences";
import { Session } from "./session";

const host = createPaneHost<{ chat: Session; fresh: () => void }>();
const focused = host.focused;
const preferences = () => openSettings("agent-sessions");

function open(target: PaneTarget, provider = settings().agentDefault, dedicated = false, browse = false) {
  const id = target.pane;
  const chat = new Session(target, provider, Acp, p => agentFor(p).command);
  const title = () => chat.state().title || agentFor(chat.provider()).label;
  const active = () => !!chat.draft() || !!chat.state().rows.length || !!chat.state().permissions.length;
  const change = (replace: boolean) => {
    const run = () => {
      if (!view?.valid()) return;
      batch(() => {
        view.detach();
        if (replace) open(target, chat.provider(), dedicated);
      });
    };
    if (!active()) return run();
    confirmClose.set({
      title: t("ext.agentSessions.endSessionTitle"),
      body: t("ext.agentSessions.endSessionBody"),
      valid: () => !!view?.valid() && active() && focusedPaneId() === id,
      confirm: replace ? t("ext.agentSessions.endAndStartNew") : t("ext.agentSessions.endSession"),
      run,
    });
  };
  const history = () => chat.state().history != null;
  const hide = () => view?.hide();
  const view = host.mount(target, { chat, fresh: () => change(true) }, {
    name: agentFor(provider).label,
    dedicated, title, active, persistent: true,
    program: () => chat.program(),
    activity: () => chat.activity(),
    activityAt: () => chat.state().activityAt,
    activityMessage: () => chat.activityMessage(),
    activityId: () => chat.state().permissions[0]?.id,
    notificationTitle(activity) {
      const label = agentFor(chat.provider()).label;
      switch (activity) {
        case "Blocked": return t("ext.agentSessions.needsPermission", { label });
        case "Done": return t("ext.agentSessions.finished", { label });
        case "Error": return t("ext.agentSessions.interrupted", { label });
      }
    },
    markSeen: () => chat.markSeen(),
    onReveal: () => find.set(null),
    onDetach: () => chat.dispose(),
    actions: () => [
      { id: "agent-show-history", icon: "history", pressed: history(), disabled: !history() && !chat.canBrowse(),
        label: history() ? t("ext.agentSessions.backToChat") : t("ext.agentSessions.sessionsInFolder"),
        run: () => history() ? chat.closeHistory() : void chat.history() },
      { id: "agent-new", icon: "plus", label: t("ext.agentSessions.newAgentSession"), run: () => change(true) },
      { id: "agent-settings", icon: "gear", label: t("ext.agentSessions.settings"), run: preferences },
      { id: "agent-hide", compact: true, icon: "terminal", label: t("ext.agentSessions.showTerminal"), run: hide },
    ],
    end: { id: "agent-end", icon: "close", label: t("ext.agentSessions.endSession"), run: () => change(false) },
    render: input => <AgentPane chat={chat} input={input} settings={preferences} fresh={() => change(true)} />,
  });
  if (!view) return chat.dispose();
  // Start once on explicit creation, never on remount, focus, or draft changes.
  if (agentFor(provider).command.trim()) {
    if (browse) void chat.history();
    else void chat.start();
  }
}

/** Pick the provider once, before requesting the new local tab. */
export async function openNewAgentTab(provider?: string): Promise<boolean> {
  if (!settings().agentSessionsEnabled) return false;
  if (focusedPaneId() != null && focusedPaneTarget()?.location !== "Local") {
    needsLocal();
    return false;
  }
  const chosen = agentFor(provider ?? settings().agentDefault).id;
  return host.newLocalTab(target => {
    if (!settings().agentSessionsEnabled) return;
    if (focusedPaneId() === target.pane) find.set(null);
    open(target, chosen, true);
  }, () => showToast({ kind: "error", title: t("ext.agentSessions.newTabFailed") }));
}

/** Menu items for the Sidebar & Toolbar `+` creation menu when Agents is enabled. */
export function newAgentMenuItems(onBeforeOpen?: () => void): MenuItem[] {
  const def = agentFor(settings().agentDefault);
  const available = allAgents();
  const runOpen = (id?: string) => {
    onBeforeOpen?.();
    void openNewAgentTab(id);
  };
  const items: MenuItem[] = [
    {
      label: t("ext.agentSessions.newAgentMenu", { label: def.label }),
      onSelect: () => runOpen(def.id),
    },
  ];
  if (available.length > 0) {
    items.push({
      label: t("ext.agentSessions.newAgentWith"),
      submenu: [
        ...available.map(a => ({
          label: a.id === def.id ? t("workspace.shellWithDefault", { name: a.label }) : a.label,
          checked: a.id === def.id,
          onSelect: () => runOpen(a.id),
        })),
        { type: "separator" },
        { label: t("ext.agentSessions.agentsSettingsMenu"), onSelect: preferences },
      ],
    });
  }
  return items;
}

function needsLocal() {
  showToast({
    kind: "blocked",
    title: t("ext.agentSessions.needsLocalTitle"),
    body: t("ext.agentSessions.needsLocalBody"),
  });
}

function toggle() {
  const current = focused();
  if (current?.view.visible()) return current.view.hide();
  const target = focusedPaneTarget();
  if (target?.location !== "Local") return needsLocal();
  find.set(null);
  if (current) {
    current.view.reveal();
  } else {
    open(target);
  }
}

function showHistory() {
  const target = focusedPaneTarget();
  if (!focused() && target?.location === "Local") {
    find.set(null);
    open(target, settings().agentDefault, false, true);
    return;
  }
  if (!focused()?.view.visible()) toggle();
  const session = focused()?.chat;
  if (session && !session.state().history) void session.history();
}

async function quoteSelection() {
  const target = focusedPaneTarget();
  if (target?.location !== "Local") return;
  const terminal = terminalRef(target.pane);
  const text = await terminal?.selection().catch(() => "");
  if (target !== focusedPaneTarget() || terminal !== terminalRef(target.pane) || !settings().agentSessionsEnabled) return;
  if (!text?.trim()) return;
  const previous = focused()?.chat.draft() ?? "";
  const excerpt = (previous ? previous + "\n\n" : "") + text.trimEnd().replace(/^/gm, "> ") + "\n\n";
  if (excerpt.length > 128000) {
    showToast({ kind: "info", title: t("ext.agentSessions.selectionTooLong") });
    return;
  }
  if (!focused()?.view.visible()) toggle();
  const chat = focused()?.chat;
  chat?.closeHistory();
  chat?.draft.set(excerpt);
}

function activate() {
  host.activate(() => showToast({
    kind: "info", title: t("ext.agentSessions.sessionEndedTitle"), body: t("ext.agentSessions.sessionEndedBody"),
  }));
}

export const agentSessions: BuiltIn = {
  id: "agent-sessions",
  get title() { return t("ext.agentSessions.title"); },
  setting: "agentSessionsEnabled",
  get description() { return t("ext.agentSessions.description"); },
  keywords: "acp agents chat claude codex antigravity opencode copilot vibe mcp custom 智能体",
  pane: { icon: "sparkles", command: "agent.toggle", visible: () => !!focused()?.view.visible(), toggle },
  newTabMenu: newAgentMenuItems,
  preferences: Preferences,
  activate,
  commands: [
    {
      id: "agent.toggle",
      get title() { return t("ext.agentSessions.toggle"); },
      group: "View",
      palette: true,
      keywords: "toggle agent acp agent sessions chat codex claude antigravity opencode copilot vibe 智能体 智能体会话",
      mac: ["cmd+shift+a"],
      other: ["ctrl+alt+a"],
      enabled: () => focusedPaneId() != null,
      run: toggle,
    },
    {
      id: "agent.new",
      get title() { return t("ext.agentSessions.new"); },
      group: "Pane",
      palette: true,
      keywords: "new agent acp session chat 新建智能体 新建智能体会话",
      enabled: () => focusedPaneTarget()?.location === "Local",
      run: () => {
        const entry = focused();
        if (entry) entry.fresh();
        else toggle();
      },
    },
    {
      id: "agent.newTab",
      get title() { return t("ext.agentSessions.newTab"); },
      group: "Tab",
      palette: true,
      keywords: "new agent tab acp 新建智能体标签页",
      run: () => void openNewAgentTab(),
    },
    {
      id: "agent.history",
      get title() { return t("ext.agentSessions.history"); },
      group: "Pane",
      palette: true,
      keywords: "acp agent session history resume restore 历史会话",
      enabled: () => focusedPaneTarget()?.location === "Local" && (focused()?.chat.canBrowse() ?? true),
      run: showHistory,
    },
    {
      id: "agent.quote",
      get title() { return t("ext.agentSessions.quote"); },
      group: "Pane",
      palette: true,
      terminalSelection: true,
      keywords: "add selection to agent draft ask acp prompt quote terminal output",
      mac: ["cmd+alt+l"],
      other: ["ctrl+alt+shift+l"],
      enabled: () =>
        !focused()?.view.visible() &&
        focusedPaneTarget()?.location === "Local" &&
        !!selectedPanes()[focusedPaneId()!] &&
        !focused()?.chat.state().permissions.length,
      run: () => void quoteSelection(),
    },
    {
      id: "agent.settings",
      get title() { return t("ext.agentSessions.settings"); },
      group: "View",
      palette: true,
      keywords: "agents settings acp adapter custom mcp",
      run: preferences,
    },
    {
      id: "agent.stop",
      get title() { return t("ext.agentSessions.stop"); },
      group: "Pane",
      palette: true,
      keywords: "stop agent response",
      enabled: () => focused()?.chat.state().phase === "working",
      run: () => focused()?.chat.cancel(),
    },
  ],
};
