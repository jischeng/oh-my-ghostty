// ACP agent catalog: built-ins aligned with Tern, user Custom Agents, PATH
// availability probing, and MCP server filtering/serialization for session/new.
import { signal } from "nsh";
import { Acp } from "nex-native";
import { settings, type CustomAgentDef, type McpServerDef } from "../../state/settings";
import type { ProgramKind } from "../../ui/program";
import type { ObjectValue } from "./model";

export interface AgentSpec {
  /** Stable id: "claude", "codex", "antigravity", "opencode", "copilot", "vibe", or custom id. */
  readonly id: string;
  /** Alias for `id` (kept for PopupSelect and legacy callers). */
  readonly value: string;
  /** Display name ("Claude Code", "Codex", "Antigravity", ...). */
  readonly label: string;
  /** Whether this agent comes from the built-in catalog or user settings. */
  readonly source: "builtin" | "custom";
  /** CLI binary a user types (e.g. "claude", "agy"), for built-ins. */
  readonly cli?: string;
  /** ACP entry-point executable name or absolute path. */
  readonly binary: string;
  /** Command line passed to `Acp.open`. */
  readonly command: string;
  /** Optional extra environment variables (custom agents). */
  readonly env?: Record<string, string>;
  /** Install hint shown in Settings › Agents. */
  readonly install: string;
  /** ProgramKind for icons across Sidebar, Inbox, Tabs, and Chat. */
  readonly program: ProgramKind;
}

/** Built-in ACP agents aligned with Tern plus OpenCode. */
export const BUILTIN_AGENTS: readonly AgentSpec[] = [
  {
    id: "claude",
    value: "claude",
    label: "Claude Code",
    source: "builtin",
    cli: "claude",
    binary: "claude-agent-acp",
    command: "claude-agent-acp",
    install: "npm install -g @agentclientprotocol/claude-agent-acp",
    program: "claude",
  },
  {
    id: "codex",
    value: "codex",
    label: "Codex",
    source: "builtin",
    cli: "codex",
    binary: "codex-acp",
    command: "codex-acp",
    install: "npm install -g @agentclientprotocol/codex-acp",
    program: "codex",
  },
  {
    id: "antigravity",
    value: "antigravity",
    label: "Antigravity",
    source: "builtin",
    cli: "agy",
    binary: "agy",
    command: "agy acp",
    install: "Install Antigravity CLI (agy)",
    program: "antigravity",
  },
  {
    id: "opencode",
    value: "opencode",
    label: "OpenCode",
    source: "builtin",
    cli: "opencode",
    binary: "opencode",
    command: "opencode acp",
    install: "npm install -g opencode-ai",
    program: "opencode",
  },
  {
    id: "copilot",
    value: "copilot",
    label: "GitHub Copilot",
    source: "builtin",
    cli: "copilot",
    binary: "copilot",
    command: "copilot --acp",
    install: "npm install -g @github/copilot",
    program: "copilot",
  },
  {
    id: "vibe",
    value: "vibe",
    label: "Mistral Vibe",
    source: "builtin",
    cli: "vibe",
    binary: "vibe-acp",
    command: "vibe-acp",
    install: "uv tool install mistral-vibe",
    program: "agent",
  },
];

export const BUILTIN_AGENT_IDS: ReadonlySet<string> = new Set(BUILTIN_AGENTS.map(a => a.id));

const AGENT_ALIASES: Record<string, string> = {
  agy: "antigravity",
  "claude-code": "claude",
  "claude-acp": "claude",
  "codex-acp": "codex",
  "github-copilot": "copilot",
  "mistral-vibe": "vibe",
};

export const LEGACY_CUSTOM_AGENT: AgentSpec = {
  id: "custom",
  value: "custom",
  label: "Custom",
  source: "custom",
  binary: "",
  command: "",
  install: "",
  program: "agent",
};

export function normalizeAgentId(id: string): string {
  const clean = id.trim().toLowerCase();
  return AGENT_ALIASES[clean] ?? clean;
}

