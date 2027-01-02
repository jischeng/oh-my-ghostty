import { expect, test } from "nsh/test";
import {
  BUILTIN_AGENTS,
  agentAvailable,
  agentResolvedPath,
  formatCustomCommand,
  listAgents,
  mcpServersForAgent,
  normalizeAgentId,
  probeAgents,
  resolveAgent,
  validateCustomAgentId,
  validateMcpServer,
} from "../src/extensions/agent-sessions/catalog";
import { contextPercent, formatCompactTokens } from "../src/extensions/agent-sessions/Composer";
import {
  displayRows,
  effortConfig,
  effortLevels,
  effortTier,
  extraConfig,
  finalizeTurnRows,
  formatElapsed,
  modeConfig,
  modelConfig,
  permission,
  readConfig,
  rowDurationMs,
  timeline,
  type Row,
} from "../src/extensions/agent-sessions/model";
import { effortFits } from "../src/extensions/agent-sessions/ModelPicker";
import { joinArgs, splitArgs } from "../src/extensions/agent-sessions/Preferences";
import { Session } from "../src/extensions/agent-sessions/session";
import { buildTranscriptBlocks } from "../src/extensions/agent-sessions/Transcript";
import { entries as agentStatusEntries } from "../src/extensions/agent-status/model";
import { createActivityIcon } from "../src/state/appIconPolicy";
import { sanitizeCustomAgents, sanitizeMcpServers, type CustomAgentDef, type McpServerDef } from "../src/state/settings";
import type { Activity, Model, PaneInfo } from "../src/nex/types";
import type { PaneTarget } from "../src/nex/target";
import type { Pipes } from "../src/extensions/agent-sessions/protocol";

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

test("Both ACP config dialects preserve the adapter's choice IDs and classify mode/model/effort/extra", () => {
  const modes = { currentModeId: "review", availableModes: [{ id: "review", name: "Review" }] };
  const models = { currentModelId: "m:1", availableModels: [{ modelId: "m:1", name: "My model" }] };
  expect(readConfig({ modes, models }).map(o => o.value)).toEqual(["review", "m:1"]);
  const configOptions = [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "m:1",
      options: [{ group: "local", name: "Local", options: [{ value: "m:1", name: "My model" }] }] },
    { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "high",
      options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    { id: "sandbox", name: "Sandbox", type: "select", currentValue: "strict", options: [{ value: "strict", name: "Strict" }] },
  ];
  const parsed = readConfig({ configOptions, modes, models });
  expect(modeConfig(parsed)?.value).toBe("ask");
  expect(modelConfig(parsed)?.value).toBe("m:1");
  expect(effortConfig(parsed)?.value).toBe("high");
  expect(extraConfig(parsed).map(c => c.id)).toEqual(["sandbox"]);
});

