// Default Nex host adapter and deterministic mock host adapter for OMG 1.0's
// Files Inspector extension.
//
// Invariants:
// - `createNexFilesHostAdapter` reuses `focusedPaneTarget`, `runPaneCommand`,
//   `onPaneEvent`, `Clipboard.writeText`, and terminal paste/sendText.
// - Disconnected/reconnecting/attention SSH panes report explicit remote
//   unavailable `TargetStatus` — NEVER falling back to local files or commands.
// - Reactive bridges drop tracking when all listeners unsubscribe (zero leaks).

import { Clipboard, effect, signal, untracked } from "nsh";
import { Nex } from "nex-native";
import { runPaneCommand } from "../../nex/actions";
import {
  focusedPaneId,
  focusedPaneTarget,
  onPaneEvent,
  paneInfo,
  status,
} from "../../nex/client";
import type { PaneInfo, Status } from "../../nex/types";
import { terminalRef, windowFocused } from "../../state/ui";
import { shellQuotePath } from "./paths";
import type {
  CommandResult,
  FilesHostAdapter,
  PaneEvent,
  PaneTarget,
  TargetStatus,
} from "./types";

// ---------------------------------------------------------------------------
// Target Status Classification
// ---------------------------------------------------------------------------

/** Builds a rich `TargetStatus` from Nex's live `PaneTarget`, `PaneInfo`, and server `Status`.
 *  Crucially, disconnected/reconnecting SSH panes always report `isRemote: true` and `target: null`. */
export function resolveFilesTargetStatus(
  target: PaneTarget | null,
  pane: PaneInfo | undefined,
  serverStatus: Pick<Status, "state" | "server">,
): TargetStatus {
  if (target) {
    const isRemote = target.location !== "Local";
    return {
      kind: "ready",
      target,
      isRemote,
      hostLabel: isRemote ? target.location.Ssh.host : "Local",
      message: null,
    };
  }

  if (serverStatus.state !== "connected") {
    return {
      kind: "server-disconnected",
      target: null,
      isRemote: false,
      hostLabel: null,
      message: "Waiting for the session server…",
    };
  }

  if ((serverStatus.server?.protocol ?? 0) < 9) {
    return {
      kind: "protocol-unsupported",
      target: null,
      isRemote: false,
      hostLabel: null,
      message: "Restart with the OMG session server supporting protocol 9.",
    };
  }

  if (!pane || pane.exited != null) {
    return {
      kind: "no-pane",
      target: null,
      isRemote: false,
      hostLabel: null,
      message: "Select a running terminal.",
    };
  }

  const { location, state } = pane.context;
  if (location === "Unknown") {
    return {
      kind: "unmanaged-remote",
      target: null,
      isRemote: true,
      hostLabel: null,
      message: "Use Connect via OMG SSH for a managed remote terminal.",
    };
  }

  const isRemote = typeof location === "object";
  const hostLabel = isRemote ? location.Ssh.host : "Local";

  switch (state) {
    case "Connecting":
      return {
        kind: "connecting",
        target: null,
        isRemote,
        hostLabel,
        message: isRemote ? `Connecting to ${hostLabel}…` : "Connecting to terminal…",
      };
    case "Reconnecting":
      return {
        kind: "reconnecting",
        target: null,
        isRemote,
        hostLabel,
        message: isRemote
          ? `Reconnecting to ${hostLabel}… Local files are not shown.`
          : "Reconnecting…",
      };
    case "Disconnected":
      return {
        kind: "disconnected",
        target: null,
        isRemote,
        hostLabel,
        message: isRemote
          ? `Disconnected from ${hostLabel}. Local files are not shown.`
          : "Terminal disconnected.",
      };
    case "Attention":
      return {
        kind: "attention",
        target: null,
        isRemote,
        hostLabel,
        message: isRemote
          ? `SSH connection to ${hostLabel} needs attention. Retry SSH connection to resume.`
          : "Connection needs attention.",
      };
    case "SessionGone":
      return {
        kind: "session-gone",
        target: null,
        isRemote,
        hostLabel,
        message: isRemote
          ? `Remote session on ${hostLabel} ended.`
          : "Terminal session ended.",
      };
    default:
      return {
        kind: "unknown",
        target: null,
        isRemote,
        hostLabel,
        message: isRemote
          ? `Waiting for verified directory on ${hostLabel}…`
          : "Waiting for a verified working directory…",
      };
  }
}

/** Synthesizes a minimal `TargetStatus` when a custom adapter omits `getTargetStatus`. */
export function targetStatusFromTarget(target: PaneTarget | null): TargetStatus {
  if (target) {
    const isRemote = target.location !== "Local";
    return {
      kind: "ready",
      target,
      isRemote,
      hostLabel: isRemote ? target.location.Ssh.host : "Local",
      message: null,
    };
  }
  return {
    kind: "no-pane",
    target: null,
    isRemote: false,
    hostLabel: null,
    message: "No active terminal target.",
  };
}

