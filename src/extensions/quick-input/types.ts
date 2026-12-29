// Frozen public contract for the OMG 1.x Quick Input extension.
// Shared by core state/safety/persistence/host-adapter logic and native NSH+TSX UI.
// Compatible with both `nex/main` and `nex/remote-runtime` without importing
// branch-specific host modules.

import type { Accessor } from "nsh";

// ---------------------------------------------------------------------------
// Normalized Pane, Target & Connection Types
// ---------------------------------------------------------------------------

/** Matches `nex/remote-runtime`'s `PaneLocation` 1:1 while compiling cleanly on `nex/main`. */
export type PaneLocation =
  | "Local"
  | "Unknown"
  | { readonly Ssh: { readonly host: string; readonly session: string } };

/** Matches `nex/remote-runtime`'s `ConnectionState` 1:1. */
export type PaneConnectionState =
  | "Connecting"
  | "Ready"
  | "Reconnecting"
  | "Attention"
  | "SessionGone"
  | "Disconnected"
  | "Unknown";

/** Matches `src/nex/types.ts`'s `Status["state"]` 1:1. */
export type ServerConnectionState = "idle" | "connecting" | "connected" | "disconnected";

/** Matches `src/nex/types.ts`'s `Activity` 1:1. */
export type PaneActivity = "Idle" | "Working" | "Blocked" | "Error" | "Done";

/**
 * Canonical stable pane/draft identity key:
 * - Local pane: `local:<paneId>`
 * - Remote SSH pane: `ssh:<host>:<session>` (survives reconnect to the same omgd PTY)
 * - Unconfirmed/unknown pane: `unknown:<paneId>`
 */
export type TargetKey = string;

/** Snapshot of a pane's target identity and connection generations at bind time. */
export interface TargetIdentity {
  readonly key: TargetKey;
  readonly paneId: number;
  readonly tabId: number | null;
  readonly sessionId: number | null;
  readonly location: PaneLocation;
  readonly cwd: string;
  readonly serverGeneration: number;
  /** Opaque string token (never rounded by JS floats); rotates on attachment/context transitions. */
  readonly contextGeneration: string;
}

/** Source authority tier for agent lifecycle events (higher precedence overrides lower). */
export type AgentStatusTier = "osc7501" | "hook" | "detector";

/** Normalized foreground/background agent execution phase. */
export type AgentActivityPhase =
  | "idle"
  | "working"
  | "backgroundWorking"
  | "blocked"
  | "error"
  | "done";

/** Active agent session metadata bound to a pane for safe auto-delivery and stale-event rejection. */
export interface AgentSessionInfo {
  readonly agentId: string;
  readonly agentEpoch: number;
  readonly source?: string | null;
  readonly turnId?: string | null;
  readonly phase: AgentActivityPhase;
  readonly foregroundPid?: number | null;
  readonly tier?: AgentStatusTier;
  readonly activeSubagents?: number;
  readonly message?: string | null;
  readonly updatedAt: number;
}

/** Normalized, host-injected snapshot of a terminal pane. */
export interface PaneSnapshot {
  readonly paneId: number;
  readonly tabId: number | null;
  readonly sessionId?: number | null;
  readonly cwd: string;
  readonly title: string;
  readonly name?: string | null;
  readonly program: string;
  readonly pid?: number | null;
  readonly exited: number | null;
  readonly readonly?: boolean;
  readonly location: PaneLocation;
  readonly connectionState: PaneConnectionState;
  readonly contextGeneration: string;
  readonly serverStatus: ServerConnectionState;
  readonly serverGeneration: number;
  readonly activity: PaneActivity;
  readonly activityMessage: string | null;
  readonly atPrompt: boolean;
  readonly isPasswordInput: boolean;
  readonly agentSession: AgentSessionInfo | null;
  readonly lastOutputMs?: number;
}

// ---------------------------------------------------------------------------
// Configuration & Defaults
// ---------------------------------------------------------------------------

export type QuickInputSubmitMode = "mod+enter" | "enter";
export type QuickInputHistoryScope = "pane" | "tab" | "global";
export type QuickInputHistoryInsertionMode = "append" | "replace";
export type QuickInputHeightMode = "auto" | "manual";

