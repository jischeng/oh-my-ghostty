import { signal } from "nsh";
import type { PaneTarget } from "../../nex/target";
import {
  caption, interrupt, isMode, object, objects, permission, pushText, readConfig, string, timeline,
  type Config, type HistoryItem, type Id, type ObjectValue, type Permission, type Row,
} from "./model";
import { messageOf, Protocol, type Pipes } from "./protocol";

export const agents = [
  { value: "codex", label: "Codex", command: "codex-acp", install: "npm install -g @agentclientprotocol/codex-acp" },
  { value: "claude", label: "Claude Code", command: "claude-agent-acp", install: "npm install -g @agentclientprotocol/claude-agent-acp" },
  { value: "opencode", label: "OpenCode", command: "opencode acp", install: "npm install -g @opencode/cli" },
  { value: "custom", label: "Custom", command: "", install: "" },
];
export const agentFor = (id: string) => agents.find(a => a.value === id) ?? agents[0];

type Phase = "draft" | "starting" | "listing" | "loading" | "ready" | "working" | "stopping" | "configuring" | "failed";
export interface SessionView {
  phase: Phase;
  title: string;
  rows: Row[];
  permissions: Permission[];
  config: Config[];
  commands: string[];
  usage: string;
  history: HistoryItem[] | null;
  cursor: string;
  error: string;
}
const initial = (): SessionView => ({
  phase: "draft", title: "", rows: [], permissions: [], config: [], commands: [],
  usage: "", history: null, cursor: "", error: "",
});

export const idle = (phase: Phase) => phase === "draft" || phase === "ready" || phase === "failed";
export const generating = (phase: Phase) => phase === "working" || phase === "stopping";

// Lifetime is the pane and its immutable target, never the tab's view.
// Keep only the adapter's opaque id in memory, no local transcript database.
export class Session {
  readonly state = signal<SessionView>(initial());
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
  private drafts = new Map<string, string>();

  constructor(
    readonly target: PaneTarget,
    provider: string,
    private pipes: Pipes,
    private command: (provider: string) => string,
    private notify: (kind: "blocked" | "done" | "error") => void,
  ) {
    this.provider.set(agentFor(provider).value);
  }

  private patch(patch: Partial<SessionView>) {
    if (!this.disposed) this.state.update(s => ({ ...s, ...patch }));
  }