/** Validates a custom agent id (Tern rules: lowercase alnum + `._-`, 1..64, non-builtin). */
export function validateCustomAgentId(id: string): string | null {
  const clean = id.trim().toLowerCase();
  if (!clean) return "ID cannot be empty.";
  if (clean.length > 64) return "ID must be 64 characters or fewer.";
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(clean)) {
    return "Use lowercase letters, digits, '.', '_' or '-' (starting with a letter or digit).";
  }
  if (BUILTIN_AGENT_IDS.has(clean) || clean in AGENT_ALIASES) {
    return `"${clean}" is reserved for a built-in agent.`;
  }
  return null;
}

function quoteArg(token: string): string {
  if (!token) return '""';
  if (!/[\s"\\]/.test(token)) return token;
  return '"' + token.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function extractBinary(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    return end > 1 ? trimmed.slice(1, end) : trimmed.slice(1);
  }
  return trimmed.split(/\s+/, 1)[0] ?? "";
}

/** Formats a CustomAgentDef into a command line accepted by `Acp.open`. */
export function formatCustomCommand(def: Pick<CustomAgentDef, "command" | "args">): string {
  const base = def.command.trim();
  if (!base) return "";
  const args = (def.args ?? []).filter(a => a.length > 0);
  if (!args.length) return base;
  // When `args` are provided explicitly, quote `base` if it contains spaces and isn't already quoted.
  const head = base.startsWith('"') ? base : quoteArg(base);
  return [head, ...args.map(quoteArg)].join(" ");
}

export function customAgentSpec(def: CustomAgentDef): AgentSpec {
  const id = def.id.trim().toLowerCase();
  const command = formatCustomCommand(def);
  const envEntries = Object.entries(def.env ?? {}).filter(([k]) => k.trim().length > 0);
  return {
    id,
    value: id,
    label: def.name.trim() || id || "Custom",
    source: "custom",
    binary: extractBinary(command),
    command,
    ...(envEntries.length ? { env: Object.fromEntries(envEntries) } : {}),
    install: "",
    program: "agent",
  };
}

/** Returns all built-in agents followed by user custom agents (plus legacy custom if configured). */
export function listAgents(
  customAgents: readonly CustomAgentDef[] = [],
  legacyCustomCommand = "",
): AgentSpec[] {
  const out: AgentSpec[] = [...BUILTIN_AGENTS];
  const seen = new Set<string>(BUILTIN_AGENT_IDS);
  for (const def of customAgents) {
    const id = def.id.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(customAgentSpec(def));
  }
  const legacy = legacyCustomCommand.trim();
  if (legacy && !seen.has("custom")) {
    out.push({
      ...LEGACY_CUSTOM_AGENT,
      binary: extractBinary(legacy),
      command: legacy,
    });
  }
  return out;
}

/** Reactive list of built-in + configured custom agents from current settings. */
export function allAgents(): AgentSpec[] {
  const s = settings();
  return listAgents(s.agentCustomAgents, s.agentCustomCommand);
}

/** Resolves an agent spec by id (handling built-ins, aliases, custom agents, and legacy "custom"). */
export function resolveAgent(
  id: string,
  customAgents: readonly CustomAgentDef[] = [],
  legacyCustomCommand = "",
): AgentSpec {
  const norm = normalizeAgentId(id);
  const catalog = listAgents(customAgents, legacyCustomCommand);
  const exact = catalog.find(a => a.id === norm);
  if (exact) return exact;
  if (norm === "custom") {
    const legacy = legacyCustomCommand.trim();
    return { ...LEGACY_CUSTOM_AGENT, binary: extractBinary(legacy), command: legacy };
  }
  return BUILTIN_AGENTS.find(a => a.id === "codex") ?? BUILTIN_AGENTS[0];
}

/** Looks up an agent in the live settings catalog. */
export function agentFor(id: string): AgentSpec {
  const s = settings();
  return resolveAgent(id, s.agentCustomAgents, s.agentCustomCommand);
}

/** Legacy-compatible static list (built-ins + legacy Custom placeholder). Prefer `allAgents()` in new UI. */
export const agents: AgentSpec[] = [...BUILTIN_AGENTS, LEGACY_CUSTOM_AGENT];

// --- PATH availability probing ---

function probeCommand(spec: AgentSpec) {
  const program = spec.binary;
  return program && /\s/.test(program) ? `"${program}"` : program;
}

/** Cached resolved executable path per command string (`null` = not found on PATH). */
export const agentProbeCache = signal<Record<string, string | null>>({});

export type ProbeFn = (commands: string[]) => Promise<unknown>;

/** Probes PATH availability for all provided agents and updates `agentProbeCache`. */
export async function probeAgents(
  specs: readonly AgentSpec[] = allAgents(),
  prober?: ProbeFn,
): Promise<Record<string, string | null>> {
  // Probe just the executable. An adapter can have a very long argument list
  // and arguments can contain private configuration.
  const commands = [...new Set(specs.map(probeCommand).filter(Boolean))];
  if (!commands.length) return {};
  const fn: ProbeFn | undefined = prober ?? (typeof (Acp as unknown as { probe?: ProbeFn }).probe === "function"
    ? (cmds => (Acp as unknown as { probe: ProbeFn }).probe(cmds))
    : undefined);
  if (!fn) return {};
  try {
    const raw = await fn(commands);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const resolved: Record<string, string | null> = {};
    for (const cmd of commands) {
      if (!Object.hasOwn(raw, cmd)) continue;
      const value = (raw as Record<string, unknown>)[cmd];
      resolved[cmd] = typeof value === "string" && value.length > 0 ? value : null;
    }
    agentProbeCache.update(prev => ({ ...prev, ...resolved }));
    return resolved;
  } catch {
    return {};
  }
}

/** Returns the cached resolved absolute path for `spec`, `null` if confirmed missing, or `undefined` if not probed yet. */
export function agentResolvedPath(
  spec: AgentSpec,
  cache: Record<string, string | null> = agentProbeCache(),
): string | null | undefined {
  const cmd = probeCommand(spec);
  if (!cmd) return null;
  return Object.hasOwn(cache, cmd) ? cache[cmd] : undefined;
}

/** Whether `spec` has a verified executable on PATH (returns `false` until probed or if missing). */
export function agentAvailable(
  spec: AgentSpec,
  cache: Record<string, string | null> = agentProbeCache(),
): boolean {
  const path = agentResolvedPath(spec, cache);
  return typeof path === "string" && path.length > 0;
}

// --- MCP server serialization for ACP `session/new` & `session/load` ---

const HTTP_URL = /^https?:\/\/.+/i;

/** Returns a human-readable validation error for an MCP server, or `null` if valid. */
export function validateMcpServer(server: McpServerDef): string | null {
  if (!server.name.trim()) return "Server name cannot be empty.";
  if (server.transport === "stdio") {
    if (!server.command?.trim()) return "Command cannot be empty.";
    return null;
  }
  if (!HTTP_URL.test(server.url?.trim() ?? "")) {
    return "URL must start with http:// or https://.";
  }
  return null;
}

/** Converts enabled matching `McpServerDef`s into ACP v1 `mcpServers` entries. */
export function mcpServersForAgent(servers: readonly McpServerDef[], agentId: string): ObjectValue[] {
  const norm = normalizeAgentId(agentId);
  const out: ObjectValue[] = [];
  const seen = new Set<string>();
  for (const s of servers) {
    if (!s.enabled) continue;
    const name = s.name.trim();
    if (!name || seen.has(name)) continue;
    if (s.agents.length > 0 && !s.agents.some(a => normalizeAgentId(a) === norm)) continue;
    if (validateMcpServer(s) !== null) continue;
    seen.add(name);
    if (s.transport === "stdio") {
      const env = Object.entries(s.env ?? {})
        .filter(([k]) => k.trim().length > 0)
        .map(([k, v]) => ({ name: k.trim(), value: v }));
      out.push({
        name,
        command: s.command!.trim(),
        args: (s.args ?? []).filter(a => typeof a === "string"),
        env,
      });
    } else {
      const headers = Object.entries(s.headers ?? {})
        .filter(([k]) => k.trim().length > 0)
        .map(([k, v]) => ({ name: k.trim(), value: v }));
      out.push({
        type: s.transport,
        name,
        url: s.url!.trim(),
        headers,
      });
    }
  }
  return out;
}