export interface QuickInputConfig {
  readonly enabled: boolean;
  /** Configurable toggle shortcut (default `mod+shift+e`, matching legacy `⇧⌘E`). */
  readonly toggleShortcut: string;
  /** Configurable history picker shortcut (default `mod+shift+h`). */
  readonly historyShortcut: string;
  /** Configurable enqueue shortcut (default `mod+alt+enter`). */
  readonly enqueueShortcut: string;
  /** `"mod+enter"`: Return inserts newline, Mod+Return sends. `"enter"`: Return sends, Shift+Return inserts newline. */
  readonly submitMode: QuickInputSubmitMode;
  /** When true, Ctrl+J inserts a newline at the caret (when IME is not composing). */
  readonly ctrlJNewline: boolean;
  /** Compact minimum height in points for auto-grow and manual resize. */
  readonly minHeight: number;
  /** Upper auto-grow height cap in points before the multiline input scrolls internally. */
  readonly maxAutoHeight: number;
  /** Upper manual top-edge drag resize bound in points. */
  readonly maxManualHeight: number;
  /** Starting/fallback manual height in points when manual mode is entered without prior drag. */
  readonly defaultManualHeight: number;
  /** Minimum height in points preserved for the terminal above the docked composer. */
  readonly minTerminalHeight: number;
  readonly historyScope: QuickInputHistoryScope;
  /** Orthogonal directory sharing for `pane` and `tab` scopes (ignored when `global`). */
  readonly shareByDirectory: boolean;
  /** Applies to History picker selection only; inline arrow recall always swaps/restores draft. */
  readonly historyInsertionMode: QuickInputHistoryInsertionMode;
  /** Retention window in days, clamped to `1..365`. */
  readonly historyRetentionDays: number;
  readonly historyKeepAfterQuit: boolean;
  readonly maxHistoryEntriesPerPane: number;
  readonly maxHistoryEntriesTotal: number;
  readonly maxHistoryTotalBytes: number;
  /** Max UTF-8 bytes allowed for a single sent/queued/history payload (default 1 MiB). */
  readonly maxPayloadBytes: number;
  /** Auto-open composer (without stealing focus) when a focused pane's agent starts. */
  readonly openOnAgentStart: boolean;
  /** Auto-open composer (without stealing focus) when a focused pane's agent completes. */
  readonly openOnAgentComplete: boolean;
  /** Master toggle for agent-completion-driven safe FIFO queue auto-delivery. */
  readonly autoDeliveryEnabled: boolean;
  /** Settle delay (ms) after agent completion before verifying foreground & sending head item. */
  readonly autoDeliverySettleMs: number;
  /** Settle delay (ms) between single-line text paste and Enter submission. */
  readonly preEnterDelayMs: number;
  /** Settle delay (ms) between multiline text paste and Enter submission. */
  readonly multilinePreEnterDelayMs: number;
  /** Debounce interval (ms) for persisting drafts/queues/preferences to Storage. */
  readonly persistenceDebounceMs: number;
  /** Suppresses persisting drafts/history that match password/secret heuristics or password mode. */
  readonly sensitivePersistenceFilter: boolean;
}

export const QUICK_INPUT_STORAGE_VERSION = 1 as const;
export const QUICK_INPUT_STORAGE_KEY = "omg.quickInput.state.v1" as const;

export const DEFAULT_QUICK_INPUT_CONFIG: Readonly<QuickInputConfig> = Object.freeze({
  enabled: true,
  toggleShortcut: "mod+shift+e",
  historyShortcut: "mod+shift+h",
  enqueueShortcut: "mod+alt+enter",
  submitMode: "mod+enter",
  ctrlJNewline: false,
  minHeight: 72,
  maxAutoHeight: 220,
  maxManualHeight: 480,
  defaultManualHeight: 165,
  minTerminalHeight: 160,
  historyScope: "tab",
  shareByDirectory: true,
  historyInsertionMode: "append",
  historyRetentionDays: 7,
  historyKeepAfterQuit: true,
  maxHistoryEntriesPerPane: 50,
  maxHistoryEntriesTotal: 1000,
  maxHistoryTotalBytes: 8 * 1024 * 1024,
  maxPayloadBytes: 1024 * 1024,
  openOnAgentStart: false,
  openOnAgentComplete: false,
  autoDeliveryEnabled: true,
  autoDeliverySettleMs: 350,
  preEnterDelayMs: 200,
  multilinePreEnterDelayMs: 250,
  persistenceDebounceMs: 500,
  sensitivePersistenceFilter: true,
});

