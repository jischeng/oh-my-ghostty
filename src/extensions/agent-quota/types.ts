// Public domain types, injectable Host interface, provider contracts, and
// controller lifecycle types for the OMG 1.x Agent Quota extension.
//
// Zero runtime dependencies on host internals (App.tsx, src/nex/, src/state/).
// Structural Remote Runtime compatibility types match nex/remote-runtime's
// PaneTarget / CommandResult without importing unmerged host modules.

export type BuiltInAgentQuotaProviderId = "codex" | "claude" | "antigravity";

/** Extensible provider identifier. Built-ins are codex, claude, antigravity. */
export type AgentQuotaProviderId = BuiltInAgentQuotaProviderId | (string & {});

/** Semantic tone derived strictly from usage thresholds (<70, 70..90, >90). */
export type AgentQuotaTone = "healthy" | "warning" | "danger" | "neutral";

/**
 * Account identity verification confidence:
 * - "verified": confirmed directly by authenticated CLI/API, host-local auth
 *   metadata (~/.claude.json), or live pane startup banner. ONLY "verified"
 *   identities with a normalized email may share cached quota across hosts.
 * - "inferred": passively scraped from logs/desktop storage (e.g. cli.log).
 *   Strictly isolated per host; never participates in cross-host cache sharing.
 * - "unconfirmed": no valid email (transcript-only, model display name, etc.).
 *   Strictly isolated per host; never enters shared account cache.
 */
export type IdentityConfidence = "verified" | "inferred" | "unconfirmed";

/** Provenance of the rendered snapshot (explicitly surfaced in UI). */
export type QuotaProvenance = "live" | "cached" | "mock";

/** Underlying collection mechanism that produced a snapshot. */
export type QuotaSource = "cli" | "local_transcript" | "status_line" | "omg_seed" | "mock";

export type QuotaAvailability =
  | "available"
  | "awaiting_manual_trigger"
  | "claude_status_line_not_enabled"
  | "disconnected"
  | "unavailable"
  | "error";

export type ClaudeStatusLineState = "absent" | "installed" | "foreign" | "unreadable";

export type QuotaWindowKind = "session" | "weekly" | "other";

export type TargetConnectionState = "connected" | "connecting" | "disconnected";

export interface AgentQuotaWindow {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly kind: QuotaWindowKind;
  readonly group?: string;
  readonly isEnabled: boolean;
  /** Canonical used percentage clamped to [0, 100]; undefined when disabled/unknown. */
  readonly usedPercent?: number;
  /** Derived remaining percentage clamped to [0, 100]; undefined when disabled/unknown. */
  readonly remainingPercent?: number;
  readonly tone: AgentQuotaTone;
  /** Positive Unix epoch milliseconds; undefined when unknown or omitted. */
  readonly resetsAt?: number;
}

export interface AgentQuotaCredit {
  readonly label: string;
  readonly value: string;
  readonly detail?: string;
}

export interface AgentQuotaSnapshot {
  readonly provider: AgentQuotaProviderId;
  /** Host slot namespace: "local" or "remote:<hostId>". */
  readonly hostKey: string;
  /** Human-readable remote host label (e.g. "user@dev-box"); omitted on local. */
  readonly hostLabel?: string;
  readonly availability: QuotaAvailability;
  readonly provenance: QuotaProvenance;
  readonly source?: QuotaSource;
  readonly accountEmail?: string;
  /** Normalized lowercase email key (contains "@", zero whitespace); undefined if invalid/unconfirmed. */
  readonly accountId?: string;
  readonly accountDisplayLabel?: string;
  readonly identityConfidence: IdentityConfidence;
  readonly planLabel?: string;
  readonly windows: readonly AgentQuotaWindow[];
  readonly credits?: AgentQuotaCredit;
  /** Read-only count of Codex reset credits. Never consumed automatically. */
  readonly resetCreditsCount?: number;
  /** Timestamp (ms) of the live probe that fetched this snapshot. */
  readonly fetchedAt?: number;
  /** Timestamp (ms) of the last successful snapshot; immutable across failed refreshes. */
  readonly lastSuccessAt?: number;
  /** Timestamp (ms) of the most recent probe attempt (success or failure). */
  readonly lastAttemptAt?: number;
  /** True when snapshot age >= TTL or an active window has rolled past resetsAt. */
  readonly isStale: boolean;
  /** Non-destructive warning from a failed refresh while preserving prior valid windows. */
  readonly refreshError?: string;
  /** Concise sanitized reason when unavailable, disconnected, or errored. */
  readonly reason?: string;
  readonly claudeStatusLineState?: ClaudeStatusLineState;
  readonly connectionState?: TargetConnectionState;
}

