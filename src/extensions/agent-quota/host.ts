// Target normalization, structural nex/remote-runtime host adapter,
// NSH Storage adapter, and deterministic fake/mock host utilities for tests.
//
// Zero imports from unmerged src/nex/target.ts or host-internal state:
// hosts bind structurally via createRemoteRuntimeHostAdapter(...).

import { makeHostKey } from "./format";
import type {
  AgentQuotaHost,
  AgentQuotaProviderId,
  ExecResult,
  HostAccountHint,
  HostDirEntry,
  HostEnvironment,
  HostFileStat,
  HostFileSystem,
  HostPaneContext,
  QuotaClock,
  QuotaStorageAdapter,
  QuotaTarget,
  RemoteRuntimeCommandResult,
  RemoteRuntimePaneContext,
  RemoteRuntimePaneTarget,
  RunCommandOptions,
  TargetConnectionState,
} from "./types";

export const LOCAL_TARGET: QuotaTarget = { kind: "local" };
export const DEFAULT_QUOTA_STORAGE_KEY = "omg.agentQuota.cache.v1";

/** Server ExecPane timeout limit from crates/nex-core/src/server/execution.rs. */
export const REMOTE_RUNTIME_MAX_TIMEOUT_MS = 30_000;

/** Error distinguishing remote transport disconnects from generic CLI errors. */
export class QuotaTransportError extends Error {
  readonly disconnected = true;
  constructor(message: string) {
    super(message);
    this.name = "QuotaTransportError";
  }
}

export function isTransportDisconnectError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof QuotaTransportError) return true;
  if (typeof error === "object" && (error as { disconnected?: unknown }).disconnected === true) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /(disconnect|transport closed|ssh.*closed|session gone|broken pipe|connection reset|network unreachable|host unreachable|econnreset|etimedout)/i.test(
    msg,
  );
}

export function decodeUtf8Bytes(bytes: readonly number[] | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(arr);
}

export function sameQuotaTarget(a: QuotaTarget, b: QuotaTarget): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "local" && b.kind === "local") {
    return a.paneId === b.paneId && a.generation === b.generation && a.serverGeneration === b.serverGeneration;
  }
  if (a.kind === "remote" && b.kind === "remote") {
    return (
      a.hostId === b.hostId &&
      a.sessionId === b.sessionId &&
      a.connectionState === b.connectionState &&
      a.paneId === b.paneId &&
      a.generation === b.generation &&
      a.serverGeneration === b.serverGeneration
    );
  }
  return false;
}

export function mapRemoteRuntimeConnectionState(
  state: RemoteRuntimePaneContext["state"],
): TargetConnectionState {
  if (state === "Ready") return "connected";
  if (state === "Connecting" || state === "Reconnecting") return "connecting";
  return "disconnected";
}

/**
 * Converts nex/remote-runtime's `PaneTarget` (+ optional raw `PaneContext` for
 * disconnected/connecting panes where `focusedPaneTarget()` is null) into a
 * normalized `QuotaTarget`.
 *
 * CRITICAL: A disconnected SSH pane MUST yield a remote target with
 * `connectionState: "disconnected"`, NEVER `{ kind: "local" }`.
 */
export function targetFromRemoteRuntime(
  target: RemoteRuntimePaneTarget | null | undefined,
  fallback?: {
    readonly paneId?: number;
    readonly cwd?: string;
    readonly context?: RemoteRuntimePaneContext;
  } | null,
): QuotaTarget | null {
  if (target) {
    if (target.location === "Local") {
      return {
        kind: "local",
        paneId: target.pane,
        cwd: target.cwd,
        generation: target.generation,
        serverGeneration: target.serverGeneration,
      };
    }
    return {
      kind: "remote",
      hostId: target.location.Ssh.host,
      hostLabel: target.location.Ssh.host,
      sessionId: target.location.Ssh.session,
      paneId: target.pane,
      cwd: target.cwd,
      generation: target.generation,
      serverGeneration: target.serverGeneration,
      connectionState: "connected",
    };
  }
  const ctx = fallback?.context;
  if (!ctx) return null;
  // A raw Ready pane can be stale after server loss. Only the runtime's
  // resolved target is executable. Raw SSH metadata may still label an outage.
  if (typeof ctx.location === "object" && ctx.location.Ssh) {
    return {
      kind: "remote",
      hostId: ctx.location.Ssh.host,
      hostLabel: ctx.location.Ssh.host,
      sessionId: ctx.location.Ssh.session,
      paneId: fallback?.paneId,
      cwd: fallback?.cwd,
      generation: ctx.generation,
      connectionState: ctx.state === "Ready" ? "disconnected" : mapRemoteRuntimeConnectionState(ctx.state),
    };
  }
  return null;
}

