import { expect, test } from "nsh/test";
import { displayRows, permission, readConfig, timeline, type Row } from "../src/extensions/agent-sessions/model";

test("Replay joins chunks only within one message, with fresh plan snapshots", () => {
  let rows: Row[] = [];
  const message = (messageId: string, text: string) => ({
    sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text },
  });
  expect(timeline(rows, message("1", "echo"), false)).toEqual([]);
  for (const u of [message("1", "first"), message("1", " message"), message("2", "next")]) {
    rows = timeline(rows, u, true);
  }
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ kind: "user", text: "first message" });
  for (const status of ["pending", "completed"]) {
    rows = timeline(rows, { sessionUpdate: "plan", entries: [{ content: "Run tests", status }] }, true);
  }
  expect(rows).toHaveLength(3);
  expect(rows[2]).toMatchObject({ kind: "plan", steps: [{ content: "Run tests", status: "completed" }] });
});

test("Approval uses the matching call and refuses ambiguous or unknown grants", () => {
  const call = { sessionUpdate: "tool_call", toolCallId: "exec-1", title: "Run tests", kind: "execute",
    status: "pending", rawInput: { command: "cargo test" } };
  const rows = timeline([], call, false);
  const one = { optionId: "1", name: "Allow", kind: "allow_once" };
  const ask = (options: object[]) => permission(0, { toolCall: { toolCallId: call.toolCallId }, options }, rows);
  expect(ask([one, one])).toBe(null);
  expect(ask([{ ...one, kind: "unknown" }])).toBe(null);
  const request = ask([one, { optionId: "0", name: "No", kind: "reject_once" }])!;
  expect(request.id).toBe(0);
  expect(request.options[0].kind).toBe("reject_once");
  expect(request.tool.input).toContain("cargo test");
  expect(request.tool.title).toBe("Run tests");
});

test("Reused tool ids cannot change the previous turn or inherit its approval payload", () => {
  const call = { sessionUpdate: "tool_call", toolCallId: "run", kind: "execute" };
  let rows = timeline([], { ...call, title: "First", rawInput: "old command", status: "completed" }, true);
  rows = timeline(rows, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Next" } }, true);
  rows = timeline(rows, { ...call, title: "Second" }, false);
  rows = timeline(rows, { sessionUpdate: "tool_call_update", toolCallId: "run", status: "pending" }, false);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toMatchObject({ tool: { title: "First", input: "old command", status: "completed" } });
  const ask = permission(1, { toolCall: { toolCallId: "run" }, options: [{ optionId: "reject", kind: "reject_once", name: "No" }] }, rows);
  expect(ask?.tool).toMatchObject({ title: "Second", input: "", status: "pending" });
});

test("Grouped reads never conceal an edit or an unsuccessful operation", () => {
  let rows: Row[] = [];
  for (let i = 0; i < 6; i++) {
    rows = timeline(rows, { sessionUpdate: "tool_call", toolCallId: "read-" + i, title: "Read", kind: "read", status: "completed" }, false);
  }
  rows = timeline(rows, { sessionUpdate: "tool_call_update", toolCallId: "read-3",
    content: [{ type: "diff", path: "README", oldText: "before", newText: "after" }] }, false);
  rows = timeline(rows, { sessionUpdate: "tool_call_update", toolCallId: "read-4", status: "failed" }, false);
  rows = timeline(rows, { sessionUpdate: "tool_call_update", toolCallId: "read-5", status: "in_progress" }, false);
  const short = displayRows(rows, {});
  expect(short).toHaveLength(4);
  expect(short[0]).toMatchObject({ kind: "group", label: "3 reads" });
  expect(short[1]).toMatchObject({ kind: "tool", tool: { edits: [{ path: "README", before: "before", after: "after" }] } });
  expect(short[2]).toMatchObject({ kind: "tool", tool: { status: "failed" } });
  expect(displayRows(rows, { [short[0].id]: true })).toHaveLength(7);
});

test("Both ACP config dialects preserve the adapter's choice IDs", () => {
  const modes = { currentModeId: "review", availableModes: [{ id: "review", name: "Review" }] };
  const models = { currentModelId: "m:1", availableModels: [{ modelId: "m:1", name: "My model" }] };
  expect(readConfig({ modes, models }).map(o => o.value)).toEqual(["review", "m:1"]);
  const configOptions = [{ id: "model", type: "select", currentValue: "m:1",
    options: [{ group: "local", name: "Local", options: [{ value: "m:1", name: "My model" }] }] }];
  expect(readConfig({ configOptions, modes, models })).toEqual([
    { id: "model", label: "model", value: "m:1", options: [{ value: "m:1", label: "My model" }] },
  ]);
});
