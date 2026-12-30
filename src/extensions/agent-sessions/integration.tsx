import { batch, cleanup, Clipboard, effect, signal, untracked, View, type Signal } from "nsh";
import { Acp } from "nex-native";
import { focusPane, selectTab } from "../../nex/actions";
import { currentSessionId, focusedPaneId, focusedPaneTarget, model, status, tabOfPane } from "../../nex/client";
import { resolveTarget, type PaneTarget } from "../../nex/target";
import { setSetting, settings } from "../../state/settings";
import { confirmClose, find, openSettings, selectedPanes, terminalRef } from "../../state/ui";
import { showToast } from "../../state/toasts";
import { Button, Card, PopupSelect, Row, Section, Switch, TextField } from "../../ui";
import type { BuiltIn } from "../builtins";
import { setPaneView } from "../pane";
import { AgentPane } from "./AgentPane";
import { agentFor, agents, idle, Session } from "./session";

const entries = signal(new Map<number, { chat: Session; shown: Signal<boolean>; fresh: () => void }>());
let serial = 0;
const focused = () => entries().get(focusedPaneId() ?? -1);
const preferences = () => openSettings("agent-sessions");

function remove(id: number) {
  const all = new Map(entries());
  all.get(id)?.chat.dispose();
  all.delete(id);
  entries.set(all);
  setPaneView(id, null);
}

function open(target: PaneTarget, provider = settings().agentDefault) {
  const id = target.pane;
  const shown = signal(true);
  const chat: Session = new Session(target, provider, Acp, p => agentFor(p).command || settings().agentCustomCommand, kind => {
    if (shown() && focusedPaneId() === id) return;
    showToast({
      kind, pane: id,
      title: kind === "blocked" ? "Agent needs permission" : kind === "done" ? "Agent finished" : "Agent session interrupted",
      action: { label: "Show", run: () => {
        const where = tabOfPane(id);
        if (!where || entries().get(id)?.chat !== chat) return;
        shown.set(true);
        currentSessionId.set(where.session.id);
        void selectTab(where.tab.id);
        void focusPane(id);
      } },
    });
  });
  const hide = () => shown.set(false);
  const title = () => chat.state().title || agentFor(chat.provider()).label + " · Agent";
  const active = () => !!chat.draft() || chat.state().phase !== "draft";
  const change = (replace: boolean) => {
    const run = () => {
      if (entries().get(id)?.chat !== chat) return;
      batch(() => {
        remove(id);
        if (replace && resolveTarget(target, model().panes.find(p => p.id === id), status()) === target) open(target, chat.provider());
      });
    };
    if (!active()) return run();
    confirmClose.set({
      title: "End this agent session?", body: "This stops the adapter and clears the conversation and draft from this pane. The terminal keeps running.",
      valid: () => entries().get(id)?.chat === chat && active() && focusedPaneId() === id,
      confirm: replace ? "End and Start New" : "End Session", run,
    });
  };
  entries.set(new Map(entries()).set(id, { chat, shown, fresh: () => change(true) }));
  setPaneView(id, {
    key: ++serial, name: "an agent session", title, visible: shown, active,
    program: () => chat.provider() === "codex" ? "codex" : chat.provider() === "claude" ? "claude" : chat.provider() === "opencode" ? "opencode" : "agent",
    activity: () => {
      const s = chat.state();
      return s.permissions.length ? "Blocked" : s.error ? "Error" : !idle(s.phase) ? "Working" : "Idle";
    },
    render: () => <AgentPane chat={chat} hide={hide} settings={preferences} end={() => change(false)} fresh={() => change(true)} />,
  });
}

function toggle() {
  const current = focused();
  if (current?.shown()) return current.shown.set(false);
  const target = focusedPaneTarget();
  if (target?.location !== "Local") {
    showToast({ kind: "blocked", title: "Agent Sessions needs a verified local pane",
      body: "SSH and unknown targets are unavailable. No agent was started." });
    return;
  }
  find.set(null);
  if (current) current.shown.set(true);
  else open(target);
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
    showToast({ kind: "info", title: "Select less text to fit the agent draft." });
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
        const t = entry.chat.target;
        const pane = panes.find(p => p.id === id);
        if (resolveTarget(t, pane, connection) === t) continue;
        remove(id);
        if (pane && pane.exited == null) showToast({ kind: "info",
          title: "Agent session ended", body: "The pane, host or working directory changed." });
      }
    });
  });
  cleanup(() => {
    for (const id of entries().keys()) remove(id);
  });
}