/** Heuristic mapping from pane foreground program/title to built-in provider id. */
export function inferProviderFromPane(pane?: {
  readonly program?: string | null;
  readonly title?: string | null;
}): AgentQuotaProviderId | null {
  if (!pane) return null;
  const haystacks = [pane.program ?? "", pane.title ?? ""];
  for (const h of haystacks) {
    if (/(?:^|[\s/\\:_.-])(antigravity|agy)(?:$|[\s/\\:_.-])/i.test(h)) return "antigravity";
    if (/(?:^|[\s/\\:_.-])claude(?:$|[\s/\\:_.-])/i.test(h)) return "claude";
    if (/(?:^|[\s/\\:_.-])(codex|openai)(?:$|[\s/\\:_.-])/i.test(h)) return "codex";
  }
  return null;
}

export interface RemoteRuntimeBridge {
  readonly getFocusedTarget: () => RemoteRuntimePaneTarget | null;
  readonly getFocusedPane?: () => {
    readonly id?: number;
    readonly cwd?: string;
    readonly program?: string;
    readonly title?: string;
    readonly context?: RemoteRuntimePaneContext;
    readonly activeProvider?: AgentQuotaProviderId | null;
    readonly conversationId?: string | null;
    readonly sessionPath?: string | null;
  } | null;
  readonly runPaneCommand: (
    target: RemoteRuntimePaneTarget,
    argv: string[],
    timeoutMs?: number,
  ) => Promise<RemoteRuntimeCommandResult | null>;
  readonly readPaneText?: (paneId: number) => Promise<string | null> | string | null;
  readonly subscribePaneChange?: (listener: () => void) => () => void;
  readonly subscribeWindowFocus?: (listener: (focused: boolean) => void) => () => void;
  readonly fs?: HostFileSystem;
  readonly env?: HostEnvironment;
  readonly storage?: QuotaStorageAdapter;
  readonly clock?: QuotaClock;
  readonly getAccountHints?: AgentQuotaHost["getAccountHints"];
}

function matchesRemoteRuntimeTarget(
  requested: QuotaTarget,
  active: RemoteRuntimePaneTarget,
): boolean {
  if (requested.kind === "local") {
    if (active.location !== "Local") return false;
  } else {
    if (active.location === "Local") return false;
    if (active.location.Ssh.host !== requested.hostId) return false;
    if (requested.sessionId && active.location.Ssh.session !== requested.sessionId) return false;
  }
  if (requested.serverGeneration !== undefined && active.serverGeneration !== requested.serverGeneration) return false;
  if (requested.paneId !== undefined && active.pane !== requested.paneId) return false;
  if (requested.generation !== undefined && active.generation !== requested.generation) return false;
  return true;
}

/**
 * Structural host adapter for OMG 1.x's `nex/remote-runtime` (`PaneTarget`,
 * `focusedPaneTarget`, `runPaneCommand`).
 *
 * Enforces:
 * - Remote disconnected/connecting targets NEVER fall back to local execution.
 * - PaneTarget identity/generation check before calling `runPaneCommand`.
 * - Timeout clamping to server's [1, 30_000] ms contract.
 * - UTF-8 decoding of `CommandResult` byte arrays.
 */