// ---------------------------------------------------------------------------
// Structural Remote Runtime Compatibility Types (matches nex/remote-runtime)
// ---------------------------------------------------------------------------

export type RemoteRuntimePaneLocation =
  | "Local"
  | "Unknown"
  | { readonly Ssh: { readonly host: string; readonly session: string } };

export type RemoteRuntimeConnectionState =
  | "Connecting"
  | "Ready"
  | "Reconnecting"
  | "Attention"
  | "SessionGone"
  | "Disconnected"
  | "Unknown";

export interface RemoteRuntimePaneContext {
  readonly location: RemoteRuntimePaneLocation;
  readonly state: RemoteRuntimeConnectionState;
  readonly generation: string;
}

export interface RemoteRuntimePaneTarget {
  readonly pane: number;
  readonly location: Exclude<RemoteRuntimePaneLocation, "Unknown">;
  readonly cwd: string;
  readonly generation: string;
  readonly serverGeneration: number;
}

export interface RemoteRuntimeCommandResult {
  readonly code: number;
  readonly stdout: readonly number[];
  readonly stderr: readonly number[];
}

// ---------------------------------------------------------------------------
// Plugin Target & Injectable Host Interface (Rule 2)
// ---------------------------------------------------------------------------

export type QuotaTarget =
  | {
      readonly kind: "local";
      readonly paneId?: number;
      readonly cwd?: string;
      readonly generation?: string;
      readonly serverGeneration?: number;
    }
  | {
      readonly kind: "remote";
      readonly hostId: string;
      readonly hostLabel?: string;
      readonly sessionId?: string;
      readonly paneId?: number;
      readonly cwd?: string;
      readonly generation?: string;
      readonly serverGeneration?: number;
      readonly connectionState: TargetConnectionState;
    };

export interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunCommandOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface HostFileStat {
  readonly size: number;
  readonly mtimeMs: number;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

export interface HostDirEntry {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

/**
 * Local read-only filesystem adapter for zero-subprocess local probing.
 * Implementations MUST surface symlinks via `lstat`/`readdir` so providers
 * can refuse symlink traversal.
 */
export interface HostFileSystem {
  readFile(
    path: string,
    options?: { readonly offset?: number; readonly maxBytes?: number },
  ): Promise<Uint8Array | null>;
  lstat(path: string): Promise<HostFileStat | null>;
  readdir(path: string): Promise<readonly HostDirEntry[]>;
}

export interface HostEnvironment {
  readonly homeDir?: string;
  readonly cacheDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
}

/** Token-free persistence backend (e.g. NSH Storage or private cache file). */
export interface QuotaStorageAdapter {
  read(): Promise<string | null>;
  write(serialized: string): Promise<void>;
}

/** Injectable clock and timer interface for deterministic testing and teardown. */
export interface QuotaClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface HostAccountHint {
  readonly provider: AgentQuotaProviderId;
  readonly email?: string;
  readonly planLabel?: string;
  readonly confidence?: IdentityConfidence;
}

export interface HostPaneContext {
  readonly target: QuotaTarget;
  readonly activeProvider?: AgentQuotaProviderId | null;
  readonly conversationId?: string | null;
  readonly sessionPath?: string | null;
  readonly readViewportText?: () => Promise<string | null> | string | null;
}

/**
 * All host dependencies injected into the Agent Quota extension.
 * The extension NEVER implements SSH, touches global state, or reads real
 * user credentials directly—all host I/O flows through this contract.
 */
export interface AgentQuotaHost {
  /**
   * Execute a non-interactive argv command scoped strictly to `target`.
   * - Returns `null` if the pane/target changed or became stale.
   * - Rejects/throws on transport error or disconnect.
   * - MUST NEVER fall back to executing a remote command on the local host.
   */
  runCommand(
    target: QuotaTarget,
    argv: readonly string[],
    options?: RunCommandOptions,
  ): Promise<ExecResult | null>;
  readonly fs?: HostFileSystem;
  readonly env?: HostEnvironment;
  readonly storage?: QuotaStorageAdapter;
  readonly clock?: QuotaClock;
  getAccountHints?(target: QuotaTarget): Promise<readonly HostAccountHint[]> | readonly HostAccountHint[];
  getActivePane?(): HostPaneContext | null;
  subscribePaneChange?(listener: (pane: HostPaneContext | null) => void): () => void;
  subscribeWindowFocus?(listener: (focused: boolean) => void): () => void;
}

// ---------------------------------------------------------------------------
// Provider Contracts
// ---------------------------------------------------------------------------

export interface AgentQuotaSettings {
  /** Optional opt-in manual-only gate for providers marked `manualOnlySettingAware` (default false; `agy usage --json` auto-refreshes). */
  readonly antigravityManualQuota: boolean;
  /** Default snapshot freshness TTL in ms (default 15 minutes). */
  readonly cacheTtlMs: number;
  /** Freshness TTL in ms for remote Claude passive probes (default 60s). */
  readonly remoteClaudeTtlMs: number;
  /** Foreground visible+focused periodic check cadence in ms (default 60s). */
  readonly foregroundTickMs: number;
  /** Base cooldown/backoff in ms after a failed auto probe (default 60s). */
  readonly failureBaseBackoffMs: number;
  /** Maximum exponential backoff cap in ms (default 15 minutes). */
  readonly failureMaxBackoffMs: number;
}

export interface ProviderProbeContext {
  readonly target: QuotaTarget;
  readonly host: AgentQuotaHost;
  readonly manual: boolean;
  readonly nowMs: number;
  readonly signal: AbortSignal;
  readonly settings: AgentQuotaSettings;
  readonly conversationId?: string | null;
  readonly sessionPath?: string | null;
}

export interface ProviderPassiveContext {
  readonly target: QuotaTarget;
  readonly host: AgentQuotaHost;
  readonly nowMs: number;
  readonly signal?: AbortSignal;
}

export interface PassiveIdentityResult {
  readonly email?: string;
  readonly accountId?: string;
  readonly planLabel?: string;
  readonly confidence: IdentityConfidence;
}

/** An explicit sign-out invalidates reports. A transport failure does not. */
export type AccountObservation =
  | { readonly state: "signed-out" | "unknown" }
  | { readonly state: "verified"; readonly accountId: string };

export interface ProviderProbeResult {
  readonly invalidateAccount?: boolean;
  readonly availability: QuotaAvailability;
  readonly source?: QuotaSource;
  readonly provenance?: QuotaProvenance;
  readonly accountEmail?: string;
  readonly accountId?: string;
  readonly accountDisplayLabel?: string;
  readonly identityConfidence?: IdentityConfidence;
  readonly planLabel?: string;
  readonly windows?: readonly AgentQuotaWindow[];
  readonly credits?: AgentQuotaCredit;
  readonly resetCreditsCount?: number;
  readonly lastSuccessAt?: number;
  readonly reason?: string;
  readonly claudeStatusLineState?: ClaudeStatusLineState;
  /** Explicitly signals remote transport disconnect so store never falls back local. */
  readonly disconnected?: boolean;
}

export interface QuotaBannerObservation {
  readonly provider: AgentQuotaProviderId;
  readonly email?: string;
  readonly accountId?: string;
  readonly planLabel?: string;
  readonly confidence?: IdentityConfidence;
}

export interface QuotaProvider {
  readonly id: AgentQuotaProviderId;
  readonly displayName: string;
  readonly defaultTtlMs: number;
  readonly remoteTtlMs?: number;
  /** True for strictly passive zero-process local file probes (Claude). */
  readonly localPassiveReadOnly?: boolean;
  /** True when auto-probes should yield awaiting_manual_trigger under antigravityManualQuota. */
  readonly manualOnlySettingAware?: boolean;
  /** Cheap account-only check, with no quota or transcript lookup. */
  checkAccount?(ctx: ProviderProbeContext): Promise<AccountObservation>;
  /** Reports written by the CLI can change independently of the normal TTL. */
  readonly inspectReport?: boolean;
  probe(ctx: ProviderProbeContext): Promise<ProviderProbeResult>;
  resolvePassiveIdentity?(ctx: ProviderPassiveContext): Promise<PassiveIdentityResult | null>;
  parseViewportBanner?(text: string): QuotaBannerObservation | null;
}

export interface QuotaProviderRegistry {
  get(id: AgentQuotaProviderId): QuotaProvider | undefined;
  list(): readonly QuotaProvider[];
  ids(): readonly AgentQuotaProviderId[];
  has(id: AgentQuotaProviderId): boolean;
  register(provider: QuotaProvider): void;
  unregister(id: AgentQuotaProviderId): boolean;
}

// ---------------------------------------------------------------------------
// Strictly Token-Free Persisted Cache Schema (v1)
// ---------------------------------------------------------------------------

export interface PersistedQuotaSnapshot {
  readonly provider: AgentQuotaProviderId;
  readonly source?: QuotaSource;
  readonly planLabel?: string;
  readonly accountEmail?: string;
  readonly accountDisplayLabel?: string;
  readonly accountId?: string;
  readonly identityConfidence: IdentityConfidence;
  readonly windows: readonly AgentQuotaWindow[];
  readonly credits?: AgentQuotaCredit;
  readonly resetCreditsCount?: number;
  readonly lastSuccessAt: number;
}

export interface PersistedAttemptRecord {
  readonly timestamp: number;
  readonly ok: boolean;
}

export interface PersistedQuotaCacheV1 {
  readonly version: 1;
  readonly slots: Record<string, PersistedQuotaSnapshot>;
  readonly hostAccounts: Record<string, string>;
  readonly accountReports: Record<string, PersistedQuotaSnapshot>;
  readonly accountPlans: Record<string, string>;
  readonly lastAttempts: Record<string, PersistedAttemptRecord>;
}

// ---------------------------------------------------------------------------
// Store & Controller Lifecycle Contract (Rules 3, 4, 5)
// ---------------------------------------------------------------------------

export interface InspectOptions {
  readonly conversationId?: string | null;
  readonly sessionPath?: string | null;
  readonly force?: boolean;
}

export interface RefreshAllOptions {
  readonly includeManualOnly?: boolean;
}

export interface AgentQuotaViewState {
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly focused: boolean;
  readonly target: QuotaTarget;
  readonly activeProvider: AgentQuotaProviderId | null;
  readonly snapshots: Readonly<Record<string, AgentQuotaSnapshot>>;
  readonly orderedSnapshots: readonly AgentQuotaSnapshot[];
  readonly refreshingProviders: ReadonlySet<string>;
  readonly settings: AgentQuotaSettings;
}

export interface AgentQuotaControllerOptions {
  readonly host: AgentQuotaHost;
  readonly providers?: readonly QuotaProvider[];
  readonly settings?: Partial<AgentQuotaSettings>;
  /** Defaults to false so callers explicitly opt into enable() lifecycle. */
  readonly initialEnabled?: boolean;
  readonly initialVisible?: boolean;
  readonly initialFocused?: boolean;
  readonly initialTarget?: QuotaTarget;
}

export interface AgentQuotaController {
  isEnabled(): boolean;
  isDisposed(): boolean;
  /** Idempotent: attaches host listeners, loads cache if needed, arms foreground tick when visible+focused. */
  enable(): void;
  /** Idempotent: tears down ALL listeners/timers/intervals and aborts/invalidates ALL in-flight tasks. */
  disable(): void;
  /** Permanent teardown: calls disable(), clears all state subscribers, renders subsequent calls safe no-ops. */
  dispose(): void;
  setVisible(visible: boolean): void;
  setWindowFocused(focused: boolean): void;
  setTarget(target: QuotaTarget, paneContext?: Partial<Omit<HostPaneContext, "target">>): void;
  setSettings(patch: Partial<AgentQuotaSettings>): void;
  /** Explicitly hydrate persisted token-free cache from host.storage. */
  hydrateFromStorage(): Promise<void>;
  /** Automatic inspect obeying TTL, backoff, host isolation, cross-host verified sharing, and manual-only guards. */
  inspect(
    provider: AgentQuotaProviderId,
    target?: QuotaTarget,
    options?: InspectOptions,
  ): Promise<AgentQuotaSnapshot>;
  inspectAll(target?: QuotaTarget): Promise<Record<string, AgentQuotaSnapshot>>;
  /** Explicit manual refresh bypassing TTL, backoff, and antigravityManualQuota. */
  refresh(
    provider: AgentQuotaProviderId,
    target?: QuotaTarget,
    options?: Omit<InspectOptions, "force">,
  ): Promise<AgentQuotaSnapshot>;
  refreshAll(
    target?: QuotaTarget,
    options?: RefreshAllOptions,
  ): Promise<Record<string, AgentQuotaSnapshot>>;
  /** Passive terminal viewport banner ingestion (e.g. Antigravity email + plan upgrades/downgrades). */
  observeViewportText(text: string, target?: QuotaTarget): boolean;
  getSnapshot(provider: AgentQuotaProviderId, target?: QuotaTarget): AgentQuotaSnapshot;
  isRefreshing(provider: AgentQuotaProviderId, target?: QuotaTarget): boolean;
  getState(): AgentQuotaViewState;
  subscribe(listener: (state: AgentQuotaViewState) => void): () => void;
  getProviderRegistry(): QuotaProviderRegistry;
}
