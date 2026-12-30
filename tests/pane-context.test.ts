import { expect, test } from "nsh/test";
import { parseChoices } from "../src/nex/directories";
import { executeTarget, resolveTarget, type PaneTarget } from "../src/nex/target";
import { localDirectory, sshTarget, type PaneInfo } from "../src/nex/types";
import { paneTitleParts, tabPaneTitleParts } from "../src/workspace/titles";
import { identifyProgram } from "../src/ui/program-icon";

const connected = { state: "connected", generation: 1 } as const;
const local: PaneInfo = {
  id: 1, cwd: "/tmp/work", name: null, title: "zsh", program: "zsh", pid: 12,
  cols: 80, rows: 24, exited: null, activity: "Idle", activity_message: null,
  progress: null, bell: false, owner: null, last_output_ms: 0, at_prompt: true,
  context: { location: "Local", state: "Ready", generation: "local" },
};
const remote: PaneInfo = {
  ...local, id: 2, title: "ssh untrusted-host", program: "omgd",
  context: { location: { Ssh: { host: "alice@build", session: "pty-a" } }, state: "Ready", generation: "ssh-a" },
};

test("equal local and remote directories keep separate identities and never share a local spawn cwd", () => {
  const first = resolveTarget(null, local, connected)!;
  const next = resolveTarget(first, remote, connected)!;
  expect(next === first).toBe(false);
  expect(localDirectory(local)).toBe(local.cwd);
  expect(localDirectory(remote)).toBe(null);
  expect(sshTarget(local)).toBe(null);
  expect(sshTarget(remote)?.host).toBe("alice@build");
  expect(paneTitleParts(remote)).toEqual({ main: "ssh untrusted-host · alice@build", detail: "/tmp/work" });
  expect(tabPaneTitleParts(remote)).toEqual({ main: "ssh untrusted-host", detail: "/tmp/work" });
  expect(identifyProgram(remote)).toBe("ssh");
  const remoteShell = { ...remote, title: "omgd", cwd: "/home/alice" };
  expect(tabPaneTitleParts(remoteShell)).toEqual({ main: "~", detail: "" });
  expect(identifyProgram(remoteShell)).toBe("shell");
  expect(resolveTarget(next, { ...remote, title: "changed" }, connected) === next).toBe(true);
  expect(resolveTarget(next, remote, { ...connected, generation: 2 }) === next).toBe(false);
});

test("unconfirmed panes do not produce executable targets", () => {
  for (const state of ["Connecting", "Reconnecting", "Unknown", "Disconnected", "Attention", "SessionGone"] as const) {
    const p = { ...remote, context: { ...remote.context, state } };
    expect(resolveTarget(null, p, connected)).toBe(null);
    expect(tabPaneTitleParts(p).detail === p.cwd).toBe(false);
  }
  expect(resolveTarget(null, { ...remote, exited: 0 }, connected)).toBe(null);
  expect(resolveTarget(null, { ...remote, cwd: "" }, connected)).toBe(null);
  expect(resolveTarget(null, { ...remote, context: { ...remote.context, location: "Unknown" } }, connected)).toBe(null);
  expect(resolveTarget(null, remote, { ...connected, state: "disconnected" })).toBe(null);
});

test("a command cannot follow focus away and back, or use the previous attachment", async () => {
  const original = resolveTarget(null, remote, connected)!;
  let current: PaneTarget | null = original;
  let calls = 0;
  const request = async (op: object) => {
    ++calls;
    expect(op).toEqual({ ExecPane: { pane: 2, generation: "ssh-a", argv: ["pwd"], timeout_ms: 3000 } });
    return { Executed: { code: 0, stdout: [65], stderr: [] } };
  };
  const run = () => executeTarget(original, ["pwd"], 3000, () => current, request);
  expect((await run())?.stdout).toEqual([65]);
  const pending = run();
  current = resolveTarget(current, local, connected);
  current = resolveTarget(current, remote, connected);
  expect(await pending).toBe(null);
  expect(await run()).toBe(null);
  expect(calls).toBe(2);

  current = original;
  const old = run();
  current = resolveTarget(current, { ...remote, context: { ...remote.context, generation: "ssh-b" } }, connected);
  expect(await old).toBe(null);
  const failure = executeTarget(current!, ["pwd"], 3000, () => current, async () => { throw new Error("transport closed"); });
  current = null;
  expect(await failure).toBe(null);
});

test("directory completion treats shell text as data and drops names containing terminal keys", () => {
  const records = "/srv/test\0d文件 夹\0fa'b $HOME\0dfoo\nexit\0f../outside\0d..\0";
  expect(parseChoices(Array.from(new TextEncoder().encode(records)))).toEqual({
    path: "/srv/test",
    entries: [{ name: "文件 夹", is_dir: true }, { name: "a'b $HOME", is_dir: false }],
  });
  expect(parseChoices([47, 120])).toBe(null);
});