  private flush() {
    if (this.flushTimer !== undefined) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.buffered.length) return;
    let rows = this.state().rows;
    const replay = this.state().phase === "loading";
    for (const update of this.buffered) rows = timeline(rows, update, replay);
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
        this.patch({ commands: objects(u.availableCommands).map(c => string(c.name)).filter(Boolean).slice(0, 100) });
        break;
      case "usage_update":
        if (typeof u.used === "number" && typeof u.size === "number" && u.size > 0) {
          this.patch({ usage: (u.used > 0 && u.used < u.size / 100 ? "<1" : Math.round(100 * u.used / u.size)) + "% context" });
        }
        break;
      default: {
        if (this.state().phase !== "working" && this.state().phase !== "loading") return;
        this.received += JSON.stringify(u).length;
        if (this.received > 32 * 1024 * 1024 || this.state().rows.length > 10000) {
          this.fail("This session reached the display limit. Start a new session.");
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
    const ask = permission(id, params, s.rows);
    if (s.phase !== "working" || params.sessionId !== this.sessionId || !ask || s.permissions.length >= 16) {
      this.client?.answer(id);
      return;
    }
    if (s.permissions.some(p => p.id === id)) return;
    this.patch({ permissions: [...s.permissions, ask] });
    this.notify("blocked");
  }

  answer(ask: Permission, optionId?: string) {
    const s = this.state();
    if (s.permissions[0] !== ask || (optionId != null && !ask.options.some(o => o.id === optionId))) return;
    this.patch({ permissions: s.permissions.slice(1) });
    this.client?.answer(ask.id, optionId);
  }

  private dismissPermissions() {
    const outstanding = this.state().permissions;
    this.patch({ permissions: [] });
    for (const p of outstanding) this.client?.answer(p.id);
  }

  private async connect() {
    if (this.disposed) throw new Error("Session ended.");
    if (this.client) return this.client;
    const command = this.command(this.provider()).trim();
    if (!command) throw new Error("Set a command in Agent Sessions settings first.");
    const rpc = new Protocol(this.pipes, {
      update: p => this.update(p),
      permission: (id, p) => this.ask(id, p),
      failed: e => this.fail(e),
    });
    this.client = rpc;
    const capabilities = await rpc.connect(this.target, command);
    const list = object(capabilities.sessionCapabilities).list;
    this.canResume = capabilities.loadSession === true && !!list && typeof list === "object";
    return rpc;
  }

  private async prepare() {
    this.patch({ phase: "starting", error: "", history: null });
    try {
      const rpc = await this.connect();
      if (rpc !== this.client) return;
      const data = await rpc.request("session/new", { cwd: this.target.cwd, mcpServers: [] });
      if (rpc !== this.client) return;
      this.sessionId = string(data.sessionId);
      if (!this.sessionId) throw new Error("The adapter returned no session ID.");
      this.patch({ phase: "ready", config: readConfig(data) });
      for (const params of this.early) this.update(params);
      this.early = [];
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
    if (this.draft().trim() === text) this.draft.set("");
    this.patch({ phase: "working", error: "", title: this.state().title || caption(text),
      rows: pushText(this.state().rows, "user", text), history: null });
    try {
      const result = await rpc.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] });
      if (rpc !== this.client) return;
      this.flush();
      this.dismissPermissions();
      const reason = string(result.stopReason);
      const cancelled = reason === "cancelled" || this.state().phase === "stopping";
      const message = cancelled ? "Stopped" : reason === "end_turn" ? "" :
        reason === "refusal" ? "Request declined" : "Turn ended · " + (reason || "unknown reason");
      const rows = this.state().rows;
      this.patch({ phase: "ready", rows: message ? pushText(interrupt(rows), "notice", message) : rows });
      if (!cancelled) this.notify("done");
    } catch (e) {
      if (rpc !== this.client) return;
      this.flush();
      this.dismissPermissions();
      this.patch({ phase: "ready", rows: interrupt(this.state().rows), error: messageOf(e) });
      this.notify("error");
    }
  }

  cancel() {
    if (this.state().phase !== "working") return;
    this.flush();
    this.patch({ phase: "stopping", rows: interrupt(this.state().rows) });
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
    this.patch({ phase: "listing", error: "" });
    try {
      const rpc = await this.connect();
      if (rpc !== this.client || request !== this.historyRequest) return;
      if (!this.canResume) {
        this.patch({ phase: this.sessionId ? "ready" : "draft", error: "This agent does not support both session listing and replay." });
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
    if (this.draft()) this.drafts.set(old, this.draft());
    else this.drafts.delete(old);
    this.draft.set(this.drafts.get(item.id) ?? "");
    this.sessionId = item.id;
    this.received = 0;
    this.state.set({ ...initial(), phase: "loading", title: item.title });
    try {
      const data = await rpc.request("session/load", { sessionId: item.id, cwd: this.target.cwd, mcpServers: [] });
      if (rpc !== this.client) return;
      this.flush();
      this.patch({ phase: "ready", config: data.configOptions || data.modes || data.models ? readConfig(data) : this.state().config });
    } catch (e) {
      if (rpc !== this.client) return;
      this.flush();
      this.sessionId = old;
      this.draft.set(this.drafts.get(old) ?? "");
      this.state.set({ ...prior, history: null, error: messageOf(e) });
    }
  }

  async configure(option: Config, value: string) {
    const rpc = this.client;
    if (!rpc || this.state().phase !== "ready" || !this.state().config.includes(option) ||
        !option.options.some(o => o.value === value)) return;
    this.patch({ phase: "configuring", error: "" });
    try {
      const result = await rpc.request(option.legacy ? "session/set_" + option.legacy : "session/set_config_option",
        { sessionId: this.sessionId, ...(option.legacy ? { [option.legacy + "Id"]: value } : { configId: option.id, value }) });
      if (rpc === this.client) this.patch({ phase: "ready", config: option.legacy
        ? this.state().config.map(c => c.id === option.id ? { ...c, value } : c) : readConfig(result) });
    } catch (e) { if (this.client === rpc) this.patch({ phase: "ready", error: messageOf(e) }); }
  }

  changeProvider(provider: string) {
    if (this.sessionId || !idle(this.state().phase)) return;
    this.disconnect();
    this.provider.set(agentFor(provider).value);
    this.state.set(initial());
  }

  private disconnect() {
    this.flush();
    this.client?.close();
    this.client = undefined;
    this.sessionId = "";
    this.early = [];
  }

  private fail(error: string) {
    if (this.disposed || (!this.client && this.state().phase === "failed")) return;
    this.disconnect();
    this.patch({ phase: "failed", permissions: [], rows: interrupt(this.state().rows), error });
    this.notify("error");
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.state().phase === "working") this.cancel();
    this.drafts.clear();
    this.disconnect();
  }
}
