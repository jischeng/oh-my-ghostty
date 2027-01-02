import type { PaneTarget } from "../../nex/target";
import { object, string, type AgentInfo, type Id, type ObjectValue } from "./model";

export interface Pipes {
  open(target: PaneTarget, command: string, env?: Record<string, string> | null): Promise<string>;
  read(key: string): Promise<string[]>;
  write(key: string, line: string): boolean;
  close(key: string): void;
}

export interface ConnectResult {
  capabilities: ObjectValue;
  agentInfo: AgentInfo | null;
}

export interface Events {
  update: (params: ObjectValue) => void;
  permission: (id: Id, params: ObjectValue) => void;
  failed: (message: string) => void;
}

type Pending = {
  id: number;
  resolve: (data: ObjectValue) => void;
  reject: (reason: Error) => void;
  timer?: number;
};

export const messageOf = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
const invalid = "Unexpected ACP response. Check that this command speaks ACP over stdio.";

// One client per pane. Request ids from the agent are an independent ID space.
// Serialize client operations while continuing to service agent requests.
export class Protocol {
  private key?: string;
  private serial = 0;
  private pending?: Pending;
  private stopped = false;

  constructor(private pipes: Pipes, private events: Events) {}

  async connect(target: PaneTarget, command: string, env?: Record<string, string>): Promise<ConnectResult> {
    if (target.location !== "Local" || !target.generation || !target.cwd) throw new Error("A verified local pane is required.");
    const hasEnv = !!env && Object.keys(env).length > 0;
    const key = hasEnv
      ? await this.pipes.open(target, command, env)
      : await this.pipes.open(target, command);
    if (this.stopped) {
      this.pipes.close(key);
      throw new Error("Connection closed.");
    }
    this.key = key;
    void this.listen(key);
    const hello = await this.request("initialize", {
      protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: "omg", title: "Oh My Ghostty", version: "1.0.0-alpha.5" },
    });
    if (hello.protocolVersion !== 1) throw new Error("This adapter did not negotiate ACP v1.");
    const rawInfo = object(hello.agentInfo);
    const name = string(rawInfo.name);
    const title = string(rawInfo.title);
    const version = string(rawInfo.version);
    const agentInfo: AgentInfo | null = name || title || version
      ? { name: name || title, ...(title ? { title } : {}), version }
      : null;
    return { capabilities: object(hello.agentCapabilities), agentInfo };
  }

  close() {
    if (this.stopped) return;
    this.stopped = true;
    this.take()?.reject(new Error("Agent disconnected."));
    if (this.key) this.pipes.close(this.key);
    this.key = undefined;
  }

  private fail(reason: unknown) {
    if (this.stopped) return;
    this.close();
    this.events.failed(messageOf(reason));
  }

  private take() {
    const pending = this.pending;
    this.pending = undefined;
    if (pending?.timer != null) clearTimeout(pending.timer);
    return pending;
  }

  private async listen(key: string) {
    try {
      while (!this.stopped) {
        const lines = await this.pipes.read(key);
        for (const line of lines) {
          if (this.stopped) return;
          let data: unknown;
          try { data = JSON.parse(line); }
          catch { throw new Error(invalid); }
          const frame = object(data);
          if (frame.jsonrpc !== "2.0") throw new Error(invalid);
          const { method, id } = frame;
          if (typeof method === "string") {
            if (id === undefined) {
              if (method === "session/update") this.events.update(object(frame.params));
            } else if (typeof id === "number" || typeof id === "string") {
              if (method === "session/request_permission") this.events.permission(id, object(frame.params));
              else this.send({ id, error: { code: -32601, message: "Method not supported" } });
            }
          } else if (this.pending && this.pending.id === id) {
            const request = this.take()!;
            if (frame.error) {
              const error = object(frame.error);
              request.reject(new Error(error.code === -32000
                ? "Sign in with the agent CLI in a terminal, then reconnect."
                : string(error.message).slice(0, 800) || "The agent rejected this request."));
            } else if (frame.result && typeof frame.result === "object") {
              request.resolve(object(frame.result));
            } else {
              request.reject(new Error(invalid));
            }
            // Install the negotiated session id before handling later frames
            // from the same pipe read, including an immediately following EOF.
            await Promise.resolve();
          }
        }
      }
    } catch (e) { this.fail(e); }
  }

  private send(frame: ObjectValue) {
    if (!this.key || !this.pipes.write(this.key, JSON.stringify({ jsonrpc: "2.0", ...frame }))) {
      this.fail("Cannot write to this agent. Check the pane and start a new session.");
    }
  }

  request(method: string, params: ObjectValue): Promise<ObjectValue> {
    if (!this.key || this.pending) return Promise.reject(new Error("Agent is busy or disconnected."));
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      this.pending = { id, resolve, reject };
      if (method !== "session/prompt") {
        this.pending.timer = setTimeout(() => this.fail("Timed out waiting for " + method + "."), 30000);
      }
      this.send({ id, method, params });
    });
  }

  answer(id: Id, optionId?: string) {
    this.send({ id, result: { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } } });
  }

  cancel(sessionId: string) {
    if (!this.pending) return;
    this.pending.timer = setTimeout(() => this.fail("The agent did not stop. Its connection was closed."), 5000);
    this.send({ method: "session/cancel", params: { sessionId } });
  }
}
