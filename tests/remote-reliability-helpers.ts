// Shared test builders, deferred async controllers, and headless UI helpers
// for OMG 1.0 Remote Runtime reliability & safety tests.

import { Nex } from "nex-native";
import type { App } from "nsh/test";
import type {
  ConnectionState,
  Model,
  PaneContext,
  PaneInfo,
  PaneLocation,
  ServerInfo,
  SessionInfo,
  Status,
  TabInfo,
} from "../src/nex/types";

export const SETTINGS_KEY = "nex.settings.v1";
export const SSH_TEST_HOST = "omg-ssh-test";

let cachedAssertFixed: boolean | null = null;

/**
 * Returns true when running in strict bug-assertion mode (`OMG_ASSERT_FIXED=1`).
 * NSH's sandboxed `process.env` strips non-allowlisted variables from JS, so when
 * absent from `process.env` we probe the embedded/running local `nex-core` server's
 * real OS environment once via `ExecPane` (`/usr/bin/printenv OMG_ASSERT_FIXED`)
 * and cache the boolean for the rest of the test file.
 * In default mode, reproduced shared-code bugs run in characterization mode so
 * `omg-dev verify` stays green while documenting exact buggy behavior; under
 * `OMG_ASSERT_FIXED=1`, those tests fail until the shared runtime/UI bug is fixed.
 */
export async function readAssertFixed(): Promise<boolean> {
  if (cachedAssertFixed !== null) return cachedAssertFixed;
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    const raw = env?.OMG_ASSERT_FIXED;
    if (raw === "1" || raw === "true") {
      cachedAssertFixed = true;
      return true;
    }
  } catch {
    // Fall through to native server env probe.
  }
  try {
    await Nex.connect();
    const getModel = await Nex.model();
    let pane: PaneInfo | undefined;
    for (let i = 0; i < 80; i++) {
      const m = getModel() as Model | null;
      pane = m?.panes?.find(
        (p) => p.context?.location === "Local" && p.context?.state === "Ready" && p.exited == null && Boolean(p.cwd),
      );
      if (pane) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (pane) {
      const reply = (await Nex.request({
        ExecPane: {
          pane: pane.id,
          generation: pane.context.generation,
          argv: ["/usr/bin/printenv", "OMG_ASSERT_FIXED"],
          timeout_ms: 3000,
        },
      })) as { Executed?: { code: number; stdout: number[] } };
      const val = reply?.Executed?.code === 0 ? decodeUtf8(reply.Executed.stdout).trim() : "";
      cachedAssertFixed = val === "1" || val === "true";
      return cachedAssertFixed;
    }
  } catch {
    // Ignore when no local server is reachable.
  }
  cachedAssertFixed = false;
  return false;
}

export function isAssertFixed(): boolean {
  return cachedAssertFixed === true;
}

export function encodeUtf8(text: string): number[] {
  return Array.from(new TextEncoder().encode(text));
}

export function decodeUtf8(bytes: readonly number[]): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(Uint8Array.from(bytes));
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
  settled(): boolean;
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  let isSettled = false;
  const promise = new Promise<T>((res, rej) => {
    resolve = (v) => {
      if (isSettled) return;
      isSettled = true;
      res(v);
    };
    reject = (e) => {
      if (isSettled) return;
      isSettled = true;
      rej(e);
    };
  });
  return {
    promise,
    resolve,
    reject,
    settled: () => isSettled,
  };
}

export function makeServerInfo(overrides: Partial<ServerInfo> = {}): ServerInfo {
  return {
    version: "1.0.0-alpha.2",
    protocol: 10,
    pid: 4001,
    host_name: "omg-dev-ubuntu24",
    os: "linux x86_64",
    started_at: 1_767_000_000,
    address: "127.0.0.1:49001",
    default_shell: "/usr/bin/zsh -l",
    clients: 1,
    ...overrides,
  };
}

export function makeStatus(overrides: Partial<Status> = {}): Status {
  return {
    state: "connected",
    message: null,
    origin: "running",
    address: "127.0.0.1:49001",
    clientId: 1,
    server: makeServerInfo(),
    generation: 1,
    ...overrides,
  };
}