// ---------------------------------------------------------------------------
// Leak-Free Shared Reactive Bridges for Default Nex Host Adapter
// ---------------------------------------------------------------------------

// NSH `effect()` outside a component root returns void; gating on a tracking
// signal guarantees Nex signals are completely untracked whenever 0 listeners remain.
const targetListeners = new Set<() => void>();
const targetTracking = signal(false);
let targetEffectStarted = false;

function ensureNexTargetBridge() {
  if (targetEffectStarted) return;
  targetEffectStarted = true;
  effect(() => {
    if (!targetTracking()) return;
    // Subscribe to all signals that affect target or target availability.
    focusedPaneTarget();
    const s = status();
    const id = focusedPaneId();
    const p = paneInfo(id);
    void s.state;
    void s.generation;
    void p?.cwd;
    void p?.exited;
    void p?.context.state;
    void p?.context.generation;
    untracked(() => {
      for (const listener of [...targetListeners]) {
        try {
          listener();
        } catch {
          // Isolate subscriber errors.
        }
      }
    });
  });
}

function subscribeNexTarget(listener: () => void): () => void {
  ensureNexTargetBridge();
  targetListeners.add(listener);
  targetTracking.set(true);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    targetListeners.delete(listener);
    if (targetListeners.size === 0) targetTracking.set(false);
  };
}

const focusListeners = new Set<(focused: boolean) => void>();
const focusTracking = signal(false);
let focusEffectStarted = false;

function ensureNexFocusBridge() {
  if (focusEffectStarted) return;
  focusEffectStarted = true;
  effect(() => {
    if (!focusTracking()) return;
    const focused = windowFocused();
    untracked(() => {
      for (const listener of [...focusListeners]) {
        try {
          listener(focused);
        } catch {
          // Isolate subscriber errors.
        }
      }
    });
  });
}

function subscribeNexWindowFocus(listener: (focused: boolean) => void): () => void {
  ensureNexFocusBridge();
  focusListeners.add(listener);
  focusTracking.set(true);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    focusListeners.delete(listener);
    if (focusListeners.size === 0) focusTracking.set(false);
  };
}

// ---------------------------------------------------------------------------
// Default Nex Host Adapter
// ---------------------------------------------------------------------------

export interface NexFilesHostAdapterOptions {
  /** Required by host to open a file (e.g. read-only EditorHost). `path` is absolute on `target`'s host. */
  readonly onOpenFile?: (target: PaneTarget, path: string) => void | Promise<void>;
  /** Override default terminal path insertion. `path` is absolute on `target`'s host. */
  readonly onInsertPath?: (target: PaneTarget, path: string) => void | Promise<void>;
  /** Optional callback to close the Inspector panel. */
  readonly onClose?: () => void;
}

/** Inserts a shell-quoted path into `target.pane` without pressing Enter,
 *  matching CommandPalette's Insert Path safety model. Refuses if target changed. */
export function insertQuotedPathIntoNexPane(target: PaneTarget, absPath: string): void {
  if (focusedPaneTarget() !== target) return;
  const quoted = shellQuotePath(absPath);
  const ref = terminalRef(target.pane);
  if (ref) {
    ref.paste(quoted);
    setTimeout(() => ref.focus(), 0);
  } else {
    Nex.sendText(target.pane, quoted);
  }
}

export function createNexFilesHostAdapter(
  options: NexFilesHostAdapterOptions = {},
): FilesHostAdapter {
  return {
    getTarget(): PaneTarget | null {
      return focusedPaneTarget();
    },

    getTargetStatus(): TargetStatus {
      return resolveFilesTargetStatus(
        focusedPaneTarget(),
        paneInfo(focusedPaneId()),
        status(),
      );
    },

    onTargetChange(listener: () => void): () => void {
      return subscribeNexTarget(listener);
    },

    runPaneCommand(
      target: PaneTarget,
      argv: string[],
      timeoutMs?: number,
    ): Promise<CommandResult | null> {
      return runPaneCommand(target, argv, timeoutMs);
    },

    async writeClipboard(text: string): Promise<void> {
      await Clipboard.writeText(text);
    },

    onOpenFile: options.onOpenFile,

    onInsertPath:
      options.onInsertPath ??
      ((target: PaneTarget, path: string) => {
        insertQuotedPathIntoNexPane(target, path);
      }),

    onClose: options.onClose,

    onPaneEvent(listener: (event: PaneEvent) => void): () => void {
      return onPaneEvent(listener);
    },

    isWindowFocused(): boolean {
      return windowFocused();
    },

    onWindowFocusChange(listener: (focused: boolean) => void): () => void {
      return subscribeNexWindowFocus(listener);
    },
  };
}

