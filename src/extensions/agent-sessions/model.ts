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
export interface Choice { value: string; label: string; description?: string }
export interface Config extends Choice {
  id: string;
  options: Choice[];
  category?: string;
  legacy?: "mode" | "model";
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
}
export interface Permission {
  id: Id;
  tool: Tool;
  options: { id: string; name: string; kind: string }[];
}
export interface Step { status: string; content: string }
export type Row = { id: number } & (
  | { kind: "user" | "reply" | "thought" | "notice"; text: string; messageId?: string }
  | { kind: "tool"; tool: Tool }
  | { kind: "plan"; steps: Step[] }
);

export const isMode = (c: Config) => c.category === "mode" || c.id === "mode";
export const selected = (c: Config) => c.options.find(o => o.value === c.value);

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

export function readTool(update: ObjectValue, previous?: Tool): Tool {
  const parts = objects(update.content);
  const edits = parts.filter(p => p.type === "diff" && typeof p.newText === "string").map(p => ({
    path: string(p.path), before: string(p.oldText), after: string(p.newText),
  }));
  const output = parts.filter(p => p.type === "content").map(p => textContent(p.content)).filter(Boolean).join("\n");
  return {
    id: string(update.toolCallId),
    title: string(update.title) || previous?.title || string(update.name) || "Tool",
    kind: string(update.kind) || previous?.kind || "other",
    status: string(update.status) || previous?.status || "pending",
    paths: Array.isArray(update.locations)
      ? objects(update.locations).map(o => string(o.path) + (typeof o.line === "number" ? ":" + o.line : ""))
      : previous?.paths ?? [],
    input: update.rawInput == null ? previous?.input ?? "" : printable(update.rawInput),
    output: output || printable(update.rawOutput) || (update.content == null ? previous?.output ?? "" : ""),
    edits: update.content == null ? previous?.edits ?? [] : edits,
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

export function pushText(rows: Row[], kind: "user" | "notice", text: string): Row[] {
  return [...rows, { id: (rows.at(-1)?.id ?? 0) + 1, kind, text }];
}

export function timeline(rows: Row[], update: ObjectValue, replay: boolean): Row[] {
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
      if (last?.kind === kind && (last.messageId ?? "") === messageId) return [...rows.slice(0, -1), { ...last, text: last.text + text }];
      return [...rows, { id, kind, text, messageId }];
    }
    case "tool_call":
    case "tool_call_update": {
      if (!string(update.toolCallId)) return rows;
      const at = currentTool(rows, update.toolCallId);
      const prior = rows[at];
      if (prior?.kind !== "tool") return [...rows, { id, kind: "tool", tool: readTool(update) }];
      const next = rows.slice();
      next[at] = { ...prior, tool: readTool(update, prior.tool) };
      return next;
    }
    case "plan": {
      const steps = objects(update.entries).map(e => ({ status: string(e.status), content: string(e.content) }));
      const at = rows.findLastIndex(r => r.kind === "plan" || r.kind === "user");
      const prior = rows[at];
      if (prior?.kind !== "plan") return steps.length ? [...rows, { id, kind: "plan", steps }] : rows;
      if (!steps.length) return rows.filter(r => r !== prior);
      const next = rows.slice();
      next[at] = { ...prior, steps };
      return next;
    }
    default: return rows;
  }
}

export function interrupt(rows: Row[]): Row[] {
  return rows.map(r => r.kind === "tool" && ["pending", "in_progress"].includes(r.tool.status)
    ? { ...r, tool: { ...r.tool, status: "cancelled" } } : r);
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
