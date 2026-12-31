import { signal, type Signal } from "nsh";
import type { PaneTarget } from "../../nex/target";
import type { Activity } from "../../nex/types";
import { t } from "../../state/i18n";
import { agentPermissionModes, settings, type AgentPermissionMode, type McpServerDef } from "../../state/settings";
import type { ProgramKind } from "../../ui/program";
import { agentFor, agents, mcpServersForAgent, type AgentSpec } from "./catalog";
import {
  caption, finalizeTurnRows, formatElapsed, interrupt, isMode, object, objects, permission,
  pushText, readCommands, readConfig, string, timeline,
  type AgentCommand, type AgentInfo, type Config, type ContextUsage, type HistoryItem, type Id, type ObjectValue,
  type Permission, type Row,
} from "./model";
import { decidePermission, readOnlyChoice } from "./permissions";
import { messageOf, Protocol, type Pipes } from "./protocol";

export { agents, agentFor };

export type Phase =
  | "draft"
  | "starting"
  | "listing"
  | "loading"
  | "ready"
  | "working"
  | "stopping"
  | "configuring"
  | "failed";

export interface SessionView {
  phase: Phase;
  title: string;
  rows: Row[];
  permissions: Permission[];
  permissionMode: AgentPermissionMode;
  config: Config[];
  commands: AgentCommand[];
  /** Structured context window usage from `usage_update`. */
  contextUsage: ContextUsage | null;
  /** Adapter identity reported in `initialize.result.agentInfo`. */
  agentInfo: AgentInfo | null;
  /** Wall-clock ms when the current turn started (`null` when not working). */
  turnStartedAt: number | null;
  /** Last stream, permission or phase update, in wall-clock milliseconds. */
  activityAt: number;
  /** Elapsed ms of the most recently completed turn (for "Worked for Xs"). */
  lastTurnDurationMs: number | null;
  /** Unacknowledged successful turn completion (`end_turn`), cleared by `markSeen()` or next turn. */
  unseenDone: boolean;
  /** Unacknowledged turn/connection error, cleared by `markSeen()` or next turn/connect. */
  unseenError: boolean;
  history: HistoryItem[] | null;
  cursor: string;
  error: string;
}

export interface SessionOptions {
  permissionMode?: AgentPermissionMode;
  /** Extra environment variables for a provider (defaults to the resolved catalog spec's `env`). */
  env?: (provider: string) => Record<string, string> | undefined;
  /** MCP servers for a provider (defaults to `settings().agentMcpServers`). */
  mcpServers?: (provider: string) => readonly McpServerDef[];
}

type Restrictions = Map<string, { restricted: string; previous: string }>;

class UnconfirmedOption extends Error {
  constructor(readonly id: string) {
    super(t("ext.agentSessions.configNotConfirmed"));
  }
}

const initial = (permissionMode: AgentPermissionMode): SessionView => ({
  permissionMode,
  phase: "draft",
  title: "",
  rows: [],
  permissions: [],
  config: [],
  commands: [],
  contextUsage: null,
  agentInfo: null,
  activityAt: Date.now(),
  turnStartedAt: null,
  lastTurnDurationMs: null,
  unseenDone: false,
  unseenError: false,
  history: null,
  cursor: "",
  error: "",
});

export const idle = (phase: Phase) => phase === "draft" || phase === "ready" || phase === "failed";
export const generating = (phase: Phase) => phase === "working" || phase === "stopping";

// Lifetime is the pane and its immutable target, never the tab's view.
// Keep only the adapter's opaque id in memory, no local transcript database.
export class Session {
  readonly state: Signal<SessionView>;
  readonly draft = signal("");
  readonly provider = signal("codex");
  private client?: Protocol;
  private sessionId = "";
  private canResume = false;
  private historyRequest = 0;
  private early: ObjectValue[] = [];
  private buffered: ObjectValue[] = [];
  private flushTimer?: number;
  private received = 0;
  private disposed = false;
  private saved = new Map<string, { draft: string; sandbox?: Restrictions }>();
  private readonly defaultPermission: AgentPermissionMode;
  private readonly answered = new Set<Id>();
  private readOnly: Restrictions = new Map();