test("Built-in catalog, custom agents, PATH probe and MCP filtering follow Tern rules", async () => {
  expect(BUILTIN_AGENTS.map(a => a.id)).toEqual(["claude", "codex", "antigravity", "opencode", "copilot", "vibe"]);
  expect(normalizeAgentId("agy")).toBe("antigravity");
  expect(normalizeAgentId("claude-code")).toBe("claude");

  expect(validateCustomAgentId("my-agent_1.0")).toBe(null);
  expect(validateCustomAgentId("")).not.toBe(null);
  expect(validateCustomAgentId("claude")).not.toBe(null);
  expect(validateCustomAgentId("agy")).not.toBe(null);
  expect(validateCustomAgentId("Bad ID")).not.toBe(null);

  const custom: CustomAgentDef[] = [
    { id: "local-bot", name: "Local Bot", command: "/opt/bin/bot", args: ["--acp", "--label", "dev team"], env: { FOO: "bar" } },
  ];
  expect(formatCustomCommand(custom[0])).toBe('/opt/bin/bot --acp --label "dev team"');
  expect(splitArgs(joinArgs(["--acp", "two words", "--flag"]))).toEqual(["--acp", "two words", "--flag"]);

  const listed = listAgents(custom, "/legacy/acp --stdio");
  expect(listed.some(a => a.id === "local-bot" && a.env?.FOO === "bar")).toBe(true);
  expect(listed.some(a => a.id === "custom" && a.command === "/legacy/acp --stdio")).toBe(true);
  expect(resolveAgent("local-bot", custom).label).toBe("Local Bot");
  expect(resolveAgent("custom", [], "/legacy/acp").command).toBe("/legacy/acp");

  const cache = await probeAgents(BUILTIN_AGENTS.slice(0, 2), async cmds => ({
    [cmds[0]]: "/opt/homebrew/bin/claude-agent-acp",
    [cmds[1]]: null,
  }));
  expect(agentResolvedPath(BUILTIN_AGENTS[0], cache)).toBe("/opt/homebrew/bin/claude-agent-acp");
  expect(agentAvailable(BUILTIN_AGENTS[0], cache)).toBe(true);
  expect(agentResolvedPath(BUILTIN_AGENTS[1], cache)).toBe(null);
  expect(agentAvailable(BUILTIN_AGENTS[1], cache)).toBe(false);
  const long = listAgents([], "python3 -I -c " + "private".repeat(300)).find(a => a.id === "custom")!;
  const resolved = await probeAgents([long], async cmds => {
    expect(cmds).toEqual(["python3"]);
    return { python3: "/usr/bin/python3" };
  });
  expect(agentResolvedPath(long, resolved)).toBe("/usr/bin/python3");

  const servers: McpServerDef[] = [
    { name: "fs", enabled: true, agents: [], transport: "stdio", command: "npx", args: ["-y", "mcp-fs"], env: { ROOT: "/tmp" } },
    { name: "docs", enabled: true, agents: ["claude"], transport: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer x" } },
    { name: "off", enabled: false, agents: [], transport: "sse", url: "https://off.example/sse", headers: {} },
    { name: "bad", enabled: true, agents: [], transport: "http", url: "ftp://invalid", headers: {} },
  ];
  expect(validateMcpServer(servers[0])).toBe(null);
  expect(validateMcpServer(servers[3])).not.toBe(null);
  expect(mcpServersForAgent(servers, "claude").map(s => s.name)).toEqual(["fs", "docs"]);
  expect(mcpServersForAgent(servers, "codex").map(s => s.name)).toEqual(["fs"]);

  expect(sanitizeCustomAgents([
    { id: "Bot-1", name: "Bot", command: "bot", args: ["--acp", 123], env: { A: "1", B: 2 } },
    { id: "bot-1", name: "Dup", command: "dup", args: [], env: {} },
  ])).toEqual([{ id: "bot-1", name: "Bot", command: "bot", args: ["--acp"], env: { A: "1" } }]);
  expect(sanitizeMcpServers([
    { name: "s1", url: "https://a.test/mcp" },
    { name: "s1", command: "dup" },
  ])).toEqual([{ name: "s1", enabled: true, agents: [], transport: "http", url: "https://a.test/mcp", headers: {} }]);
});

test("Context usage and discrete effort stay meaningful at their boundaries", () => {
  const percent = (used: number) => contextPercent({ used, size: 1000 });
  expect([0, 1, 10, 40, 998, 1000, 1200].map(percent)).toEqual(["0%", "<1%", "1%", "4%", "99%", "100%", "100%"]);
  const choices = ["Low", "Medium", "High", "Extra"].map(label => ({ value: label.toLowerCase(), label }));
  expect(effortFits(choices, 412)).toBe(true);
  expect(effortFits(choices, 205)).toBe(true);
  expect(effortFits(choices, 131)).toBe(false);
  expect(effortFits(choices.slice(0, 1), 600)).toBe(false);
  expect(effortFits([...choices, ...choices], 205)).toBe(false);
  expect(effortFits([...choices, { value: "custom", label: "Large adaptive reasoning budget" }], 412)).toBe(false);
  expect(effortFits([...choices, ...choices, ...choices], 412)).toBe(false);
});

test("Timing, Transcript work folds, token formatting and effort tiers work cleanly", () => {
  expect(formatElapsed(400)).toBe("<1s");
  expect(formatElapsed(12_000)).toBe("12s");
  expect(formatElapsed(125_000)).toBe("2m 5s");
  expect(formatCompactTokens(1_000_000)).toBe("1M");
  expect(formatCompactTokens(200_000)).toBe("200K");
  const named = ["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(value => ({ value, label: value }));
  expect(effortLevels(named).map(o => o.fraction)).toEqual([0, 1/6, 2/6, .5, 4/6, 5/6, 1]);
  expect(named.map(o => effortTier(o.value, named))).toEqual([0, 1, 1, 2, 3, 3, 4]);
  const custom = ["弱", "中", "强"].map(value => ({ value, label: value }));
  expect(effortLevels(custom).map(o => o.fraction)).toEqual([0, .5, 1]);
  expect(effortLevels(custom).map(o => o.label)).toEqual(["弱", "中", "强"]);
  expect(effortTier("unknown", custom)).toBe(0);
  const modelSpecific = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
    .map(value => ({ value, label: value.toUpperCase() }));
  expect(effortLevels(modelSpecific).at(-1)).toEqual({ value: "persistent", fraction: 1, label: "PERSISTENT" });
  expect(effortLevels([{ value: "high", label: "High" }])[0]!.label).toBe("high");
  expect(effortTier("ultra", modelSpecific)).toBe(3);

  let rows: Row[] = [{ id: 1, kind: "user", text: "Fix bug", startedAt: 1000 }];
  rows = timeline(rows, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } }, false, 1200);
  rows = timeline(rows, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read a.ts", kind: "read", status: "in_progress" }, false, 1500);
  rows = timeline(rows, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }, false, 2500);
  rows = timeline(rows, { sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit a.ts", kind: "edit", status: "completed",
    content: [{ type: "diff", path: "a.ts", oldText: "a\n", newText: "a\nb\nc\n" }] }, false, 3500);
  rows = timeline(rows, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } }, false, 4000);
  rows = finalizeTurnRows(rows, 5000);

  expect(rowDurationMs(rows[1])).toBe(300);
  expect(rowDurationMs(rows[2])).toBe(1000);

  // foldWork + foldFinished collapses finished work into one header with diff stats
  const collapsed = buildTranscriptBlocks(rows, "ready", true, true, {});
  expect(collapsed.map(b => b.kind)).toEqual(["user", "work", "reply"]);
  const work = collapsed[1];
  expect(work).toMatchObject({ kind: "work", toolCount: 2, thoughtCount: 1, expanded: false, diffAdded: 2, diffRemoved: 0 });

  // Replacements and mixed edits use the same line counts as the displayed diff.
  const replaced = timeline(rows, {sessionUpdate: "tool_call_update", toolCallId: "t2", status: "completed",
    content: [{type: "diff", path: "a.ts", oldText: "old\nkeep\n", newText: "new\nkeep\n"}]}, false, 5100);
  expect(buildTranscriptBlocks(replaced, "ready", true, true, {})[1])
    .toMatchObject({diffAdded: 1, diffRemoved: 1});

  // Expanding work flattens children into virtualized blocks
  const expanded = buildTranscriptBlocks(rows, "ready", true, true, { [work.id]: true });
  expect(expanded.map(b => b.kind)).toEqual(["user", "work", "thought", "tool", "tool", "reply"]);

  // foldFinished=false opens finished work by default; foldWork=false shows raw rows
  expect(buildTranscriptBlocks(rows, "ready", true, false, {}).map(b => b.kind)).toEqual(["user", "work", "thought", "tool", "tool", "reply"]);
  expect(buildTranscriptBlocks(rows, "ready", false, true, {}).map(b => b.kind)).toEqual(["user", "thought", "tool", "tool", "reply"]);
});