export function createRemoteRuntimeHostAdapter(bridge: RemoteRuntimeBridge): AgentQuotaHost {
  const buildActivePane = (): HostPaneContext | null => {
    const rtTarget = bridge.getFocusedTarget();
    const pane = bridge.getFocusedPane?.() ?? null;
    const quotaTarget = targetFromRemoteRuntime(
      rtTarget,
      pane ? { paneId: pane.id, cwd: pane.cwd, context: pane.context } : null,
    );
    if (!quotaTarget) return null;
    const paneId = quotaTarget.paneId ?? pane?.id;
    return {
      target: quotaTarget,
      activeProvider: pane?.activeProvider ?? inferProviderFromPane(pane ?? undefined),
      conversationId: pane?.conversationId ?? null,
      sessionPath: quotaTarget.kind === "local" ? (pane?.sessionPath ?? null) : null,
      readViewportText:
        bridge.readPaneText && paneId !== undefined
          ? () => bridge.readPaneText!(paneId)
          : undefined,
    };
  };

  return {
    fs: bridge.fs,
    env: bridge.env,
    storage: bridge.storage,
    clock: bridge.clock,
    getAccountHints: bridge.getAccountHints,
    getActivePane: buildActivePane,
    subscribePaneChange: bridge.subscribePaneChange
      ? (listener) => bridge.subscribePaneChange!(() => listener(buildActivePane()))
      : undefined,
    subscribeWindowFocus: bridge.subscribeWindowFocus,
    async runCommand(
      target: QuotaTarget,
      argv: readonly string[],
      options?: RunCommandOptions,
    ): Promise<ExecResult | null> {
      if (options?.signal?.aborted) return null;
      if (target.kind === "remote" && target.connectionState !== "connected") {
        throw new QuotaTransportError(
          `Remote host "${target.hostLabel ?? target.hostId}" is ${target.connectionState}`,
        );
      }
      const active = bridge.getFocusedTarget();
      if (!active) {
        if (target.kind === "remote") {
          throw new QuotaTransportError(
            `Remote host "${target.hostLabel ?? target.hostId}" is not ready`,
          );
        }
        return null;
      }
      // Strictly prevent remote requests from running on a local pane (or vice versa).
      if (!matchesRemoteRuntimeTarget(target, active)) {
        return null;
      }
      if (argv.length === 0 || !argv[0] || argv[0].startsWith("-")) {
        throw new Error("Invalid argv for runPaneCommand");
      }
      const timeoutMs = Math.max(
        1,
        Math.min(REMOTE_RUNTIME_MAX_TIMEOUT_MS, Math.round(options?.timeoutMs ?? 15_000)),
      );
      const raw = await bridge.runPaneCommand(active, [...argv], timeoutMs);
      if (options?.signal?.aborted || !raw || bridge.getFocusedTarget() !== active) return null;
      return {
        code: raw.code,
        stdout: decodeUtf8Bytes(raw.stdout),
        stderr: decodeUtf8Bytes(raw.stderr),
      };
    },
  };
}

/** Wraps NSH's `Storage` module (or any getItem/setItem pair) as QuotaStorageAdapter. */
export function createNshStorageAdapter(
  storage: {
    getItem(key: string): Promise<string | null>;
    setItem(key: string, value: string): Promise<void>;
  },
  key = DEFAULT_QUOTA_STORAGE_KEY,
): QuotaStorageAdapter {
  return {
    read: () => storage.getItem(key),
    write: (serialized: string) => storage.setItem(key, serialized),
  };
}

export interface MemoryStorageAdapter extends QuotaStorageAdapter {
  getValue(): string | null;
  getWriteCount(): number;
  getReadCount(): number;
}

export function createMemoryStorageAdapter(initial: string | null = null): MemoryStorageAdapter {
  let value: string | null = initial;
  let reads = 0;
  let writes = 0;
  return {
    async read() {
      reads += 1;
      return value;
    },
    async write(serialized: string) {
      writes += 1;
      value = serialized;
    },
    getValue: () => value,
    getWriteCount: () => writes,
    getReadCount: () => reads,
  };
}

export function createSystemClock(): QuotaClock {
  return {
    now: () => Date.now(),
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (handle) => clearTimeout(handle as number | undefined),
    setInterval: (cb, ms) => setInterval(cb, ms),
    clearInterval: (handle) => clearInterval(handle as number | undefined),
  };
}

interface ScheduledTimer {
  readonly id: number;
  readonly kind: "timeout" | "interval";
  readonly callback: () => void;
  readonly intervalMs: number;
  nextRunMs: number;
}

export interface FakeQuotaClock extends QuotaClock {
  setNow(ms: number): void;
  advance(ms: number): void;
  activeTimerCount(): number;
  activeIntervalCount(): number;
  activeTimeoutCount(): number;
}

