import { signal } from "nsh";
import { expect, open, test } from "nsh/test";
import { AI_RENAME_CONFIG_STORAGE_KEY } from "../src/extensions/ai-rename/config";
import { createLiveAgentSessions, decoratedTitle } from "../src/extensions/ai-rename/live";
import { makeConversationKey } from "../src/extensions/ai-rename/types";
import type { Model, PaneInfo, Status } from "../src/nex/types";

const pane: PaneInfo = {
  id: 1, name: null, program: "codex", title: "Private screen | demo", cwd: "/tmp/demo", pid: 21,
  cols: 120, rows: 40, exited: null, activity: "Working", activity_message: "Private brief",
  progress: null, bell: false, owner: null, last_output_ms: 0, at_prompt: false,
  context: { state: "Ready", location: "Local", generation: "a" },
  program_status: { app: "codex", title: "Review cache" }, password_input: false, foreground_pid: 22,
};
const appModel = (p: PaneInfo): Model => ({
  version: 1, panes: [p],
  sessions: [{
    id: 3, name: "Session", auto_name: true, created_at: 1, last_active_at: 1, active_tab: 2, hidden: [],
    tabs: [{ id: 2, name: null, focused: 1, muted: false, zoomed: null, layout: { Pane: 1 }, floats: [] }],
  }],
});

test("agent title metadata is bound to the pane, server and verified PTY attachment", async () => {
  const model = signal(appModel(pane));
  const connection = signal<Pick<Status, "state" | "generation">>({ state: "connected", generation: 3 });
  const host = createLiveAgentSessions(model, connection);
  function key() {
    const b = host.resolvePaneBinding(1);
    return b && makeConversationKey(b.scope, b.agent, b.conversationId);
  }
  const load = (target: NonNullable<ReturnType<typeof key>>) => host.fetchTitleSeed(target, { paneId: 1 });
  const local = key()!;
  expect(local.scope).toEqual({ kind: "local" });
  expect(await load(local)).toEqual({ nativeTitle: "Review cache", nativeTitleSource: "program_status", cwd: "/tmp/demo" });
  model.set(appModel({ ...pane, activity_message: "Different private message", title: "Other text" }));
  expect(key()).toEqual(local);
  const remote: PaneInfo = { ...pane, context: { ...pane.context, location: { Ssh: { host: "alice@cloud", session: "ssh-1" } } } };
  model.set(appModel(remote));
  const ssh = key()!;
  expect(ssh.scope).toEqual({ kind: "remote", host: "alice@cloud" });
  expect(await load(local)).toBeNull();
  model.set(appModel({ ...remote, context: { ...remote.context, state: "Reconnecting" } }));
  expect(key()).toBeNull();
  model.set(appModel({ ...remote, context: { ...remote.context, generation: "b" } }));
  expect(await load(ssh)).toBeNull();
  const reconnected = key()!;
  connection.set({ state: "disconnected", generation: 3 });
  expect(key()).toBeNull();
  connection.set({ state: "connected", generation: 4 });
  expect(await load(reconnected)).toBeNull();
  model.set(appModel(pane));
  expect(await load(local)).toBeNull();
  const before = key()!;
  model.set(appModel({ ...pane, foreground_pid: 23 }));
  expect(await load(before)).toBeNull();
  const changed = key()!;
  model.set(appModel({ ...pane, foreground_pid: 23, program_status: { app: "codex", title: "New work" } }));
  expect(await load(changed)).toBeNull();
});

test("secrets, a protected or unverified pane, raw OSC titles and activity messages cannot seed requests", () => {
  const model = signal(appModel(pane));
  const host = createLiveAgentSessions(model, () => ({ state: "connected", generation: 3 }));
  for (const data of [
    { program_status: null }, { password_input: true }, { password_input: null },
    { name: "Pinned" }, { exited: 0 }, { context: { ...pane.context, location: "Unknown" as const } },
    { program_status: { app: "other", title: "Untrusted" } },
    ...["token=abcd", "Bearer abcdefgh", "Work /home/alice/.ssh/id_ed25519", "secret: xyz", "a@b.com",
      "key sk-1234567890abcdefghi", "debug\u202eshell", "Review https://example.test?token=123"]
      .map((title) => ({ program_status: { app: "codex", title } })),
  ]) {
    model.set(appModel({ ...pane, ...data }));
    expect(host.resolvePaneBinding(1)).toBeNull();
  }
  expect(decoratedTitle(pane)).toBe("Private screen");
  expect(decoratedTitle({ ...pane, program: "zsh" })).toBeNull();
  expect(decoratedTitle({ ...pane, title: "secret=abcd | demo" })).toBeNull();
});

