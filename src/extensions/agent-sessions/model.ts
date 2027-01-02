// ACP v1 data only. Never interpret a tool's command, path, or Markdown as an
// instruction for the terminal. Diff snapshots belong to the reported call.
export type ObjectValue = Record<string, unknown>;
export const object = (x: unknown): ObjectValue =>
  x && typeof x === "object" && !Array.isArray(x) ? x as ObjectValue : {};
export const string = (x: unknown) => typeof x === "string" ? x : "";
export const objects = (x: unknown) => Array.isArray(x) ? x.map(object) : [];
export const printable = (x: unknown): string =>
  x == null ? "" : typeof x === "string" ? x : JSON.stringify(x, null, 2);
export const caption = (s: string, length = 80) => {
  const line = s.trim().replace(/\s+/g, " ");
  return line.length > length ? line.slice(0, length - 1) + "…" : line;
};

export type Id = string | number;
export interface AgentInfo { name: string; title?: string; version: string }
export interface ContextUsage { used: number; size: number }
export interface Choice { value: string; label: string; description?: string }
export interface Config extends Choice {
  id: string;
  options: Choice[];
  category?: string;
  legacy?: "mode" | "model";
}
export interface AgentCommand { name: string; description: string; hint?: string }

/** Keep adapter metadata as text. Command names must be a single token. */
export function readCommands(raw: unknown): AgentCommand[] {
  const seen = new Set<string>();
  const result: AgentCommand[] = [];
  for (const c of objects(raw)) {
    const name = string(c.name).trim().replace(/^\//, "");
    if (!name || name.length > 64 || /[\s/\x00-\x1f\x7f]/.test(name) || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const hint = caption(string(object(c.input).hint), 80);
    result.push({ name, description: caption(string(c.description), 180), ...(hint ? { hint } : {}) });
    if (result.length === 100) break;
  }
  return result;
}

export interface HistoryItem { id: string; title: string; updated: string }

// Only the metadata already returned for this folder enters the filter.
// Preserve the adapter's order and object identity: load() checks membership.
export function filterHistory(items: HistoryItem[], query: string): HistoryItem[] {
  const fold = (s: string) => s.normalize("NFKC").toLowerCase();
  const words = fold(query).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  return items.filter(item => {
    const haystack = fold([item.title, item.id, item.updated].join(" "));
    return words.every(word => haystack.includes(word));
  });
}
export interface Edit { path: string; before: string; after: string }
export interface Tool {
  id: string;
  title: string;
  kind: string;
  status: string;
  paths: string[];
  input: string;
  output: string;
  edits: Edit[];
  startedAt?: number;
  endedAt?: number;
}
export interface Permission {
  id: Id;
  tool: Tool;
  options: { id: string; name: string; kind: string }[];
}
export interface Step { status: string; content: string }
export type Row = { id: number; startedAt?: number; endedAt?: number } & (
  | { kind: "user" | "reply" | "thought" | "notice"; text: string; messageId?: string }
  | { kind: "tool"; tool: Tool }
  | { kind: "plan"; steps: Step[] }
);

export const isMode = (c: Config) => c.category === "mode" || c.id === "mode";
export const isModel = (c: Config) => c.category === "model" || c.id === "model";
export const isEffort = (c: Config) =>
  c.category === "thought_level"
  || c.id === "thought_level"
  || c.id === "reasoning_effort"
  || c.id === "effort"
  || c.id === "thinking_level";
export const modeConfig = (config: readonly Config[]) => config.find(isMode);
export const modelConfig = (config: readonly Config[]) => config.find(isModel);
export const effortConfig = (config: readonly Config[]) => config.find(isEffort);
export const extraConfig = (config: readonly Config[]) =>
  config.filter(c => !isMode(c) && !isModel(c) && !isEffort(c));
export const selected = (c: Config) => c.options.find(o => o.value === c.value);

// Effort values belong to the adapter and can differ between models. Use the
// advertised option order as the single source of truth for every visual
// representation. Names such as 'ultra' or 'persistent' are model-specific and
// must not be forced into a global ladder.
export function effortIndex(value: string, options: readonly Choice[]): number {
  return options.findIndex(option => option.value === value);
}

const compactEffortLabels = new Set(["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function effortLevels(options: readonly Choice[]) {
  const last = Math.max(1, options.length - 1);
  return options.map(({ value, label }, index) => ({
    value,
    fraction: index / last,
    label: compactEffortLabels.has(label.trim().toLowerCase()) ? label.toLowerCase() : label,
  }));
}

/** The model chip has four bars. Unknown values stay neutral instead of being
 * presented as a made-up middle intensity. */
export function effortTier(value: string, options: readonly Choice[]): number {
  const index = effortIndex(value, options);
  return index < 0 || options.length < 2
    ? 0
    : Math.round(index * 4 / (options.length - 1));
}

/** Compact elapsed time for "Worked for Xs" / "Thought for Xs". */
export function formatElapsed(ms: number): string {
  const clamped = Math.max(0, ms);
  const sec = Math.floor(clamped / 1000);
  if (sec < 1) return "<1s";
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const rem = sec % 60;
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

/** Elapsed duration in ms for a row (thought/tool/reply), or null when untimed. */
export function rowDurationMs(row: Row, now?: number): number | null {
  const start = row.kind === "tool" ? row.tool.startedAt ?? row.startedAt : row.startedAt;
  if (start == null) return null;
  const end = row.kind === "tool" ? row.tool.endedAt ?? row.endedAt ?? now : row.endedAt ?? now;
  if (end == null) return null;
  return Math.max(0, end - start);
}

export function readConfig(payload: ObjectValue): Config[] {
  const choices: Config[] = [];
  for (const c of objects(payload.configOptions)) {
    const options = objects(c.options).flatMap(o => o.group != null ? objects(o.options) : [o])
      .map(o => ({ value: string(o.value), label: string(o.name),
        ...(string(o.description) ? { description: string(o.description) } : {}) })).filter(o => o.label && o.value);
    if (c.type === "select" && string(c.id) && string(c.currentValue) && options.length) {
      choices.push({ id: string(c.id), label: string(c.name) || string(c.id), value: string(c.currentValue), options,
        ...(string(c.category) ? { category: string(c.category) } : {}) });
    }
  }
  if (choices.length) return choices;
  // Older ACP servers expose modes/models separately.
  for (const legacy of ["mode", "model"] as const) {
    const name = legacy === "mode" ? "Mode" : "Model";
    const data = object(payload[legacy + "s"]);
    const value = string(data["current" + name + "Id"]);
    const options = objects(data["available" + name + "s"])
      .map(o => ({ value: string(o.id ?? o.modelId), label: string(o.name),
        ...(string(o.description) ? { description: string(o.description) } : {}) })).filter(o => o.value && o.label);
    if (options.length && value) choices.push({ id: legacy, label: name, value, options, legacy });
  }
  return choices;
}

function textContent(x: unknown) {
  const block = object(x);
  if (block.type === "text") return string(block.text);
  if (block.type === "resource_link") return string(block.name) || string(block.uri);
  if (block.type === "resource") return string(object(block.resource).text) || string(object(block.resource).uri);
  return block.type ? "[" + string(block.type) + "]" : "";
}

const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function readTool(update: ObjectValue, previous?: Tool, now?: number): Tool {
  const parts = objects(update.content);
  const edits = parts.filter(p => p.type === "diff" && typeof p.newText === "string").map(p => ({
    path: string(p.path), before: string(p.oldText), after: string(p.newText),
  }));
  const output = parts.filter(p => p.type === "content").map(p => textContent(p.content)).filter(Boolean).join("\n");
  const status = string(update.status) || previous?.status || "pending";
  const startedAt = previous?.startedAt ?? now;
  const endedAt = previous?.endedAt ?? (TERMINAL_TOOL_STATUSES.has(status) ? now : undefined);
  return {
    id: string(update.toolCallId),
    title: string(update.title) || previous?.title || string(update.name) || "Tool",
    kind: string(update.kind) || previous?.kind || "other",
    status,
    paths: Array.isArray(update.locations)
      ? objects(update.locations).map(o => string(o.path) + (typeof o.line === "number" ? ":" + o.line : ""))
      : previous?.paths ?? [],
    input: update.rawInput == null ? previous?.input ?? "" : printable(update.rawInput),
    output: output || printable(update.rawOutput) || (update.content == null ? previous?.output ?? "" : ""),
    edits: update.content == null ? previous?.edits ?? [] : edits,
    ...(startedAt != null ? { startedAt } : {}),
    ...(endedAt != null ? { endedAt } : {}),
  };
}

// An adapter can restart its call counter each turn. Never borrow inputs
// or replace a diff from an earlier prompt, including replayed history.
function currentTool(rows: Row[], id: unknown): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.kind === "user") break;
    if (row.kind === "tool" && row.tool.id === id) return i;
  }
  return -1;
}

export function permission(id: Id, params: ObjectValue, rows: Row[]): Permission | null {
  const u = object(params.toolCall);
  if (!string(u.toolCallId)) return null;
  const prior = rows[currentTool(rows, u.toolCallId)];
  const tool = readTool(u, prior?.kind === "tool" ? prior.tool : undefined);
  const options = objects(params.options).map(o => ({
    id: string(o.optionId), name: string(o.name), kind: string(o.kind),
  })).filter(o => o.id && o.name && ["reject_once", "reject_always", "allow_once", "allow_always"].includes(o.kind));
  if (!options.length || new Set(options.map(o => o.id)).size !== options.length) return null;
  // Reject first. Never make a remembered grant the primary/default action.
  options.sort((a, b) => Number(a.kind.startsWith("allow")) - Number(b.kind.startsWith("allow")));
  return { id, tool, options };
}

export function pushText(rows: Row[], kind: "user" | "notice", text: string, now?: number): Row[] {
  return [...rows, { id: (rows.at(-1)?.id ?? 0) + 1, kind, text, ...(now != null ? { startedAt: now } : {}) }];
}

/** Closes any open trailing thought/reply timestamp when a turn settles. */
export function finalizeTurnRows(rows: Row[], now: number): Row[] {
  const last = rows.at(-1);
  if (!last || (last.kind !== "thought" && last.kind !== "reply") || last.startedAt == null || last.endedAt != null) {
    return rows;
  }
  return [...rows.slice(0, -1), { ...last, endedAt: now }];
}

function closePriorThought(rows: Row[], now?: number): Row[] {
  if (now == null) return rows;
  const last = rows.at(-1);
  if (last?.kind === "thought" && last.startedAt != null && last.endedAt == null) {
    return [...rows.slice(0, -1), { ...last, endedAt: now }];
  }
  return rows;
}

export function timeline(rows: Row[], update: ObjectValue, replay: boolean, now?: number): Row[] {
  const stamp = replay ? undefined : now;
  const last = rows.at(-1);
  const id = (last?.id ?? 0) + 1;
  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const kind = update.sessionUpdate === "user_message_chunk" ? "user"
        : update.sessionUpdate === "agent_message_chunk" ? "reply" : "thought";
      if (kind === "user" && !replay) return rows;
      const text = textContent(update.content);
      if (!text) return rows;
      const messageId = string(update.messageId);
      if (last?.kind === kind && (last.messageId ?? "") === messageId) {
        return [...rows.slice(0, -1), { ...last, text: last.text + text, ...(stamp != null && kind === "thought" ? { endedAt: stamp } : {}) }];
      }
      const base = closePriorThought(rows, stamp);
      return [...base, { id, kind, text, messageId, ...(stamp != null ? { startedAt: stamp } : {}) }];
    }
    case "tool_call":
    case "tool_call_update": {
      if (!string(update.toolCallId)) return rows;
      const at = currentTool(rows, update.toolCallId);
      const prior = rows[at];
      if (prior?.kind !== "tool") {
        const base = closePriorThought(rows, stamp);
        const tool = readTool(update, undefined, stamp);
        return [...base, { id, kind: "tool", tool, ...(tool.startedAt != null ? { startedAt: tool.startedAt } : {}), ...(tool.endedAt != null ? { endedAt: tool.endedAt } : {}) }];
      }
      const next = rows.slice();
      const tool = readTool(update, prior.tool, stamp);
      next[at] = { ...prior, tool, ...(tool.startedAt != null ? { startedAt: tool.startedAt } : {}), ...(tool.endedAt != null ? { endedAt: tool.endedAt } : {}) };
      return next;
    }
    case "plan": {
      const steps = objects(update.entries).map(e => ({ status: string(e.status), content: string(e.content) }));
      const at = rows.findLastIndex(r => r.kind === "plan" || r.kind === "user");
      const prior = rows[at];
      if (prior?.kind !== "plan") {
        if (!steps.length) return rows;
        const base = closePriorThought(rows, stamp);
        return [...base, { id, kind: "plan", steps, ...(stamp != null ? { startedAt: stamp } : {}) }];
      }
      if (!steps.length) return rows.filter(r => r !== prior);
      const next = rows.slice();
      next[at] = { ...prior, steps };
      return next;
    }
    default: return rows;
  }
}

