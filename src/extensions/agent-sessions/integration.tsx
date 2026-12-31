import { batch, cleanup, effect, signal, untracked, type Signal } from "nsh";
import { type MenuItem } from "nsh/desktop";
import { Acp, Nex } from "nex-native";
import { focusPane, selectTab } from "../../nex/actions";
import { currentSession, currentSessionId, currentTab, focusedPaneId, focusedPaneTarget, model, paneInfo, status, tabOfPane, tabView } from "../../nex/client";
import { localDirectory, type Activity } from "../../nex/types";
import { resolveTarget, type PaneTarget } from "../../nex/target";
import { notifyPaneActivity } from "../../state/notify";
import { t } from "../../state/i18n";
import { settings } from "../../state/settings";
import { dismissToast, showToast } from "../../state/toasts";
import { confirmClose, find, openSettings, selectedPanes, terminalRef } from "../../state/ui";
import type { BuiltIn } from "../builtins";
import { setPaneView } from "../pane";
import { AgentPane } from "./AgentPane";
import { allAgents, agentFor } from "./catalog";
import { Preferences } from "./Preferences";
import { Session, type SessionActivityKind } from "./session";

interface PaneSession {
  chat: Session;
  shown: Signal<boolean>;
  fresh: () => void;
  clearNotice: () => void;
}

const entries = signal(new Map<number, PaneSession>());
const pendingOpens = signal(new Map<number, { provider: string; expiresAt: number }>());
let serial = 0;
const focused = () => entries().get(focusedPaneId() ?? -1);
const preferences = () => openSettings("agent-sessions");

const ACTIVITY_MAP: Record<SessionActivityKind, Activity> = {
  working: "Working",
  blocked: "Blocked",
  done: "Done",
  error: "Error",
};

function remove(id: number) {
  const all = new Map(entries());
  all.get(id)?.clearNotice();
  all.get(id)?.chat.dispose();
  all.delete(id);
  entries.set(all);
  setPaneView(id, null);
}

function open(target: PaneTarget, provider = settings().agentDefault) {
  const id = target.pane;
  const shown = signal(true);
  let notice: number | undefined;
  const clearNotice = () => {
    if (notice != null) dismissToast(notice);
    notice = undefined;
  };
  const reveal = () => {
    if (entries().get(id)?.chat !== chat || resolveTarget(target, paneInfo(id), status()) !== target) return false;
    find.set(null);
    shown.set(true);
    chat.markSeen();
    return true;
  };
  const chat: Session = new Session(
    target,
    provider,
    Acp,
    p => agentFor(p).command,
    (kind, message) => {
      const activity = ACTIVITY_MAP[kind];
      if (!activity) return;
      const label = agentFor(chat.provider()).label;
      const noticeTitle =
        kind === "blocked" ? t("ext.agentSessions.needsPermission", { label })
        : kind === "done" ? t("ext.agentSessions.finished", { label })
        : kind === "error" ? t("ext.agentSessions.interrupted", { label })
        : undefined;
      clearNotice();
      notice = notifyPaneActivity(id, activity, message || undefined, {
        title: noticeTitle,
        visible: shown() && focusedPaneId() === id,
        action: {
          label: t("common.show"),
          run: () => {
            const where = tabOfPane(id);
            if (!where || !reveal()) return;
            tabView()?.reveal(where.tab.id);
            currentSessionId.set(where.session.id);
            void selectTab(where.tab.id);
            void focusPane(id);
          },
        },
      });
    },
    { onActivityChange: clearNotice },
  );
  const hide = () => shown.set(false);
  const title = () => chat.state().title || t("ext.agentSessions.defaultTab", { name: agentFor(chat.provider()).label });
  const active = () => !!chat.draft() || chat.state().phase !== "draft";
  const change = (replace: boolean) => {
    const run = () => {
      if (entries().get(id)?.chat !== chat) return;
      batch(() => {
        remove(id);
        if (replace && resolveTarget(target, model().panes.find(p => p.id === id), status()) === target) {
          open(target, chat.provider());
        }
      });
    };
    if (!active()) return run();
    confirmClose.set({
      title: t("ext.agentSessions.endSessionTitle"),
      body: t("ext.agentSessions.endSessionBody"),
      valid: () => entries().get(id)?.chat === chat && active() && focusedPaneId() === id,
      confirm: replace ? t("ext.agentSessions.endAndStartNew") : t("ext.agentSessions.endSession"),
      run,
    });
  };
  entries.set(new Map(entries()).set(id, { chat, shown, fresh: () => change(true), clearNotice }));
  setPaneView(id, {
    key: ++serial,
    name: "an agent session",
    title,
    visible: shown,
    active,
    program: () => chat.program(),
    activity: () => chat.activity(),
    activityMessage: () => chat.activityMessage(),
    markSeen: () => chat.markSeen(),
    reveal,
    isAgent: () => true,
    render: () => <AgentPane chat={chat} hide={hide} settings={preferences} end={() => change(false)} fresh={() => change(true)} />,
  });
}