// ---------------------------------------------------------------------------
// Deterministic Mock Host Adapter (for Headless Unit, UI & GUI Tests)
// ---------------------------------------------------------------------------

export interface MockFilesHostOptions {
  readonly initialTarget?: PaneTarget | null;
  readonly initialTargetStatus?: TargetStatus;
  readonly runPaneCommand?: (
    target: PaneTarget,
    argv: string[],
    timeoutMs?: number,
  ) => Promise<CommandResult | null>;
  readonly onOpenFile?: (target: PaneTarget, path: string) => void | Promise<void>;
  readonly onInsertPath?: (target: PaneTarget, path: string) => void | Promise<void>;
  readonly onClose?: () => void;
  readonly initialWindowFocused?: boolean;
}

export interface MockFilesHostAdapter extends FilesHostAdapter {
  setTarget(target: PaneTarget | null, customStatus?: TargetStatus): void;
  setTargetStatus(status: TargetStatus): void;
  emitPaneEvent(event: PaneEvent): void;
  setWindowFocused(focused: boolean): void;
  readonly clipboardHistory: string[];
  readonly openedFiles: Array<{ target: PaneTarget; path: string }>;
  readonly insertedPaths: Array<{ target: PaneTarget; path: string }>;
  readonly commandCalls: Array<{ target: PaneTarget; argv: string[]; timeoutMs?: number }>;
  getCloseCount(): number;
  getListenerCounts(): { target: number; paneEvent: number; windowFocus: number };
}

export function createMockFilesHostAdapter(
  options: MockFilesHostOptions = {},
): MockFilesHostAdapter {
  let currentStatus: TargetStatus =
    options.initialTargetStatus ?? targetStatusFromTarget(options.initialTarget ?? null);
  let windowIsFocused = options.initialWindowFocused ?? true;
  let closeCount = 0;

  const targetSubs = new Set<() => void>();
  const paneEventSubs = new Set<(event: PaneEvent) => void>();
  const focusSubs = new Set<(focused: boolean) => void>();

  const clipboardHistory: string[] = [];
  const openedFiles: Array<{ target: PaneTarget; path: string }> = [];
  const insertedPaths: Array<{ target: PaneTarget; path: string }> = [];
  const commandCalls: Array<{ target: PaneTarget; argv: string[]; timeoutMs?: number }> = [];

  return {
    getTarget(): PaneTarget | null {
      return currentStatus.target;
    },

    getTargetStatus(): TargetStatus {
      return currentStatus;
    },

    onTargetChange(listener: () => void): () => void {
      targetSubs.add(listener);
      return () => targetSubs.delete(listener);
    },

    async runPaneCommand(
      target: PaneTarget,
      argv: string[],
      timeoutMs?: number,
    ): Promise<CommandResult | null> {
      commandCalls.push({ target, argv: [...argv], timeoutMs });
      if (currentStatus.target !== target) return null;
      if (!options.runPaneCommand) return null;
      const result = await options.runPaneCommand(target, argv, timeoutMs);
      return currentStatus.target === target ? result : null;
    },

    writeClipboard(text: string): void {
      clipboardHistory.push(text);
    },

    async onOpenFile(target: PaneTarget, path: string): Promise<void> {
      openedFiles.push({ target, path });
      await options.onOpenFile?.(target, path);
    },

    async onInsertPath(target: PaneTarget, path: string): Promise<void> {
      insertedPaths.push({ target, path });
      await options.onInsertPath?.(target, path);
    },

    onClose(): void {
      closeCount += 1;
      options.onClose?.();
    },

    onPaneEvent(listener: (event: PaneEvent) => void): () => void {
      paneEventSubs.add(listener);
      return () => paneEventSubs.delete(listener);
    },

    isWindowFocused(): boolean {
      return windowIsFocused;
    },

    onWindowFocusChange(listener: (focused: boolean) => void): () => void {
      focusSubs.add(listener);
      return () => focusSubs.delete(listener);
    },

    setTarget(target: PaneTarget | null, customStatus?: TargetStatus): void {
      currentStatus = customStatus ?? targetStatusFromTarget(target);
      for (const listener of [...targetSubs]) listener();
    },

    setTargetStatus(nextStatus: TargetStatus): void {
      currentStatus = nextStatus;
      for (const listener of [...targetSubs]) listener();
    },

    emitPaneEvent(event: PaneEvent): void {
      for (const listener of [...paneEventSubs]) listener(event);
    },

    setWindowFocused(focused: boolean): void {
      windowIsFocused = focused;
      for (const listener of [...focusSubs]) listener(focused);
    },

    clipboardHistory,
    openedFiles,
    insertedPaths,
    commandCalls,
    getCloseCount: () => closeCount,
    getListenerCounts: () => ({
      target: targetSubs.size,
      paneEvent: paneEventSubs.size,
      windowFocus: focusSubs.size,
    }),
  };
}