export function interrupt(rows: Row[], now?: number): Row[] {
  return rows.map(r => r.kind === "tool" && ["pending", "in_progress"].includes(r.tool.status)
    ? {
        ...r,
        ...(now != null && r.endedAt == null ? { endedAt: now } : {}),
        tool: { ...r.tool, status: "cancelled", ...(now != null && r.tool.endedAt == null ? { endedAt: now } : {}) },
      }
    : r);
}

// Fold only consecutive, successful inspections. Edits, failures and active
// calls always keep their own visible rows, regardless of the preference.
export type DisplayRow = Row | { id: number; kind: "group"; label: string };
export function displayRows(rows: Row[], expanded: Record<number, boolean>): DisplayRow[] {
  const result: DisplayRow[] = [];
  let start = 0;
  while (start < rows.length) {
    let end = start;
    const counts = new Map<string, number>();
    for (; end < rows.length; end++) {
      const r = rows[end];
      if (r.kind !== "tool" || r.tool.status !== "completed" || r.tool.edits.length ||
          !["read", "search", "fetch"].includes(r.tool.kind)) break;
      counts.set(r.tool.kind, (counts.get(r.tool.kind) ?? 0) + 1);
    }
    if (start === end) {
      result.push(rows[start++]);
      continue;
    }
    if (end - start >= 3) {
      const id = -rows[start].id;
      const label = [...counts].map(([kind, count]) =>
        count + " " + kind + (count === 1 ? "" : kind === "read" ? "s" : "es")).join(" · ");
      result.push({ id, kind: "group", label });
      if (!expanded[id]) { start = end; continue; }
    }
    result.push(...rows.slice(start, end));
    start = end;
  }
  return result;
}