/** Deterministic clock & timer scheduler for testing TTL, backoff, and teardown. */
export function createFakeClock(initialNowMs = 1_800_000_000_000): FakeQuotaClock {
  let currentMs = initialNowMs;
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();

  const clock: FakeQuotaClock = {
    now: () => currentMs,
    setTimeout(callback, ms) {
      const id = nextId++;
      const delay = Math.max(0, ms);
      timers.set(id, {
        id,
        kind: "timeout",
        callback,
        intervalMs: delay,
        nextRunMs: currentMs + delay,
      });
      return id;
    },
    clearTimeout(handle) {
      if (typeof handle === "number") timers.delete(handle);
    },
    setInterval(callback, ms) {
      const id = nextId++;
      const interval = Math.max(1, ms);
      timers.set(id, {
        id,
        kind: "interval",
        callback,
        intervalMs: interval,
        nextRunMs: currentMs + interval,
      });
      return id;
    },
    clearInterval(handle) {
      if (typeof handle === "number") timers.delete(handle);
    },
    setNow(ms: number) {
      currentMs = ms;
    },
    advance(ms: number) {
      const targetMs = currentMs + Math.max(0, ms);
      // Fire due timers chronologically until targetMs.
      for (let guard = 0; guard < 10_000; guard++) {
        let nextTimer: ScheduledTimer | undefined;
        for (const t of timers.values()) {
          if (t.nextRunMs <= targetMs) {
            if (!nextTimer || t.nextRunMs < nextTimer.nextRunMs || (t.nextRunMs === nextTimer.nextRunMs && t.id < nextTimer.id)) {
              nextTimer = t;
            }
          }
        }
        if (!nextTimer) break;
        currentMs = nextTimer.nextRunMs;
        if (nextTimer.kind === "timeout") {
          timers.delete(nextTimer.id);
        } else {
          nextTimer.nextRunMs = currentMs + nextTimer.intervalMs;
        }
        nextTimer.callback();
      }
      currentMs = targetMs;
    },
    activeTimerCount: () => timers.size,
    activeIntervalCount: () =>
      Array.from(timers.values()).filter((t) => t.kind === "interval").length,
    activeTimeoutCount: () =>
      Array.from(timers.values()).filter((t) => t.kind === "timeout").length,
  };
  return clock;
}

export interface FakeFsEntry {
  readonly content?: string | Uint8Array;
  readonly mtimeMs?: number;
  readonly isSymbolicLink?: boolean;
  readonly isDirectory?: boolean;
}

export interface FakeQuotaHostOptions {
  readonly nowMs?: number;
  readonly env?: HostEnvironment;
  readonly files?: Record<string, FakeFsEntry | string | Uint8Array>;
  readonly initialStorage?: string | null;
  readonly accountHints?: Record<string, readonly HostAccountHint[]>;
  readonly activePane?: HostPaneContext | null;
  readonly onRunCommand?: (
    target: QuotaTarget,
    argv: readonly string[],
    options?: RunCommandOptions,
  ) => Promise<ExecResult | null> | ExecResult | null;
}

export interface FakeQuotaHost extends AgentQuotaHost {
  readonly clock: FakeQuotaClock;
  readonly storage: MemoryStorageAdapter;
  readonly commandCalls: Array<{
    readonly target: QuotaTarget;
    readonly hostKey: string;
    readonly argv: readonly string[];
  }>;
  setFile(path: string, entry: FakeFsEntry | string | Uint8Array): void;
  deleteFile(path: string): void;
  setActivePane(pane: HostPaneContext | null): void;
  emitWindowFocus(focused: boolean): void;
  setAccountHints(target: QuotaTarget, hints: readonly HostAccountHint[]): void;
  activePaneListenerCount(): number;
  activeFocusListenerCount(): number;
}

function normalizePath(p: string): string {
  return p.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
}

