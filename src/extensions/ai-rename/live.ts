// A live pane is not a persistent agent conversation. Keep its title in
// memory only and give a fresh identity to every change of source/target.
import { computed } from "nsh";
import { resolveTarget, type PaneTarget } from "../../nex/target";
import { tabPanes, type Model, type PaneInfo, type Status } from "../../nex/types";
import { redactContext } from "./redactor";
import { NATIVE_TITLE_MAX_WIDTH, sanitizeTitle, stripAgentDecoratedTerminalTitle } from "./sanitizer";
import {
  isKnownAgentKind, makeConversationKey, serializeConversationKey,
  type AgentSessionHost, type PaneAgentBinding,
} from "./types";

type Connection = Pick<Status, "state" | "generation">;

interface Entry {
  target: PaneTarget;
  foreground: number | null;
  binding: PaneAgentBinding;
}

function knownAgent(app: string) {
  const name = app.toLowerCase().replace(/\.exe$/, "");
  if (name === "agy") return "antigravity";
  if (name === "claude-code") return "claude";
  return isKnownAgentKind(name) ? name : null;
}

/** Fail closed on credential-like metadata. The OSC is untrusted display
 * text, never evidence of a host, process, directory or conversation id. */
function safeTitle(raw: string): string | null {
  if (!raw || raw.length > 512 || /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(raw)) return null;
  if (redactContext(raw) !== raw || /https?:\/\/|\S+@\S+|(?:^|\s)[~\/]\S+|[\w-]{36,}/i.test(raw)) return null;
  if (/\b(?:password|passwd|secret|token|bearer|api[_-]?key)\s*[:=\s]\s*\S+/i.test(raw)) return null;
  return sanitizeTitle(raw, { maxWidth: NATIVE_TITLE_MAX_WIDTH });
}

/** Known local agents decorate OSC 0/2 titles. They never become model input. */
export function decoratedTitle(pane: PaneInfo): string | null {
  if (pane.context.location !== "Local" || pane.title.length > 512) return null;
  const agent = knownAgent(pane.program);
  if (!agent) return null;
  const title = stripAgentDecoratedTerminalTitle(pane.title, { agent, rawDirectory: pane.cwd });
  return title ? safeTitle(title) : null;
}

export function createLiveAgentSessions(
  getModel: () => Model,
  connection: () => Connection,
): AgentSessionHost {
  let nextId = 0;
  const entries = computed<Map<number, Entry>>((last) => {
    const result = new Map<number, Entry>();
    const state = connection();
    if (state.state !== "connected") return result;
    const model = getModel();
    const panes = new Map(model.panes.map((pane) => [pane.id, pane]));
    for (const session of model.sessions) {
      for (const tab of session.tabs) {
        if (tab.name) continue;
        for (const id of tabPanes(tab)) {
          const pane = panes.get(id);
          if (!pane?.program_status || pane.name || pane.password_input !== false) continue;
          const old = last?.get(id);
          const target = resolveTarget(old?.target, pane, state);
          if (!target) continue;
          const agent = knownAgent(pane.program_status.app);
          const title = safeTitle(pane.program_status.title);
          if (!agent || !title) continue;
          const remote = target.location !== "Local" ? target.location.Ssh : null;
          if (remote && (!remote.host.trim() || !remote.session.trim())) continue;
          const foreground = pane.foreground_pid ?? null;
          const previous = old?.binding;
          const same = old?.target === target && old.foreground === foreground &&
            previous?.tabId === tab.id && previous.sessionId === session.id &&
            previous.agent === agent && previous.programStatusTitle === title;
          const binding: PaneAgentBinding = {
            paneId: id, tabId: tab.id, sessionId: session.id,
            scope: remote ? { kind: "remote", host: remote.host } : { kind: "local" },
            agent,
            conversationId: same ? previous.conversationId : `live-${++nextId}`,
            activity: pane.activity, programStatusTitle: title,
          };
          result.set(id, { target, foreground, binding });
        }
      }
    }
    return result;
  });
  return {
    resolvePaneBinding: (id) => entries().get(id)?.binding ?? null,
    async fetchTitleSeed(key, options) {
      if (options?.signal?.aborted || options?.paneId == null) return null;
      const source = entries().get(options.paneId);
      if (!source) return null;
      const { scope, agent, conversationId, programStatusTitle } = source.binding;
      const current = makeConversationKey(scope, agent, conversationId);
      if (!current || serializeConversationKey(current) !== serializeConversationKey(key)) return null;
      return { nativeTitle: programStatusTitle, nativeTitleSource: "program_status", cwd: source.target.cwd };
    },
  };
}