function tryOpenPending(paneId: number, provider: string): boolean {
  const pane = paneInfo(paneId);
  const target = resolveTarget(null, pane, status());
  if (target?.location !== "Local") return false;
  find.set(null);
  const existing = entries().get(paneId);
  if (existing) {
    existing.shown.set(true);
    existing.chat.markSeen();
  } else {
    open(target, provider);
  }
  return true;
}

/** Creates a brand-new local tab and opens an ACP Agent view in it once Ready. */
export async function openNewAgentTab(provider?: string): Promise<boolean> {
  if (!settings().agentSessionsEnabled) return false;
  const chosen = agentFor(provider ?? settings().agentDefault).id;
  const session = currentSession()?.id;
  let paneId: number | null = null;
  try {
    if (session == null) {
      const reply = (await Nex.request({
        CreateSession: { name: null, cwd: null, command: null },
      })) as { Session?: [number, number, number] };
      if (reply && "Session" in reply && reply.Session) {
        currentSessionId.set(reply.Session[0]);
        paneId = reply.Session[2];
      }
    } else {
      const cwd = localDirectory(paneInfo(focusedPaneId()));
      const reply = (await Nex.request({
        NewTab: { session, cwd, after: currentTab()?.id ?? null, command: null },
      })) as { Tab?: [number, number] };
      if (reply && "Tab" in reply && reply.Tab) {
        paneId = reply.Tab[1];
      }
    }
  } catch (e) {
    showToast({ kind: "error", title: t("ext.agentSessions.newTabFailed"), body: String((e as Error)?.message ?? e) });
    return false;
  }
  if (paneId == null) return false;
  if (!tryOpenPending(paneId, chosen)) {
    const next = new Map(pendingOpens());
    next.set(paneId, { provider: chosen, expiresAt: Date.now() + 8000 });
    pendingOpens.set(next);
  }
  return true;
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

function toggle() {
  const current = focused();
  if (current?.shown()) return current.shown.set(false);
  const target = focusedPaneTarget();
  if (target?.location !== "Local") {
    showToast({
      kind: "blocked",
      title: t("ext.agentSessions.needsLocalTitle"),
      body: t("ext.agentSessions.needsLocalBody"),
    });
    return;
  }
  find.set(null);
  if (current) {
    current.shown.set(true);
    current.chat.markSeen();
  } else {
    open(target);
  }
}

function showHistory() {
  if (!focused()?.shown()) toggle();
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
  if (!focused()?.shown()) toggle();
  const chat = focused()?.chat;
  chat?.closeHistory();
  chat?.draft.set(excerpt);
}

function activate() {
  effect(() => {
    const all = entries();
    if (!all.size) return;
    const panes = model().panes;
    const connection = status();
    untracked(() => {
      for (const [id, entry] of all) {
        const target = entry.chat.target;
        const pane = panes.find(p => p.id === id);
        if (resolveTarget(target, pane, connection) === target) continue;
        remove(id);
        if (pane && pane.exited == null) {
          showToast({ kind: "info", title: t("ext.agentSessions.sessionEndedTitle"), body: t("ext.agentSessions.sessionEndedBody") });
        }
      }
    });
  });

  effect(() => {
    const waiting = pendingOpens();
    if (!waiting.size) return;
    const panes = model().panes;
    const connection = status();
    untracked(() => {
      const now = Date.now();
      let changed = false;
      const remaining = new Map(waiting);
      for (const [paneId, req] of waiting) {
        const pane = panes.find(p => p.id === paneId);
        if (pane?.exited != null || now > req.expiresAt) {
          remaining.delete(paneId);
          changed = true;
          continue;
        }
        const target = resolveTarget(null, pane, connection);
        if (target?.location === "Local") {
          remaining.delete(paneId);
          changed = true;
          find.set(null);
          if (!entries().has(paneId)) open(target, req.provider);
        }
      }
      if (changed) pendingOpens.set(remaining);
    });
  });

  cleanup(() => {
    pendingOpens.set(new Map());
    for (const id of entries().keys()) remove(id);
  });
}

export const agentSessions: BuiltIn = {
  id: "agent-sessions",
  get title() { return t("ext.agentSessions.title"); },
  setting: "agentSessionsEnabled",
  get description() { return t("ext.agentSessions.description"); },
  keywords: "acp agents chat claude codex antigravity opencode copilot vibe mcp custom 智能体",
  pane: { icon: "sparkles", command: "agent.toggle", visible: () => !!focused()?.shown(), toggle },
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
        !focused()?.shown() &&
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