  constructor(
    readonly target: PaneTarget,
    provider: string,
    private pipes: Pipes,
    private command: (provider: string) => string,
    private options?: SessionOptions,
  ) {
    this.defaultPermission = options?.permissionMode ?? settings().agentPermissionMode;
    this.state = signal(initial(this.defaultPermission));
    this.provider.set(agentFor(provider).value);
  }

  /** Resolved catalog entry for the active provider. */
  agent(): AgentSpec {
    return agentFor(this.provider());
  }

  /** Program kind used for Sidebar, Tabs, Inbox, and Chat marks. */
  program(): ProgramKind {
    return this.agent().program;
  }

  /**
   * Adapt ACP protocol phases to the activity vocabulary shared with terminals:
   * - `"Blocked"`: one or more permission requests are waiting on the user.
   * - `"Error"`: unacknowledged turn or connection failure.
   * - `"Working"`: actively executing a turn (`"working"` or `"stopping"` only; NEVER `"starting"`/`"listing"`/`"loading"`/`"configuring"`).
   * - `"Done"`: successful turn completion until `markSeen()` or next turn starts.
   * - `"Idle"`: draft, acknowledged ready, or cancelled.
   */
  activity(): Activity {
    const s = this.state();
    if (s.permissions.length > 0) return "Blocked";
    if (s.unseenError) return "Error";
    if (s.phase === "working" || s.phase === "stopping") return "Working";
    if (s.unseenDone) return "Done";
    return "Idle";
  }

  /** Concise human-readable status message for Inbox, Sidebar, Notifications, and Agent Status. */
  activityMessage(): string {
    const s = this.state();
    if (s.permissions.length > 0) {
      const ask = s.permissions[0];
      return caption(ask.tool.title || t("ext.agentSessions.permissionNeeded") + " (" + ask.tool.kind + ")", 120);
    }
    if (s.unseenError && s.error) {
      return caption(s.error, 120);
    }
    if (s.phase === "stopping") {
      return t("ext.agentSessions.stopping");
    }
    if (s.phase === "working") {
      for (let i = s.rows.length - 1; i >= 0; i--) {
        const row = s.rows[i];
        if (row.kind === "user") break;
        if (row.kind === "tool" && (row.tool.status === "in_progress" || row.tool.status === "pending")) {
          return caption(row.tool.title || row.tool.kind, 120);
        }
        if (row.kind === "thought") return t("ext.agentSessions.thinking");
        if (row.kind === "reply") return t("ext.agentSessions.responding");
      }
      return t("ext.agentSessions.working");
    }
    if (s.unseenDone) {
      if (s.lastTurnDurationMs != null && s.lastTurnDurationMs >= 1000) {
        return t("ext.agentSessions.workedDuration", { time: formatElapsed(s.lastTurnDurationMs) });
      }
      return t("ext.agentSessions.complete");
    }
    return "";
  }

  /**
   * Acknowledges unacknowledged `"Done"` or `"Error"` status back to `"Idle"`
   * when the user focuses/views the pane, without erasing the chat error banner.
   */
  markSeen() {
    if (this.disposed) return;
    const s = this.state();
    if (!s.unseenDone && !s.unseenError) return;
    this.patch({ unseenDone: false, unseenError: false });
  }

  private resolveMcpServers(): ObjectValue[] {
    const id = this.provider();
    const servers = this.options?.mcpServers ? this.options.mcpServers(id) : settings().agentMcpServers;
    return mcpServersForAgent(servers, id);
  }

  private resolveEnv(): Record<string, string> | undefined {
    const id = this.provider();
    return this.options?.env ? this.options.env(id) : agentFor(id).env;
  }

  private patch(patch: Partial<SessionView>) {
    if (this.disposed) return;
    this.state.update(s => ({
      ...s, ...patch,
      activityAt: patch.rows || patch.permissions || patch.phase ? Date.now() : s.activityAt,
    }));
  }