function Preferences() {
  const copied = signal("");
  let timer: number | undefined;
  cleanup(() => clearTimeout(timer));
  const copyInstall = async (id: string) => {
    await Clipboard.writeText(agentFor(id).install);
    copied.set(id);
    clearTimeout(timer);
    timer = setTimeout(() => copied.set(""), 2400);
  };
  return (
    <View testID="page-agent-sessions">
      <Section title="Agent" footnote="Install and sign in to the agent first. Opening the view does not start a process.">
        <Card>
          <Row first label="Default for new sessions" control={
            <PopupSelect label="Default agent" testID="agent-default" value={agentFor(settings().agentDefault).value}
              options={agents} onChange={v => setSetting("agentDefault", v)} />
          } />
          {agents.filter(a => a.command).map(a => (
            <Row label={a.label} description={a.command} control={<Button variant="link" size="sm"
              testID={"agent-install-" + a.value} icon={copied() === a.value ? "check" : "copy"}
              label={copied() === a.value ? "Copied" : "Copy install command"} onPress={() => void copyInstall(a.value)} />} />
          ))}
        </Card>
      </Section>
      <Section title="Custom ACP command" footnote={'Use a trusted executable name or absolute path. Double-quote arguments with spaces. No shell expansion. This command is saved in plain text, so keep credentials out of it.'}>
        <Card>
          <View class="p-3">
            <TextField label="Custom ACP command" testID="agent-custom-command" mono placeholder="/path/to/agent --acp"
              value={settings().agentCustomCommand} onChange={v => setSetting("agentCustomCommand", v)} />
          </View>
        </Card>
      </Section>
      <Section title="Conversation" footnote="Adapters run as your user in the pane’s directory. Only requests sent by the adapter can be reviewed here. The adapter controls its own files, history and network access.">
        <Card>
          <Row first label="Connect before the first message" description="Check the agent’s mode before sending. If off, Send connects and uses its defaults." control={
            <Switch checked={settings().agentReviewMode} label="Connect before the first message" testID="agent-review-mode"
              onChange={on => setSetting("agentReviewMode", on)} />
          } />
          <Row label="Expand tool details by default" control={
            <Switch checked={settings().agentExpandTools} label="Expand tool details" testID="agent-expand-tools"
              onChange={on => setSetting("agentExpandTools", on)} />
          } />
        </Card>
      </Section>
    </View>
  );
}

export const agentSessions: BuiltIn = {
  id: "agent-sessions", title: "Agent Sessions", setting: "agentSessionsEnabled",
  description: "Run local ACP chats in panes. Turning this off ends all agent sessions.",
  pane: { icon: "sparkles", command: "agent.toggle", visible: () => !!focused()?.shown(), toggle },
  preferences: Preferences, activate,
  commands: [
    { id: "agent.toggle", title: "Toggle Agent Sessions", group: "View", palette: true,
      keywords: "acp chat codex claude opencode 智能体会话", mac: ["cmd+shift+a"], other: ["ctrl+alt+a"],
      enabled: () => focusedPaneId() != null, run: toggle },
    { id: "agent.new", title: "New Agent Session", group: "Pane", palette: true,
      keywords: "acp chat 新建智能体会话", enabled: () => focusedPaneTarget()?.location === "Local",
      run: () => { const entry = focused(); if (entry) entry.fresh(); else toggle(); } },
    { id: "agent.history", title: "Show Agent Session History", group: "Pane", palette: true,
      keywords: "acp resume restore 历史会话", enabled: () => focusedPaneTarget()?.location === "Local" &&
        (focused()?.chat.canBrowse() ?? true), run: showHistory },
    { id: "agent.quote", title: "Add Selection to Agent Draft", group: "Pane", palette: true, terminalSelection: true,
      keywords: "ask acp prompt quote terminal output", mac: ["cmd+alt+l"], other: ["ctrl+alt+shift+l"],
      enabled: () => !focused()?.shown() && focusedPaneTarget()?.location === "Local" &&
        !!selectedPanes()[focusedPaneId()!] && !focused()?.chat.state().permissions.length,
      run: () => void quoteSelection() },
    { id: "agent.settings", title: "Agent Sessions Settings...", group: "View", palette: true,
      keywords: "acp adapter custom", run: preferences },
    { id: "agent.stop", title: "Stop Agent Response", group: "Pane", palette: true,
      enabled: () => focused()?.chat.state().phase === "working", run: () => focused()?.chat.cancel() },
  ],
};