/** Injectable deterministic fake Host for isolated unit & security tests. */
export function createFakeQuotaHost(options: FakeQuotaHostOptions = {}): FakeQuotaHost {
  const clock = createFakeClock(options.nowMs);
  const storage = createMemoryStorageAdapter(options.initialStorage ?? null);
  const files = new Map<string, FakeFsEntry>();
  const hintsByHost = new Map<string, readonly HostAccountHint[]>();
  const paneListeners = new Set<(pane: HostPaneContext | null) => void>();
  const focusListeners = new Set<(focused: boolean) => void>();
  const commandCalls: FakeQuotaHost["commandCalls"] = [];
  let activePane: HostPaneContext | null = options.activePane ?? { target: LOCAL_TARGET };

  const encoder = new TextEncoder();

  const toEntry = (v: FakeFsEntry | string | Uint8Array): FakeFsEntry => {
    if (typeof v === "string" || v instanceof Uint8Array) {
      return { content: v, mtimeMs: clock.now() };
    }
    return v;
  };

  if (options.files) {
    for (const [p, v] of Object.entries(options.files)) {
      files.set(normalizePath(p), toEntry(v));
    }
  }
  if (options.accountHints) {
    for (const [k, v] of Object.entries(options.accountHints)) {
      hintsByHost.set(k, v);
    }
  }

  const fs: HostFileSystem = {
    async lstat(rawPath: string): Promise<HostFileStat | null> {
      const p = normalizePath(rawPath);
      const exact = files.get(p);
      if (exact) {
        const bytes =
          typeof exact.content === "string"
            ? encoder.encode(exact.content)
            : exact.content ?? new Uint8Array(0);
        return {
          size: bytes.byteLength,
          mtimeMs: exact.mtimeMs ?? clock.now(),
          isFile: !exact.isDirectory && !exact.isSymbolicLink,
          isDirectory: Boolean(exact.isDirectory),
          isSymbolicLink: Boolean(exact.isSymbolicLink),
        };
      }
      const prefix = p === "/" ? "/" : `${p}/`;
      for (const k of files.keys()) {
        if (k.startsWith(prefix)) {
          return {
            size: 0,
            mtimeMs: clock.now(),
            isFile: false,
            isDirectory: true,
            isSymbolicLink: false,
          };
        }
      }
      return null;
    },
    async readFile(rawPath: string, opts?: { readonly offset?: number; readonly maxBytes?: number }) {
      const p = normalizePath(rawPath);
      const exact = files.get(p);
      if (!exact || exact.isDirectory) return null;
      const bytes =
        typeof exact.content === "string"
          ? encoder.encode(exact.content)
          : exact.content ?? new Uint8Array(0);
      const offset = Math.max(0, opts?.offset ?? 0);
      const end =
        opts?.maxBytes !== undefined ? Math.min(bytes.byteLength, offset + Math.max(0, opts.maxBytes)) : bytes.byteLength;
      return bytes.slice(offset, end);
    },
    async readdir(rawPath: string): Promise<readonly HostDirEntry[]> {
      const p = normalizePath(rawPath);
      const prefix = p === "/" ? "/" : `${p}/`;
      const children = new Map<string, HostDirEntry>();
      for (const [k, entry] of files.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (!rest) continue;
        const slash = rest.indexOf("/");
        if (slash === -1) {
          children.set(rest, {
            name: rest,
            isDirectory: Boolean(entry.isDirectory),
            isSymbolicLink: Boolean(entry.isSymbolicLink),
          });
        } else {
          const dirName = rest.slice(0, slash);
          if (!children.has(dirName)) {
            children.set(dirName, {
              name: dirName,
              isDirectory: true,
              isSymbolicLink: false,
            });
          }
        }
      }
      return Array.from(children.values()).sort((a, b) => a.name.localeCompare(b.name));
    },
  };

  return {
    clock,
    storage,
    fs,
    env: options.env ?? { homeDir: "/virtual/home", cacheDir: "/virtual/cache", env: {}, platform: "macos" },
    commandCalls,
    async runCommand(target, argv, opts) {
      if (opts?.signal?.aborted) return null;
      if (target.kind === "remote" && target.connectionState !== "connected") {
        throw new QuotaTransportError(
          `Remote host "${target.hostLabel ?? target.hostId}" is ${target.connectionState}`,
        );
      }
      commandCalls.push({ target, hostKey: makeHostKey(target), argv: [...argv] });
      if (options.onRunCommand) {
        return await options.onRunCommand(target, argv, opts);
      }
      return { code: 127, stdout: "", stderr: "command not mocked" };
    },
    getAccountHints(target) {
      return hintsByHost.get(makeHostKey(target)) ?? [];
    },
    getActivePane: () => activePane,
    subscribePaneChange(listener) {
      paneListeners.add(listener);
      return () => paneListeners.delete(listener);
    },
    subscribeWindowFocus(listener) {
      focusListeners.add(listener);
      return () => focusListeners.delete(listener);
    },
    setFile(p, entry) {
      files.set(normalizePath(p), toEntry(entry));
    },
    deleteFile(p) {
      files.delete(normalizePath(p));
    },
    setActivePane(pane) {
      activePane = pane;
      for (const l of paneListeners) l(pane);
    },
    emitWindowFocus(focused) {
      for (const l of focusListeners) l(focused);
    },
    setAccountHints(target, hints) {
      hintsByHost.set(makeHostKey(target), hints);
    },
    activePaneListenerCount: () => paneListeners.size,
    activeFocusListenerCount: () => focusListeners.size,
  };
}