  private flush() {
    if (this.flushTimer !== undefined) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.buffered.length) return;
    let rows = this.state().rows;
    const replay = this.state().phase === "loading";
    const now = replay ? undefined : Date.now();
    for (const update of this.buffered) rows = timeline(rows, update, replay, now);
    this.buffered = [];
    this.patch({ rows });
  }

  private update(params: ObjectValue) {
    if (!this.sessionId && this.state().phase === "starting") {
      // Some adapters advertise slash commands just before session/new returns.
      if (this.early.length < 64) this.early.push(params);
      return;
    }
    if (!this.sessionId || params.sessionId !== this.sessionId) return;
    const u = object(params.update);
    switch (u.sessionUpdate) {
      case "session_info_update":
        if (string(u.title)) this.patch({ title: caption(string(u.title)) });
        break;
      case "config_option_update": this.patch({ config: readConfig(u) }); break;
      case "current_mode_update":
        if (string(u.currentModeId)) this.patch({ config: this.state().config.map(c =>
          isMode(c) ? { ...c, value: string(u.currentModeId) } : c) });
        break;
      case "available_commands_update":
        this.patch({ commands: readCommands(u.availableCommands) });
        break;
      case "usage_update":
        if (typeof u.used === "number" && typeof u.size === "number" && Number.isFinite(u.used) && Number.isFinite(u.size) && u.size > 0) {
          const used = Math.max(0, u.used);
          const size = u.size;
          this.patch({ contextUsage: { used, size } });
        } else this.patch({ contextUsage: null });
        break;
      default: {
        if (this.state().phase !== "working" && this.state().phase !== "loading") return;
        this.received += JSON.stringify(u).length;
        if (this.received > 32 * 1024 * 1024 || this.state().rows.length > 10000) {
          this.fail(t("ext.agentSessions.displayLimit"));
          return;
        }
        // A single reactive write per frame, even during history replay.
        this.buffered.push(u);
        if (this.buffered.length >= 256) this.flush();
        else this.flushTimer ??= setTimeout(() => this.flush(), 24);
      }
    }
  }

  private ask(id: Id, params: ObjectValue) {
    this.flush();
    const s = this.state();
    if (s.permissions.some(p => p.id === id) || this.answered.has(id)) return;
    const request = permission(id, params, s.rows);
    if (s.phase !== "working" || params.sessionId !== this.sessionId || !request || s.permissions.length >= 16) {
      this.client?.answer(id);
      return;
    }
    this.answered.add(id);
    const decision = decidePermission(s.permissionMode, request);
    if ("answer" in decision) {
      this.client?.answer(id, decision.answer);
      if (decision.denied) {
        this.patch({ rows: pushText(s.rows, "notice", t("ext.agentSessions.sandboxDenied") + " · " + caption(request.tool.title), Date.now()) });
      }
      return;
    }
    this.patch({ permissions: [...s.permissions, decision.ask] });
  }

  answer(ask: Permission, optionId?: string) {
    const s = this.state();
    if (s.permissions[0] !== ask || (optionId != null && !ask.options.some(o => o.id === optionId))) return;
    this.patch({ permissions: s.permissions.slice(1) });
    this.client?.answer(ask.id, optionId);
  }

  private dismissPermissions() {
    const outstanding = this.state().permissions;
    if (!outstanding.length) return;
    this.patch({ permissions: [] });
    for (const p of outstanding) this.client?.answer(p.id);
  }

  private async connect() {
    if (this.disposed) throw new Error(t("ext.agentSessions.sessionEnded"));
    if (this.client) return this.client;
    const command = this.command(this.provider()).trim();
    if (!command) throw new Error(t("ext.agentSessions.missingCommand"));
    const rpc = new Protocol(this.pipes, {
      update: p => this.update(p),
      permission: (id, p) => this.ask(id, p),
      failed: e => this.fail(e),
    });
    this.client = rpc;
    const { capabilities, agentInfo } = await rpc.connect(this.target, command, this.resolveEnv());
    if (rpc === this.client && agentInfo) this.patch({ agentInfo });
    const list = object(capabilities.sessionCapabilities).list;
    this.canResume = capabilities.loadSession === true && !!list && typeof list === "object";
    return rpc;
  }

  canConfigure(option?: Config) {
    return !!option && (this.state().permissionMode !== "sandbox" || (!this.readOnly.has(option.id) && !readOnlyChoice(option)));
  }

  private async applyOption(rpc: Protocol, option: Config, value: string) {
    const data = await rpc.request(option.legacy ? "session/set_" + option.legacy : "session/set_config_option",
      { sessionId: this.sessionId, ...(option.legacy ? { [option.legacy + "Id"]: value } : { configId: option.id, value }) });
    if (rpc !== this.client) return;
    // Legacy set_mode/set_model acknowledge with an empty object. Modern
    // set_config_option must report the resulting configuration. Never erase
    // an advertised read-only choice on a malformed or incomplete response.
    const config = option.legacy
      ? this.state().config.map(c => c.id === option.id ? { ...c, value } : c)
      : readConfig(data);
    if (!config.some(c => c.id === option.id)) throw new UnconfirmedOption(option.id);
    this.patch({ config });
  }

  private async restrict(rpc: Protocol) {
    // The adapter can remember read-only across session/load. Keep the
    // original choice for that exact id if it is still the one we changed.
    for (const option of this.state().config) {
      const target = readOnlyChoice(option);
      if (!target) continue;
      const saved = this.readOnly.get(option.id);
      if (option.value !== target.value || saved?.restricted !== target.value) {
        this.readOnly.set(option.id, { restricted: target.value, previous: option.value });
      }
    }
    await this.syncRestrictions(rpc, "restricted");
  }

  private restrictionsMet(to: "restricted" | "previous" = "restricted") {
    const config = this.state().config;
    for (const [id, choice] of this.readOnly) {
      if (!config.some(c => c.id === id && c.value === choice[to])) return false;
    }
    return to === "previous" || config.every(c => (readOnlyChoice(c)?.value ?? c.value) === c.value);
  }

  // Only move between the two advertised values. A user-selected read-only
  // mode has the same value on both sides and must never become writable.
  private async syncRestrictions(rpc: Protocol, to: "restricted" | "previous", unconfirmed?: string) {
    const from = to === "restricted" ? "previous" : "restricted";
    const error = () => new Error(t(to === "restricted" ? "ext.agentSessions.readOnlyRequired" : "ext.agentSessions.restoreModeFailed"));
    for (const [id, choice] of this.readOnly) {
      const option = this.state().config.find(c => c.id === id);
      // A missing result can mean the adapter wrote the option anyway.
      // In that case reapply the last confirmed value even if the UI shows it.
      if (option?.value === choice[to] && id !== unconfirmed) continue;
      if (!option || (option.value !== choice[from] && option.value !== choice[to]) ||
          !option.options.some(o => o.value === choice[to])) throw error();
      await this.applyOption(rpc, option, choice[to]);
      if (rpc !== this.client) return;
    }
    // Changing one option can reset another. Check the entire set at once.
    if (!this.restrictionsMet(to)) throw error();
  }

  canChangePermission() {
    const s = this.state();
    return !this.disposed && idle(s.phase) && !s.permissions.length && !s.history && (s.phase !== "failed" || !s.rows.length);
  }

  async setPermissionMode(mode: AgentPermissionMode) {
    const s = this.state();
    if (!this.canChangePermission() || !agentPermissionModes.includes(mode) || mode === s.permissionMode) return;
    const rpc = this.client;
    if (!rpc || !this.sessionId || (mode !== "sandbox" && s.permissionMode !== "sandbox")) {
      this.patch({ permissionMode: mode });
      return;
    }
    this.patch({ phase: "configuring", error: "" });
    try {
      if (mode === "sandbox") await this.restrict(rpc);
      else await this.syncRestrictions(rpc, "previous");
      if (rpc !== this.client) return;
      if (mode !== "sandbox") this.readOnly.clear();
      this.patch({ phase: "ready", permissionMode: mode });
    } catch (e) {
      if (rpc !== this.client) return;
      // Changes are individual ACP calls. Roll back a partial switch before
      // accepting another turn. Disconnect if rollback cannot be confirmed.
      try {
        const target = s.permissionMode === "sandbox" ? "restricted" : "previous";
        await this.syncRestrictions(rpc, target, e instanceof UnconfirmedOption ? e.id : undefined);
      } catch (rollback) {
        if (rpc === this.client) this.fail(messageOf(rollback));
        return;
      }
      if (rpc !== this.client) return;
      if (s.permissionMode !== "sandbox") this.readOnly.clear();
      this.patch({ phase: "ready", error: messageOf(e) });
    }
  }

  private async prepare() {
    this.patch({ phase: "starting", error: "", unseenError: false, history: null });
    try {
      const rpc = await this.connect();
      if (rpc !== this.client) return;
      const data = await rpc.request("session/new", {
        cwd: this.target.cwd,
        mcpServers: this.resolveMcpServers(),
      });
      if (rpc !== this.client) return;
      this.sessionId = string(data.sessionId);
      if (!this.sessionId) throw new Error(t("ext.agentSessions.noSessionId"));
      this.patch({ config: readConfig(data) });
      for (const params of this.early) this.update(params);
      this.early = [];
      if (this.state().permissionMode === "sandbox") await this.restrict(rpc);
      if (rpc !== this.client) return;
      this.patch({ phase: "ready" });
    } catch (e) { this.fail(messageOf(e)); }
  }

  async start(send = false) {
    const phase = this.state().phase;
    if (this.disposed || !idle(phase) || (phase === "failed" && this.state().rows.length)) return;
    const text = this.draft().trim();
    if (send && (!text || text.length > 128000)) return;
    if (!this.sessionId) await this.prepare();
    const rpc = this.client;
    if (!send || !rpc || this.state().phase !== "ready" || !this.sessionId) return;
    if (this.state().permissionMode === "sandbox" && !this.restrictionsMet()) return this.fail(t("ext.agentSessions.readOnlyRequired"));
    this.answered.clear();
    if (this.draft().trim() === text) this.draft.set("");
    const startedAt = Date.now();
    this.patch({
      phase: "working",
      error: "",
      unseenDone: false,
      unseenError: false,
      turnStartedAt: startedAt,
      title: this.state().title || caption(text),
      rows: pushText(this.state().rows, "user", text, startedAt),
      history: null,
    });
    try {
      const result = await rpc.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] });
      if (rpc !== this.client) return;
      const finishedAt = Date.now();
      this.flush();
      this.dismissPermissions();
      const reason = string(result.stopReason);
      const cancelled = reason === "cancelled" || this.state().phase === "stopping";
      const incomplete = !cancelled && reason !== "end_turn";
      const error = !incomplete ? "" :
        reason === "refusal" ? t("ext.agentSessions.declined") :
        reason === "max_tokens" ? t("ext.agentSessions.tokenLimit") :
        reason === "max_turn_requests" ? t("ext.agentSessions.requestLimit") :
        t("ext.agentSessions.interruptedTurn", { reason: caption(reason, 100) || t("ext.agentSessions.unknownReason") });
      const settledRows = finalizeTurnRows(this.state().rows, finishedAt);
      const rows = cancelled
        ? pushText(interrupt(settledRows, finishedAt), "notice", t("ext.agentSessions.stopped"), finishedAt)
        : incomplete ? interrupt(settledRows, finishedAt) : settledRows;
      const turnStart = this.state().turnStartedAt;
      const durationMs = turnStart != null ? Math.max(0, finishedAt - turnStart) : null;
      this.patch({
        phase: "ready",
        rows,
        turnStartedAt: null,
        lastTurnDurationMs: durationMs,
        error,
        unseenDone: !cancelled && !incomplete,
        unseenError: incomplete,
      });
    } catch (e) {
      if (rpc !== this.client) return;
      const finishedAt = Date.now();
      this.flush();
      this.dismissPermissions();
      const turnStart = this.state().turnStartedAt;
      const durationMs = turnStart != null ? Math.max(0, finishedAt - turnStart) : null;
      this.patch({
        phase: "ready",
        rows: interrupt(finalizeTurnRows(this.state().rows, finishedAt), finishedAt),
        turnStartedAt: null,
        lastTurnDurationMs: durationMs,
        error: messageOf(e),
        unseenError: true,
        unseenDone: false,
      });
    }
  }

  cancel() {
    if (this.state().phase !== "working") return;
    const now = Date.now();
    this.flush();
    this.patch({ phase: "stopping", rows: interrupt(finalizeTurnRows(this.state().rows, now), now) });
    this.dismissPermissions();
    this.client?.cancel(this.sessionId);
  }

  canBrowse() {
    const s = this.state();
    return !this.disposed && idle(s.phase) && (s.phase !== "failed" || !s.rows.length);
  }

  async history(more = false) {
    if (!this.canBrowse()) return;
    const request = ++this.historyRequest;
    const cursor = more ? this.state().cursor : "";
    this.patch({ phase: "listing", error: "", unseenError: false });
    try {
      const rpc = await this.connect();
      if (rpc !== this.client || request !== this.historyRequest) return;
      if (!this.canResume) {
        this.patch({ phase: this.sessionId ? "ready" : "draft", error: t("ext.agentSessions.noHistory") });
        return;
      }
      const page = await rpc.request("session/list", { cwd: this.target.cwd, ...(cursor ? { cursor } : {}) });
      if (rpc !== this.client || request !== this.historyRequest) return;
      const history = cursor ? [...(this.state().history ?? [])] : [];
      const seen = new Set(history.map(item => item.id));
      for (const h of objects(page.sessions)) {
        const id = string(h.sessionId);
        if (id && h.cwd === this.target.cwd && !seen.has(id)) {
          seen.add(id);
          history.push({ id, title: caption(string(h.title) || id), updated: string(h.updatedAt) });
        }
      }
      this.patch({ phase: this.sessionId ? "ready" : "draft", history, cursor: page.nextCursor === cursor ? "" : string(page.nextCursor) });
    } catch (e) {
      if (request !== this.historyRequest) return;
      if (!this.sessionId) this.fail(messageOf(e));
      else if (this.client) this.patch({ phase: "ready", error: messageOf(e) });
    }
  }

  closeHistory() {
    // Dismissing a paged search must also retire any late response.
    ++this.historyRequest;
    const phase = this.state().phase;
    this.patch({ history: null, cursor: "", phase: phase === "listing" ? (this.sessionId ? "ready" : "draft") : phase });
  }

  async load(item: HistoryItem) {
    const rpc = this.client;
    const prior = this.state();
    if (!rpc || !this.canResume || !idle(prior.phase) || !prior.history?.includes(item)) return;
    if (item.id === this.sessionId) return this.closeHistory();
    const old = this.sessionId;
    const priorRestrictions = this.readOnly;
    const priorDraft = this.draft();
    const saved = this.saved.get(item.id);
    this.draft.set(saved?.draft ?? "");
    this.sessionId = item.id;
    this.received = 0;
    // Preserve a restriction for the very same session, never a temporary
    // permission grant. The adapter may still have our read-only mode set.
    this.readOnly = new Map(saved?.sandbox);
    const mode = saved?.sandbox ? "sandbox" : this.defaultPermission;
    this.state.set({ ...initial(mode), agentInfo: prior.agentInfo, phase: "loading", title: item.title });
    try {
      const data = await rpc.request("session/load", {
        sessionId: item.id,
        cwd: this.target.cwd,
        mcpServers: this.resolveMcpServers(),
      });
      if (rpc !== this.client) return;
      this.flush();
      this.patch({ config: data.configOptions || data.modes || data.models ? readConfig(data) : this.state().config });
      if (this.state().permissionMode === "sandbox") await this.restrict(rpc);
      if (rpc !== this.client) return;
      if (priorDraft || prior.permissionMode === "sandbox") {
        this.saved.set(old, { draft: priorDraft, sandbox: prior.permissionMode === "sandbox" ? priorRestrictions : undefined });
      }
      this.saved.delete(item.id);
      this.patch({ phase: "ready" });
    } catch (e) {
      if (rpc !== this.client) return;
      this.flush();
      this.sessionId = old;
      this.readOnly = priorRestrictions;
      this.draft.set(priorDraft);
      this.state.set({ ...prior, history: null, error: messageOf(e) });
    }
  }

  async configure(option: Config, value: string) {
    const rpc = this.client;
    if (!rpc || !this.canConfigure(option) || this.state().phase !== "ready" || !this.state().config.includes(option) ||
        !option.options.some(o => o.value === value)) return;
    this.patch({ phase: "configuring", error: "", unseenError: false });
    try {
      await this.applyOption(rpc, option, value);
      if (rpc === this.client) this.patch({ phase: "ready" });
    } catch (e) { if (this.client === rpc) this.patch({ phase: "ready", error: messageOf(e) }); }
  }

  private disconnect() {
    this.flush();
    this.client?.close();
    this.client = undefined;
    this.sessionId = "";
    this.early = [];
    this.readOnly.clear();
  }

  private fail(error: string) {
    if (this.disposed || (!this.client && this.state().phase === "failed")) return;
    const now = Date.now();
    this.disconnect();
    this.patch({
      phase: "failed",
      contextUsage: null,
      permissions: [],
      rows: interrupt(finalizeTurnRows(this.state().rows, now), now),
      turnStartedAt: null,
      error,
      unseenError: true,
      unseenDone: false,
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.state().phase === "working") this.cancel();
    this.saved.clear();
    this.disconnect();
  }
}