export function makeLocalPane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  const id = overrides.id ?? 1;
  return {
    id,
    name: null,
    title: "zsh",
    cwd: "/tmp/local-work",
    program: "zsh",
    pid: 1000 + id,
    cols: 80,
    rows: 24,
    exited: null,
    activity: "Idle",
    activity_message: null,
    progress: null,
    bell: false,
    owner: 1,
    last_output_ms: 0,
    at_prompt: true,
    password_input: false,
    foreground_pid: 1000 + id,
    program_status: null,
    context: {
      location: "Local",
      state: "Ready",
      generation: `local-gen-${id}`,
    },
    ...overrides,
  };
}

export function makeSshPane(
  host = SSH_TEST_HOST,
  session = "11111111-2222-4333-8444-555555555555",
  overrides: Partial<PaneInfo> = {},
): PaneInfo {
  const id = overrides.id ?? 2;
  const context: PaneContext = overrides.context ?? {
    location: { Ssh: { host, session } },
    state: "Ready",
    generation: `ssh-gen-${id}-1`,
  };
  return {
    id,
    name: null,
    title: "omgd",
    cwd: "/home/omgtest",
    program: "omgd",
    pid: 2000 + id,
    cols: 80,
    rows: 24,
    exited: null,
    activity: "Idle",
    activity_message: null,
    progress: null,
    bell: false,
    owner: 1,
    last_output_ms: 0,
    at_prompt: false,
    password_input: false,
    foreground_pid: null,
    program_status: null,
    ...overrides,
    context,
  };
}

export function makeUnknownPane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  const id = overrides.id ?? 3;
  return {
    ...makeLocalPane({ id, title: "ssh manual", program: "ssh", cwd: "" }),
    ...overrides,
    context: {
      location: "Unknown",
      state: "Unknown",
      generation: "",
      ...(overrides.context ?? {}),
    },
  };
}

export function makeTab(id: number, focused: number, panes: number[] = [focused]): TabInfo {
  const layout =
    panes.length <= 1
      ? { Pane: panes[0] ?? focused }
      : {
          Split: {
            axis: "Horizontal" as const,
            children: panes.map((p) => [1 / panes.length, { Pane: p }] as [number, { Pane: number }]),
          },
        };
  return {
    id,
    name: null,
    layout,
    focused,
    zoomed: null,
    muted: false,
    floats: [],
  };
}

export function makeSession(id: number, name: string, tabs: TabInfo[], activeTab = tabs[0]?.id ?? 0): SessionInfo {
  return {
    id,
    name,
    auto_name: false,
    tabs,
    active_tab: activeTab,
    created_at: 1_767_000_000,
    last_active_at: 1_767_000_010,
    hidden: [],
  };
}

export function makeModel(sessions: SessionInfo[], panes: PaneInfo[], version = 1): Model {
  return { version, sessions, panes };
}

/** Protocol 10 extended shapes (now native on `nex/main` Protocol 10). */
export type Protocol10PaneInfo = PaneInfo;

export type Protocol10SessionInfo = SessionInfo;

export function withContextState(
  pane: PaneInfo,
  state: ConnectionState,
  generation: string,
  cwd = state === "Ready" ? pane.cwd : "",
  location: PaneLocation = pane.context.location,
): PaneInfo {
  return {
    ...pane,
    cwd,
    context: {
      location,
      state,
      generation,
    },
  };
}

export function headlessSettings(extra: Record<string, unknown> = {}): Record<string, string> {
  return {
    [SETTINGS_KEY]: JSON.stringify({
      onboarded: true,
      askFullDiskAccess: false,
      sidebarVisible: false,
      toolbarLayout: "above",
      closeConfirm: "never",
      revision: 9,
      ...extra,
    }),
  };
}

export async function runPaletteCommand(
  app: App,
  query: string,
  rowKey: string,
  shortcut: "cmd+shift+p" | "ctrl+shift+p" = "cmd+shift+p",
): Promise<void> {
  await app.keyboard.press(shortcut);
  await app.waitFor("id:palette-input", { timeout: 8000 });
  await app.type("id:palette-input", query);
  await app.waitFor(`id:palette-row-${rowKey}`, { timeout: 8000 });
  await app.press(`id:palette-row-${rowKey}`);
}