test("Session activity state machine enforces Blocked > Error > Working > Done > Idle and markSeen", async () => {
  const queue: string[] = [];
  let waiter: ((lines: string[]) => void) | null = null;
  let closed = false;
  let sent: Record<string, unknown>[] = [];
  let openedEnv: Record<string, string> | null | undefined;
  let newMcp: unknown = null;

  const emit = (payload: object) => {
    const line = JSON.stringify({ jsonrpc: "2.0", ...payload });
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve([line]);
    } else {
      queue.push(line);
    }
  };

  const pipes: Pipes = {
    async open(_target, _cmd, env) {
      openedEnv = env;
      return "pipe-1";
    },
    read() {
      if (queue.length) return Promise.resolve(queue.splice(0, queue.length));
      if (closed) return Promise.reject(new Error("closed"));
      return new Promise<string[]>(resolve => { waiter = resolve; });
    },
    write(_id, line) {
      const msg = JSON.parse(line);
      sent.push(msg);
      if (msg.method === "initialize") {
        emit({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock", title: "Mock", version: "1.2.3" }, agentCapabilities: {} } });
      } else if (msg.method === "session/new") {
        newMcp = msg.params.mcpServers;
        emit({ id: msg.id, result: { sessionId: "s-1", configOptions: [] } });
      }
      return true;
    },
    close() {
      closed = true;
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve([]);
      }
    },
  };

  const target: PaneTarget = { pane: 7, location: "Local", cwd: "/tmp/work", generation: "g7", serverGeneration: 1 };
  const mcp: McpServerDef[] = [{ name: "docs", enabled: true, agents: ["codex"], transport: "stdio", command: "mcp-docs", args: [], env: {} }];

  const session = new Session(target, "codex", pipes, () => "codex-acp", {
    permissionMode: "ask",
    env: () => ({ TEST_FLAG: "1" }),
    mcpServers: () => mcp,
  });

  // Connect (starting -> ready): NEVER reports Working!
  await session.start(false);
  expect(session.activity()).toBe("Idle");
  expect(openedEnv).toEqual({ TEST_FLAG: "1" });
  expect(newMcp).toEqual([{ name: "docs", command: "mcp-docs", args: [], env: [] }]);
  expect(session.state().agentInfo).toEqual({ name: "mock", title: "Mock", version: "1.2.3" });

  // Start prompt -> Working -> Blocked -> Working -> Done -> markSeen -> Idle
  session.draft.set("Run audit");
  const turn1 = session.start(true);
  await Promise.resolve();
  expect(session.activity()).toBe("Working");
  const promptReq = sent.find(m => m.method === "session/prompt")!;

  emit({ method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run tests", kind: "execute", status: "in_progress" } } });
  emit({ id: "perm-1", method: "session/request_permission", params: { sessionId: "s-1", toolCall: { toolCallId: "t1" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] } });
  await new Promise(r => setTimeout(r, 10));
  expect(session.activity()).toBe("Blocked");
  expect(session.activityMessage()).toBe("Run tests");

  const pending = session.state().permissions[0];
  await session.setPermissionMode("yolo");
  expect(session.state().permissionMode).toBe("ask");
  expect(session.state().permissions[0]).toBe(pending);
  expect(sent.some(m => m.id === "perm-1")).toBe(false);
  session.answer(pending, "yes");
  expect(session.activity()).toBe("Working");

  emit({ method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "usage_update", used: 250000, size: 1000000 } } });
  emit({ id: promptReq.id, result: { stopReason: "end_turn" } });
  await turn1;
  expect(session.activity()).toBe("Done");
  expect(session.state().contextUsage).toEqual({ used: 250000, size: 1000000 });

  session.markSeen();
  expect(session.activity()).toBe("Idle");

  // Error turn -> Error -> markSeen clears Error to Idle without erasing chat error banner
  sent = [];
  session.draft.set("Break it");
  const turn2 = session.start(true);
  await Promise.resolve();
  const promptReq2 = sent.find(m => m.method === "session/prompt")!;
  emit({ id: promptReq2.id, error: { code: -32001, message: "Upstream failure" } });
  await turn2;
  expect(session.activity()).toBe("Error");
  expect(session.activityMessage()).toContain("Upstream failure");
  session.markSeen();
  expect(session.activity()).toBe("Idle");
  expect(session.state().error).toContain("Upstream failure");

  // A declined/incomplete turn cannot be reported to Inbox as a success.
  for (const reason of ["refusal", "max_tokens", "max_turn_requests"]) {
    sent = [];
    session.draft.set("One more turn");
    const partial = session.start(true);
    await Promise.resolve();
    const request = sent.find(m => m.method === "session/prompt")!;
    emit({ id: request.id, result: { stopReason: reason } });
    await partial;
    expect(session.activity()).toBe("Error");
    expect(session.state().phase).toBe("ready");
    expect(session.state().unseenDone).toBe(false);
    session.markSeen();
  }

  // Cancelled turn -> Idle (NOT Done)
  sent = [];
  session.draft.set("Cancel me");
  const turn3 = session.start(true);
  await Promise.resolve();
  const promptReq3 = sent.find(m => m.method === "session/prompt")!;
  session.cancel();
  expect(session.activity()).toBe("Working");
  emit({ id: promptReq3.id, result: { stopReason: "cancelled" } });
  await turn3;
  expect(session.activity()).toBe("Idle");
  session.dispose();
});