const route = "POST https://provider.invalid/v1/chat/completions";
const harness = "./fixtures/ai-rename/LiveHarness.tsx";
function storage(allow: boolean, auto = false) {
  return {
    [AI_RENAME_CONFIG_STORAGE_KEY]: JSON.stringify({
      enabled: true, allowExternalRequests: allow, alwaysUseAI: auto, debounceWorkingMs: 20, debounceDoneMs: 20,
      providers: [{ id: "demo", kind: "openai", name: "Demo", enabled: true, baseURL: "https://provider.invalid/v1", models: [{ id: "demo" }] }],
      route: { kind: "provider", providerId: "demo", model: "demo" },
    }),
  };
}

test("real PTY reports name the pane, tab and automatic session and release on disable", async () => {
  const app = await open(harness, { width: 800, height: 1700, platform: "linux", storage: storage(false), network: {} });
  try {
    await app.waitFor("text:Pane Review cache", { timeout: 15000 });
    expect(app.shows("text:Tab Review cache")).toBe(true);
    expect(app.shows("text:Session Review cache")).toBe(true);
    expect(app.count("id:ai-rename-enabled")).toBe(0);
    expect(app.enabled("id:ai-rename-action-regenerate")).toBe(false);
    await app.press("id:set-session");
    await app.waitFor("text:Session lunar-basin");
    await app.press("id:set-pane");
    await app.waitFor("text:Pane My pane");
    await app.press("id:set-tab");
    await app.waitFor("text:Tab My tab");
    await app.press("id:regenerate");
    expect(app.shows("text:Tab My tab")).toBe(true);
    await app.press("id:restore");
    await app.waitFor("text:Tab My pane");
    await app.press("id:restore");
    await app.waitFor("text:Tab Review cache");
    await app.press("id:disable");
    await app.waitFor("text:Pane Private terminal");
    expect(app.count("id:page-ai-rename")).toBe(0);
    await app.press("id:enable");
    await app.waitFor("text:Pane Review cache");
    expect(app.shows("text:Session lunar-basin")).toBe(true);
    expect(app.requests()).toEqual([]);
    expect(JSON.stringify(app.storage())).not.toContain("Review cache");
    await app.press("id:finish");
    await app.waitFor("text:Closed");
  } finally { app.dispose(); }
}, 30000);

test("opt-in model updates all live titles with only the reported title and no terminal data", async () => {
  const app = await open(harness, {
    width: 800, height: 1700, platform: "linux", storage: storage(true, true),
    network: { [route]: { body: { choices: [{ message: { content: "Cache audit" } }] } } },
  });
  try {
    await app.waitFor("text:Pane Cache audit", { timeout: 15000 });
    expect(app.shows("text:Tab Cache audit")).toBe(true);
    expect(app.shows("text:Session Cache audit")).toBe(true);
    expect(app.requests()).toHaveLength(1);
    expect(app.requests()[0]?.body).toContain("Review cache");
    expect(app.requests()[0]?.body).not.toContain("Private");
    expect(JSON.stringify(app.storage())).not.toContain("Cache audit");
    await app.press("id:finish");
    await app.waitFor("text:Closed");
  } finally { app.dispose(); }
}, 30000);

test("a manual tab name wins over a late explicit model reply from the live host", async () => {
  const app = await open(harness, {
    width: 800, height: 1700, platform: "linux", storage: storage(true),
    network: { [route]: { delay: 800, body: { choices: [{ message: { content: "Too late" } }] } } },
  });
  try {
    await app.waitFor("text:Tab Review cache", { timeout: 15000 });
    await app.press("id:regenerate");
    await app.waitUntil(() => app.requests().length === 1);
    await app.press("id:set-tab");
    await app.waitFor("text:Tab My tab");
    await app.wait(1000);
    expect(app.shows("text:Tab My tab")).toBe(true);
    await app.press("id:restore");
    await app.waitFor("text:Tab Review cache");
    expect(app.shows("text:Pane Too late")).toBe(false);
    await app.press("id:finish");
    await app.waitFor("text:Closed");
  } finally { app.dispose(); }
}, 30000);