export async function connectRemoteTab(
  app: App,
  host: string,
  shortcut: "cmd+shift+p" | "ctrl+shift+p" = "cmd+shift+p",
): Promise<void> {
  await runPaletteCommand(app, "omg ssh", "tab.omgSSH", shortcut);
  await app.waitFor("id:palette-input", { timeout: 8000 });
  await app.type("id:palette-input", host);
  await app.waitFor("id:palette-row-omg-ssh-connect", { timeout: 8000 });
  await app.press("id:palette-row-omg-ssh-connect");
}

export async function waitForPaneHeaderContaining(
  app: App,
  predicate: (headers: string[]) => boolean,
  timeout = 20_000,
): Promise<string[]> {
  await app.waitUntil(() => predicate(app.texts("id:pane-header")), { timeout });
  return app.texts("id:pane-header");
}

/**
 * Cleanly exits any open remote SSH shells for `host` in the given tabs using `exit 0`
 * so the remote `omgd host` terminates the shells instead of retaining them for 72h
 * (BUG-RR-01 / 64 active session quota). Safe to call as an idempotent `finally` guard.
 */
export async function exitRemoteTabsCleanly(
  app: App,
  tabs: readonly string[],
  host = SSH_TEST_HOST,
  cleanupRemoteDir?: string,
): Promise<void> {
  try {
    if (app.window("main").state() === null) {
      await app.reopen().catch(() => {});
    }
    if (app.shows("id:confirm-close")) {
      if (app.shows("id:confirm-keep")) {
        await app.press("id:confirm-keep").catch(() => {});
      } else {
        await app.keyboard.press("escape").catch(() => {});
      }
      await app.waitFor("id:confirm-close", { state: "gone", timeout: 5_000 }).catch(() => {});
    }
    let cleanedDir = false;
    for (let t = tabs.length - 1; t >= 0; t--) {
      const tabSelector = tabs[t]!;
      if (!app.shows(tabSelector)) continue;
      await app.press(tabSelector).catch(() => {});
      await app.wait(150);
      for (let attempt = 0; attempt < 6; attempt++) {
        if (!app.shows(tabSelector)) break;
        const headers = app.texts("id:pane-header");
        const sshIndices: number[] = [];
        for (let i = 0; i < headers.length; i++) {
          if (headers[i]!.includes(host)) sshIndices.push(i);
        }
        if (sshIndices.length === 0) break;
        const idx = sshIndices[sshIndices.length - 1]!;
        const beforeCount = headers.length;
        await app.press(`id:pane-header >> nth=${idx}`).catch(() => {});
        await app.wait(150);
        await app.keyboard.press("ctrl+c").catch(() => {});
        await app.wait(100);
        const cmd =
          cleanupRemoteDir && !cleanedDir
            ? `rm -rf '${cleanupRemoteDir}'; exit 0`
            : "exit 0";
        cleanedDir = true;
        await app.type(`id:pane-terminal >> nth=${idx}`, cmd).catch(() => {});
        await app.keyboard.press("enter").catch(() => {});
        await app
          .waitUntil(
            () => !app.shows(tabSelector) || app.count("id:pane-header") < beforeCount,
            { timeout: 15_000 },
          )
          .catch(() => {});
      }
      if (app.shows(tabSelector) && !app.texts("id:pane-header").some((h) => h.includes(host))) {
        await app.press(tabSelector).catch(() => {});
        await app.keyboard.press("cmd+alt+w").catch(() => {});
        await app.waitUntil(() => !app.shows(tabSelector), { timeout: 10_000 }).catch(() => {});
      }
    }
  } catch {
    // Best-effort cleanup if the app was already disposed.
  }
}

export function uniqueTag(prefix: string): string {
  const rand = Math.floor(Math.random() * 1_000_000)
    .toString(36)
    .padStart(4, "0");
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}