// ---------------------------------------------------------------------------
// Domain State Types: Drafts, Queue, History, Agent Events, Guards & Notices
// ---------------------------------------------------------------------------

/** UTF-16 selection range within a text input. */
export interface SelectionRange {
  readonly start: number;
  readonly end: number;
}

export interface DraftRecord {
  readonly targetKey: TargetKey;
  readonly paneId: number;
  readonly text: string;
  readonly selection?: SelectionRange;
  readonly updatedAt: number;
}

export type QueueItemStatus =
  | "queued"
  | "dispatching"
  | "paused"
  | "blocked"
  | "sent"
  | "cancelled"
  | "failed";

export type QueueMoveDirection = "up" | "down" | "top" | "bottom";

export interface QueueItem {
  readonly id: string;
  readonly text: string;
  readonly targetKey: TargetKey;
  readonly boundTarget: TargetIdentity;
  readonly boundAgentId: string | null;
  readonly boundAgentEpoch: number | null;
  readonly boundServerGeneration: number;
  readonly boundContextGeneration: string;
  readonly status: QueueItemStatus;
  /**
   * True for items restored across app restart or unverified reconnect.
   * Auto-delivery is strictly blocked until the user explicitly confirms/resumes or sends.
   */
  readonly requiresConfirmation: boolean;
  readonly blockReason: GuardReason | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type HistoryDeliveryStatus = "queued" | "sent" | "cancelled" | "failed";

export interface HistoryLocation {
  readonly kind: "local" | "ssh";
  readonly cwd: string;
  readonly remoteHostKey?: string;
}

export interface HistoryEntry {
  readonly id: string;
  readonly text: string;
  readonly targetKey: TargetKey;
  readonly paneId: number;
  readonly tabId: number | null;
  readonly cwd: string;
  readonly location: HistoryLocation | null;
  readonly status: HistoryDeliveryStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly redacted: boolean;
}

export interface HistorySearchMatch {
  readonly entry: HistoryEntry;
  readonly score: number;
  /** Character indices in `entry.text` matched by the query (for `Highlighted`). */
  readonly indices: readonly number[];
}

export type HistoryArrowDirection = "older" | "newer";

export interface HistoryBrowseOptions {
  readonly atBoundary: boolean;
  readonly isRepeat?: boolean;
  readonly selection?: SelectionRange;
}

export interface HistoryArrowResult {
  readonly action: "unhandled" | "consumed" | "restore";
  readonly text?: string;
  readonly selection?: SelectionRange;
}

export type AgentEventKind = "started" | "working" | "blocked" | "completed" | "error" | "exited";

export interface AgentLifecycleEvent {
  readonly eventId: string;
  readonly paneId: number;
  readonly targetKey?: TargetKey;
  readonly agentId: string;
  readonly agentEpoch: number;
  readonly turnId?: string;
  readonly kind: AgentEventKind;
  readonly timestamp: number;
  readonly message?: string | null;
  /** True during startup/reattach hydration: never triggers auto-delivery or auto-open. */
  readonly restoring?: boolean;
  readonly tier?: AgentStatusTier;
  /** Count of still-active background subagents; prevents premature auto-delivery when > 0. */
  readonly activeSubagents?: number;
}

export type GuardReason =
  | "disabled"
  | "no-pane"
  | "pane-exited"
  | "pane-readonly"
  | "server-disconnected"
  | "pane-connecting"
  | "pane-reconnecting"
  | "pane-attention"
  | "pane-session-gone"
  | "pane-disconnected"
  | "pane-location-unknown"
  | "generation-mismatch"
  | "target-mismatch"
  | "password-input"
  | "sensitive-content"
  | "agent-not-foreground"
  | "agent-not-ready"
  | "post-restart-unconfirmed"
  | "queue-paused"
  | "delivery-in-flight"
  | "editing-queue-item"
  | "empty-payload"
  | "payload-too-large"
  | "payload-nul-byte";

/** Persistent delivery guard state for the currently targeted pane (kept separate from transient notices). */
export interface DeliveryGuardState {
  readonly canSendManual: boolean;
  readonly canEnqueue: boolean;
  readonly canAutoDeliver: boolean;
  readonly isPasswordLocked: boolean;
  readonly isDisconnected: boolean;
  readonly needsConfirmation: boolean;
  readonly primaryReason: GuardReason | null;
  readonly reasons: readonly GuardReason[];
}

export type QuickInputNoticeCode =
  | "empty-input"
  | "queued"
  | "sent"
  | "queue-updated"
  | "queue-moved"
  | "queue-cancelled"
  | "queue-paused"
  | "queue-resumed"
  | "queue-confirmed"
  | "delivery-blocked"
  | "delivery-failed"
  | "password-locked"
  | "sensitive-not-persisted"
  | "storage-error"
  | "history-cleared"
  | "agent-left-foreground"
  | "reconnect-requires-confirmation"
  | "attachment-unsupported"
  | "external-draft-imported";

export type QuickInputNoticeLevel = "info" | "warning" | "error" | "success";

export interface QuickInputNotice {
  readonly id: number;
  readonly code: QuickInputNoticeCode;
  readonly level: QuickInputNoticeLevel;
  readonly message: string;
  readonly detail?: string;
  readonly createdAt: number;
}

// ---------------------------------------------------------------------------
// Persistence Schema
// ---------------------------------------------------------------------------

export interface PersistedDraftRecord {
  readonly targetKey: TargetKey;
  readonly paneId: number;
  readonly text: string;
  readonly updatedAt: number;
}

export interface PersistedQueueItem {
  readonly id: string;
  readonly text: string;
  readonly targetKey: TargetKey;
  readonly boundTarget: TargetIdentity;
  readonly boundAgentId: string | null;
  readonly boundAgentEpoch: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface PersistedQuickInputState {
  readonly version: typeof QUICK_INPUT_STORAGE_VERSION;
  readonly savedAt: number;
  readonly pinned: boolean;
  readonly heightMode: QuickInputHeightMode;
  readonly manualHeight: number;
  readonly drafts: Readonly<Record<TargetKey, PersistedDraftRecord>>;
  readonly queues: Readonly<Record<TargetKey, readonly PersistedQueueItem[]>>;
  readonly history: readonly HistoryEntry[];
}

// ---------------------------------------------------------------------------
// Host Integration Descriptors & Injectable Host Contract
// ---------------------------------------------------------------------------

export interface QuickInputCommandDescriptor {
  readonly id: string;
  readonly title: string;
  readonly group: "Pane" | "View" | "Edit";
  readonly mac?: readonly string[];
  readonly other?: readonly string[];
  readonly palette: boolean;
  readonly keywords?: string;
  readonly enabled: () => boolean;
  readonly run: () => void;
}

export interface QuickInputStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export type QuickInputTimerId = ReturnType<typeof setTimeout>;

export interface QuickInputTimerApi {
  setTimeout(callback: () => void, ms: number): QuickInputTimerId;
  clearTimeout(id: QuickInputTimerId): void;
}

export interface DeliveryTargetRequest {
  readonly paneId: number;
  readonly targetKey: TargetKey;
  readonly location: PaneLocation;
  readonly serverGeneration: number;
  readonly contextGeneration: string;
}

export interface DeliveryOptions {
  /** Use bracketed paste when supported by the target terminal. */
  readonly useBracketedPaste: boolean;
  /** Send Enter after pasting/writing text (honoring `preEnterDelayMs`). */
  readonly appendReturn: boolean;
  /** Settle delay (ms) between text write and Enter to avoid TUI paste-burst suppression. */
  readonly preEnterDelayMs: number;
  readonly source: "manual" | "queue-manual" | "queue-auto";
  readonly queueItemId?: string;
}

export type DeliveryResult =
  | { readonly ok: true; readonly deliveredAt: number; readonly bracketed: boolean }
  | { readonly ok: false; readonly reason: GuardReason | "transport-error" | "aborted"; readonly message: string };

/** P1 extensibility payload for pasted images/files (local temp path or remote upload). */
export interface QuickInputAttachmentPayload {
  readonly paneId: number;
  readonly targetKey: TargetKey;
  readonly uris: readonly string[];
  readonly files: readonly {
    readonly name: string;
    readonly type: string;
    readonly size: number;
    readonly file?: File | null;
  }[];
}

/**
 * Injectable host boundary for Quick Input.
 * All Nex/NSH runtime side effects are injected through this interface so core logic
 * and UI remain independently testable without modifying shared host files.
 */
export interface QuickInputHost {
  getFocusedPane(): PaneSnapshot | null;
  getPane(paneId: number): PaneSnapshot | null;
  listPanes(): readonly PaneSnapshot[];
  /** Subscribe to pane/tab/focus/connection state changes. Returns unsubscribe cleanup. */
  subscribePaneChanges(listener: () => void): () => void;
  /** Subscribe to normalized agent lifecycle events. Returns unsubscribe cleanup. */
  subscribeAgentEvents(listener: (event: AgentLifecycleEvent) => void): () => void;
  /**
   * Interactive PTY text delivery (bracketed paste + Enter).
   * Must re-verify target identity, connection readiness, and generations before writing.
   * Must NEVER route through non-interactive `runPaneCommand` (`ExecPane`).
   */
  deliverText(
    target: DeliveryTargetRequest,
    payload: string,
    options: DeliveryOptions,
  ): Promise<DeliveryResult>;
  /** Optional dedicated password/no-echo probe supplementing `PaneSnapshot.isPasswordInput`. */
  isPasswordInput?(paneId: number): boolean;
  /** Optional foreground agent liveness check before auto-delivering a queued item. */
  verifyAgentForeground?(paneId: number, expectedAgentId: string | null): Promise<boolean>;
  /** Optional hook to acknowledge terminal agent `Done`/`Error` state after delivery. */
  acknowledgeAgentState?(paneId: number): void;
  /** Restore keyboard focus back to the terminal pane (or current focused pane if null). */
  restoreTerminalFocus(paneId: number | null): void;
  /** Notify host when Quick Input gains/loses keyboard focus (e.g. `panesCovered` & Edit menu). */
  onFocusChange?(focused: boolean): void;
  readonly storage: QuickInputStorage;
  /** Optional clock override (defaults to `Date.now`). */
  now?(): number;
  /** Optional timer overrides for deterministic tests. */
  readonly timers?: QuickInputTimerApi;
  /** Optional ID generator override for deterministic tests. */
  createId?(): string;
  /** Optional P1 hook: handle pasted images/files and return text/path to insert into draft. */
  onAttachmentPaste?(payload: QuickInputAttachmentPayload): Promise<string | null>;
  /** Optional P1 hook: import an external editor draft ($EDITOR / draft bridge). */
  importExternalDraft?(paneId: number): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Controller Interface (NSH Signal-Backed)
// ---------------------------------------------------------------------------

export interface QuickInputOpenOptions {
  /** Focus the composer input on open (default `true`; auto-open on agent events passes `false`). */
  readonly focus?: boolean;
  /** Explicit pane ID to target instead of the currently focused pane. */
  readonly paneId?: number;
}

export interface QuickInputCloseOptions {
  /** Restore keyboard focus back to the terminal pane (default `true`). */
  readonly restoreFocus?: boolean;
  /** Keep unsent draft text (default `true`). */
  readonly preserveDraft?: boolean;
  /** True for automatic post-send/post-enqueue close (suppressed when Global Pin is active). */
  readonly automatic?: boolean;
}

export interface QuickInputController {
  // Reactive state accessors (NSH signals/computeds)
  readonly enabled: Accessor<boolean>;
  readonly visible: Accessor<boolean>;
  readonly pinned: Accessor<boolean>;
  readonly focused: Accessor<boolean>;
  readonly heightMode: Accessor<QuickInputHeightMode>;
  readonly manualHeight: Accessor<number>;
  readonly activePane: Accessor<PaneSnapshot | null>;
  readonly activeTargetKey: Accessor<TargetKey | null>;
  readonly draftText: Accessor<string>;
  readonly editingQueueItemId: Accessor<string | null>;
  readonly activeQueue: Accessor<readonly QueueItem[]>;
  readonly allQueues: Accessor<Readonly<Record<TargetKey, readonly QueueItem[]>>>;
  readonly queueExpanded: Accessor<boolean>;
  readonly historyOpen: Accessor<boolean>;
  readonly historyQuery: Accessor<string>;
  readonly historyInsertionMode: Accessor<QuickInputHistoryInsertionMode>;
  readonly historyScope: Accessor<QuickInputHistoryScope>;
  readonly historyShareByDirectory: Accessor<boolean>;
  readonly historyResults: Accessor<readonly HistorySearchMatch[]>;
  readonly historyCursor: Accessor<number>;
  readonly guardState: Accessor<DeliveryGuardState>;
  readonly notice: Accessor<QuickInputNotice | null>;
  readonly autoDeliveryEnabled: Accessor<boolean>;
  readonly dispatchingTargetKey: Accessor<TargetKey | null>;
  readonly storageError: Accessor<string | null>;
  readonly config: Accessor<Readonly<QuickInputConfig>>;