test("AppIcon policy and Agent Status model merge ACP pane views cleanly", () => {
  const pane = (id: number, activity: Activity = "Idle"): PaneInfo => ({
    id, name: null, title: "untrusted shell title", cwd: "/repo", program: "zsh",
    pid: 10 + id, cols: 80, rows: 24, exited: null, activity, activity_message: null,
    progress: null, bell: false, owner: null, last_output_ms: 1, at_prompt: true,
    context: { state: "Ready", generation: "g" + id, location: "Local" }, program_status: null,
  });
  const m: Model = {
    version: 1,
    panes: [pane(1), pane(2)],
    sessions: [{
      id: 1, name: "dev", created_at: 1, last_active_at: 1, active_tab: 1, hidden: [],
      tabs: [
        { id: 1, name: null, layout: { Pane: 1 }, focused: 1, floats: [], zoomed: null, muted: false },
        { id: 2, name: null, layout: { Pane: 2 }, focused: 2, floats: [], zoomed: null, muted: true },
      ],
    }],
  };

  // AppIcon: hidden ACP Done on focused pane 1 STILL triggers omg-success; muted tab 2 is ignored
  const resolveIcon = createActivityIcon();
  expect(resolveIcon(m, 1, () => true, id =>
    id === 1 ? { activity: "Done", message: "Worked for 5s", visible: false }
    : id === 2 ? { activity: "Blocked", message: "Muted ask", visible: false } : null
  )).toBe("omg-success");
  // Once visible on focused pane 1, it is acknowledged
  expect(resolveIcon(m, 1, () => true, id =>
    id === 1 ? { activity: "Done", message: "Worked for 5s", visible: true } : null
  )).toBe(null);

  // Agent Status model merges ACP view activity, title, and message without leaking shell title
  const rows = agentStatusEntries(m, { state: "connected", generation: 1 }, "project", id =>
    id === 1 ? { activity: "Blocked", title: "Review retry policy", message: "Update retry limit" }
    : id === 2 ? { activity: "Working", title: "Audit inbox", message: "Thinking…" } : null
  );
  expect(rows.map(r => [r.pane, r.activity, r.title, r.message])).toEqual([
    [1, "Blocked", "Review retry policy", "Update retry limit"],
    [2, "Working", "Audit inbox", "Thinking…"],
  ]);
  expect(JSON.stringify(rows)).not.toContain("untrusted");
  const mixed = {...m, panes: [{ ...pane(1, "Working"), progress: 75, activity_message: "Compilation" }]};
  const blocked = agentStatusEntries(mixed, {state: "connected", generation: 1}, "host",
    () => ({activity: "Blocked", title: "Review edit"}));
  expect(blocked[0]).toMatchObject({source: "view", activity: "Blocked", title: "Review edit", progress: null, message: ""});
  expect(blocked[1]).toMatchObject({source: "terminal", activity: "Working", progress: 75, message: "Compilation"});
  expect(blocked[0].key).not.toBe(blocked[1].key);
});