  // Lifecycle (disable/dispose clean up all listeners, timers, and in-flight async tasks)
  enable(): Promise<void>;
  disable(): void;
  dispose(): void;

  // Presentation & focus
  open(opts?: QuickInputOpenOptions): void;
  close(opts?: QuickInputCloseOptions): void;
  toggle(): void;
  setFocused(focused: boolean): void;
  setPinned(pinned: boolean): void;
  togglePin(): void;

  // Draft editing
  setDraftText(text: string): void;
  insertTextIntoDraft(text: string, range?: SelectionRange): string;

  // Send & FIFO queue operations
  sendNow(): Promise<DeliveryResult>;
  enqueue(): QueueItem | null;
  cancelQueueItem(id: string): boolean;
  startEditQueueItem(id: string): boolean;
  saveEditQueueItem(opts?: { readonly moveToEnd?: boolean }): boolean;
  cancelEditQueueItem(): void;
  reorderQueueItem(fromIndex: number, toIndex: number): boolean;
  moveQueueItem(id: string, direction: QueueMoveDirection): boolean;
  sendQueuedItemNow(id: string): Promise<DeliveryResult>;
  resumeQueue(targetKey?: TargetKey): void;
  pauseQueue(targetKey?: TargetKey): void;
  confirmRestoredQueue(targetKey?: TargetKey): void;
  setQueueExpanded(expanded: boolean): void;
  toggleQueueExpanded(): void;

  // History picker & inline arrow recall
  openHistory(): void;
  closeHistory(): void;
  toggleHistory(): void;
  setHistoryQuery(query: string): void;
  setHistoryInsertionMode(mode: QuickInputHistoryInsertionMode): void;
  setHistoryScope(scope: QuickInputHistoryScope): void;
  cycleHistoryScope(): void;
  setHistoryShareByDirectory(share: boolean): void;
  navigateHistoryPicker(delta: number): void;
  setHistoryCursor(index: number): void;
  applyHistoryEntry(entryId: string, mode?: QuickInputHistoryInsertionMode): boolean;
  browseHistoryArrow(
    direction: HistoryArrowDirection,
    currentDraft: string,
    opts?: HistoryBrowseOptions,
  ): HistoryArrowResult;
  notifyCaretMoved(): void;
  deleteHistoryEntry(id: string): boolean;
  clearHistory(): void;

  // Layout height & config
  setManualHeight(px: number): void;
  resetAutoHeight(): void;
  setAutoDeliveryEnabled(enabled: boolean): void;
  dismissNotice(): void;
  updateConfig(patch: Partial<QuickInputConfig>): void;
  flushPersistence(): Promise<void>;
  getCommandDescriptors(): readonly QuickInputCommandDescriptor[];
}

// ---------------------------------------------------------------------------
// Native UI Component Props
// ---------------------------------------------------------------------------

export interface QuickInputPanelProps {
  readonly controller: QuickInputController;
  readonly testID?: string;
  /** Optional explicit max height cap in points (defaults to viewport-clamped config cap). */
  readonly maxHeight?: number;
  /** Matches host compact pane chrome (`settings().paneStyle === "compact"`). */
  readonly compact?: boolean;
}

export interface QuickInputComposerProps {
  readonly controller: QuickInputController;
  /** Current container width in points for responsive footer layout. */
  readonly containerWidth?: number;
  /** Maximum height in points allowed for auto-grow and manual drag resize. */
  readonly maxHeight: number;
  readonly onResizeHeight?: (height: number) => void;
  readonly onResetHeight?: () => void;
  readonly testID?: string;
}

export interface QuickInputQueueProps {
  readonly controller: QuickInputController;
  readonly items: readonly QueueItem[];
  readonly editingItemId: string | null;
  readonly guardState: DeliveryGuardState;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly testID?: string;
}

export interface QuickInputHistoryProps {
  readonly controller: QuickInputController;
  readonly open: boolean;
  readonly query: string;
  readonly results: readonly HistorySearchMatch[];
  readonly cursor: number;
  readonly insertionMode: QuickInputHistoryInsertionMode;
  readonly scope: QuickInputHistoryScope;
  readonly shareByDirectory: boolean;
  readonly storageError: string | null;
  readonly testID?: string;
}
