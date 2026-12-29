// Public types, 4-slot title model, strict local/remote scope contracts,
// configuration schemas, and injectable Host interfaces for OMG 1.x AI Rename.
//
// Core invariants:
// 1. Local vs remote session scopes are strictly isolated: identical
//    (agent, conversationId) on local vs remote:hostA vs remote:hostB produce
//    distinct canonical keys; unknown/disconnected scopes never bind.
// 2. The 4 title slots (manual user name, AI display title, agent native title,
//    terminal program title) are strictly separated.
// 3. External AI requests require explicit privacy opt-in (`allowExternalRequests`)
//    and an enabled provider route. API keys live only in `SecretStoreHost`.

import type { Activity, Model, PaneEvent, PaneInfo, TabInfo } from "../../nex/types";

// ---------------------------------------------------------------------------
// 1. Agent Identity & Strict Local / Remote Session Scope Isolation
// ---------------------------------------------------------------------------

export const KNOWN_AGENT_KINDS = [
  "claude",
  "codex",
  "pi",
  "omp",
  "opencode",
  "hermes",
  "antigravity",
  "gemini",
  "cursor",
  "amp",
] as const;

export type KnownAgentKind = (typeof KNOWN_AGENT_KINDS)[number];
export type AgentKind = KnownAgentKind | (string & {});

export const MAX_CONVERSATION_ID_BYTES = 128;
export const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
export const AGENT_KIND_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Execution scope of a pane or agent session. `unknown` / disconnected scopes
 * must never bind or cross-read local/remote caches. */
export type SessionScope =
  | { readonly kind: "local" }
  | { readonly kind: "remote"; readonly host: string }
  | { readonly kind: "unknown"; readonly reason?: string };

/** A confirmed, safe execution scope eligible for binding and caching. */
export type VerifiedSessionScope =
  | { readonly kind: "local" }
  | { readonly kind: "remote"; readonly host: string };

/** Canonical key identifying one agent conversation inside one verified scope. */
export interface AgentConversationKey {
  readonly scope: VerifiedSessionScope;
  readonly agent: AgentKind;
  readonly conversationId: string;
}

const KNOWN_AGENT_SET: ReadonlySet<string> = new Set(KNOWN_AGENT_KINDS);

export function isKnownAgentKind(value: unknown): value is KnownAgentKind {
  return typeof value === "string" && KNOWN_AGENT_SET.has(value);
}

export function isValidAgentKind(value: unknown): value is AgentKind {
  return typeof value === "string" && AGENT_KIND_PATTERN.test(value);
}

/** Validates an agent conversation ID: non-empty, <= 128 UTF-8 bytes,
 * ASCII `[A-Za-z0-9._-]+` only (matches OMG legacy contract). */
export function isValidConversationId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (!CONVERSATION_ID_PATTERN.test(value)) return false;
  // Pattern is strictly 7-bit ASCII, so UTF-8 byte length equals string length.
  return value.length <= MAX_CONVERSATION_ID_BYTES;
}

/** Trims and validates a remote host identifier; rejects empty, whitespace, or
 * control characters. */
export function normalizeScopeHost(host: unknown): string | null {
  if (typeof host !== "string") return null;
  const trimmed = host.trim();
  if (trimmed.length === 0 || trimmed.length > 255) return null;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  return trimmed;
}

/** Type guard confirming a scope is either `local` or a valid `remote` host
 * (never `unknown`, missing, or blank remote host). */
export function isVerifiedScope(scope: SessionScope | null | undefined): scope is VerifiedSessionScope {
  if (!scope || typeof scope !== "object") return false;
  if (scope.kind === "local") return true;
  if (scope.kind === "remote") return normalizeScopeHost(scope.host) !== null;
  return false;
}

export function normalizeVerifiedScope(scope: SessionScope | null | undefined): VerifiedSessionScope | null {
  if (!scope || typeof scope !== "object") return null;
  if (scope.kind === "local") return { kind: "local" };
  if (scope.kind === "remote") {
    const host = normalizeScopeHost(scope.host);
    return host ? { kind: "remote", host } : null;
  }
  return null;
}

export function sameSessionScope(a: SessionScope | null | undefined, b: SessionScope | null | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "local") return true;
  if (a.kind === "remote" && b.kind === "remote") {
    return normalizeScopeHost(a.host) === normalizeScopeHost(b.host);
  }
  if (a.kind === "unknown" && b.kind === "unknown") {
    return (a.reason ?? "") === (b.reason ?? "");
  }
  return false;
}

/** Stable string representation of a verified scope: `"local"` or `"remote:<host>"`. */
export function serializeScopeKey(scope: VerifiedSessionScope): string {
  if (scope.kind === "local") return "local";
  const host = normalizeScopeHost(scope.host);
  if (!host) {
    throw new Error("Invalid remote scope host");
  }
  return `remote:${host}`;
}

export function parseScopeKey(raw: string): VerifiedSessionScope | null {
  if (raw === "local") return { kind: "local" };
  if (raw.startsWith("remote:")) {
    const host = normalizeScopeHost(raw.slice("remote:".length));
    return host ? { kind: "remote", host } : null;
  }
  return null;
}

/** Builds a validated, normalized `AgentConversationKey`, or `null` if the
 * scope is unverified (`unknown`/blank host) or agent/conversationId is invalid. */
export function makeConversationKey(
  scope: SessionScope | null | undefined,
  agent: unknown,
  conversationId: unknown,
): AgentConversationKey | null {
  const verified = normalizeVerifiedScope(scope);
  if (!verified) return null;
  if (typeof agent !== "string") return null;
  const normalizedAgent = agent.trim().toLowerCase();
  if (!isValidAgentKind(normalizedAgent)) return null;
  if (!isValidConversationId(conversationId)) return null;
  return {
    scope: verified,
    agent: normalizedAgent,
    conversationId,
  };
}

/** Canonical storage/flight key `${scopeKey}::${agent}::${conversationId}`.
 * Because `agent` and `conversationId` never contain `:`, this serialization
 * is unambiguous and reversible even when a remote host contains `::` (IPv6). */
export function serializeConversationKey(key: AgentConversationKey): string {
  const normalized = makeConversationKey(key.scope, key.agent, key.conversationId);
  if (!normalized) {
    throw new Error("Invalid AgentConversationKey");
  }
  return `${serializeScopeKey(normalized.scope)}::${normalized.agent}::${normalized.conversationId}`;
}

/** Parses a canonical `${scopeKey}::${agent}::${conversationId}` key back into
 * its validated parts, or returns `null` if malformed. */
export function parseConversationKey(canonical: string): AgentConversationKey | null {
  if (typeof canonical !== "string" || canonical.length === 0) return null;
  const lastSep = canonical.lastIndexOf("::");
  if (lastSep <= 0) return null;
  const conversationId = canonical.slice(lastSep + 2);
  const beforeConv = canonical.slice(0, lastSep);
  const prevSep = beforeConv.lastIndexOf("::");
  if (prevSep <= 0) return null;
  const agent = beforeConv.slice(prevSep + 2);
  const rawScope = beforeConv.slice(0, prevSep);
  const scope = parseScopeKey(rawScope);
  return makeConversationKey(scope, agent, conversationId);
}

// ---------------------------------------------------------------------------
// 2. Strict 4-Slot Title Model
// ---------------------------------------------------------------------------

/** Background naming mode:
 * - `"off"`: background naming disabled (explicit manual auto-rename still displays).
 * - `"native"`: display agent native titles only (hides background AI/prompt titles).
 * - `"generate"`: display native titles, or generate concise AI title / local fallback when missing. */
export type TitleNamingMode = "off" | "native" | "generate";

/** User-facing title language preference. */
export type TitleLanguage = "auto" | "zh-CN" | "en";

/** Concrete output language passed to prompt builders and model requests. */
export type ResolvedTitleLanguage = "zh-CN" | "en";

/** Sources persisted in the conversation title store (Slot 2 & Slot 3). */
export type StoredTitleSource = "native" | "generated" | "prompt";

/** All possible title provenance sources across the 4 slots + fallback chain. */
export type TitleSource = "manual" | StoredTitleSource | "terminal" | "fallback";

/** Monotonic rank for store writes: `prompt (0) < generated (1) < native (2)`. */
export const STORED_TITLE_SOURCE_RANK: Readonly<Record<StoredTitleSource, number>> = {
  prompt: 0,
  generated: 1,
  native: 2,
};

/** Explicit snapshot of the 4 strictly isolated title slots for a pane/tab. */
export interface TitleSlots {
  /** Slot 1: User-entered manual title (tab or pane override). Always wins and locks auto-rename. */
  manualTitle: string | null;
  /** True when Slot 1 is manually locked against background updates. */
  manualLocked: boolean;
  /** Slot 2: AI display title record (`generated` or `prompt`) managed by the title store. */
  aiTitle: StoredTitleRecord | null;
  /** Slot 3: Agent native session title (`native`) + whether explicitly renamed by CLI user (`/rename`). */
  agentNativeTitle: string | null;
  agentNativeUserRenamed?: boolean;
  /** Slot 4: Terminal program title (OSC 0/2), foreground program name, and cwd. */
  terminalTitle: string;
  program: string;
  cwd: string;
}

/** Input material extracted from an agent session / transcript / status protocol. */
export interface ConversationTitleSeed {
  /** Opening user prompt from the agent transcript/history. */
  firstPrompt?: string | null;
  /** Agent-provided native session title (e.g. Claude `custom-title`/`ai-title`, Codex `thread_name`, OSC 7501 title). */
  nativeTitle?: string | null;
  /** True when the user explicitly renamed the session inside the agent CLI (e.g. Claude `/rename`). */
  isUserRenamed?: boolean;
  /** Provenance of `nativeTitle` (`program_status` isolates hash from volatile terminal scrollback). */
  nativeTitleSource?: "transcript" | "program_status" | "terminal";
  /** Optional live agent status message (e.g. OSC 7501 `msg`). */
  statusMessage?: string | null;
  /** Optional terminal scrollback/screen excerpt used only when no authoritative prompt/status exists. */
  terminalExcerpt?: string | null;
  /** Working directory associated with the session (basename only is sent to external models). */
  cwd?: string | null;
}

/** Persisted record in the conversation title store (keyed by scope + agent + conversationId). */
export interface StoredTitleRecord {
  /** Canonical serialized key `${scopeKey}::${agent}::${conversationId}`. */
  key: string;
  scope: VerifiedSessionScope;
  agent: AgentKind;
  conversationId: string;
  title: string;
  source: StoredTitleSource;
  /** Normalized native title superseded when `alwaysUseAI` rewrote an auto-native title. */
  supersededNativeTitle?: string | null;
  /** True when explicitly requested by user manual Auto-Rename (stays visible in `off`/`native` modes). */
  isUserRequested?: boolean;
  /** Optional hash of the input context used to deduplicate unchanged turns. */
  contextHash?: string | null;
  /** Unix epoch milliseconds of the last update. */
  updatedAt: number;
}

/** Versioned persistence archive format for the title store. */
export interface TitleStoreArchive {
  version: number;
  records: StoredTitleRecord[];
}

/** Output of the 4-slot title precedence resolver. */
export interface ResolvedTitle {
  /** Primary display title. */
  title: string;
  /** Secondary muted subtitle (e.g. `~/project`, `host › ~/project`, or program). */
  subtitle: string;
  /** Provenance slot/layer that produced `title`. */
  source: TitleSource;
  /** True when `title` is a meaningful conversation/manual name rather than a path/process fallback. */
  isNamed: boolean;
  /** Pane that supplied the title (focused pane or split-tab sibling). */
  sourcePaneId: number | null;
  /** Scope of the source pane when known. */
  scope?: SessionScope;
  /** Canonical conversation key when resolved from the store. */
  conversationKey?: string | null;
}

export type TitleChangeReason =
  | "auto_generated"
  | "native_updated"
  | "prompt_fallback"
  | "manual_regenerate"
  | "manual_locked"
  | "restored_auto"
  | "mode_changed"
  | "config_changed"
  | "cleared";

/** Event emitted whenever the effective AI/display title changes for a tab, pane, or conversation. */
export interface TitleChangeNotification {
  tabId?: number | null;
  paneId?: number | null;
  conversationKey?: string | null;
  previousTitle?: string | null;
  nextTitle: string | null;
  source: TitleSource | null;
  reason: TitleChangeReason;
}

// ---------------------------------------------------------------------------
// 3. AI Provider, Config & Legacy OMG / Rex Compatibility Types
// ---------------------------------------------------------------------------

export type AiProviderKind = "openai" | "anthropic";

export interface AiModelConfig {
  id: string;
  label?: string;
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
}

export interface AiProviderConfig {
  id: string;
  name: string;
  kind: AiProviderKind;
  baseURL: string;
  enabled: boolean;
  models: AiModelConfig[];
}

export interface AiTitleRoute {
  kind: "provider";
  providerId: string;
  model: string;
}

/** Full AI Rename extension configuration (persisted WITHOUT API keys). */
export interface AiRenameConfig {
  /** Master extension toggle; disabling cleanly stops all timers/listeners/requests. Default: `true`. */
  enabled: boolean;
  /** Naming mode: `off` | `native` | `generate`. Default: `"generate"`. */
  mode: TitleNamingMode;
  /** When `true` in `"generate"` mode, rewrite auto-native titles with AI (CLI `/rename` still wins). Default: `false`. */
  alwaysUseAI: boolean;
  /** Preferred output language (`auto` | `zh-CN` | `en`). Default: `"auto"`. */
  language: TitleLanguage;
  /** Maximum title display width in columns (CJK=2, ASCII=1). Default: `36`, clamped `12..80`. */
  maxWidth: number;
  /** Optional custom instruction safely appended to the prompt. Default: `""`. */
  customPrompt: string;
  /** Explicit privacy opt-in gate required before sending redacted context externally. Default: `false`. */
  allowExternalRequests: boolean;
  /** Configured providers (API keys are NEVER stored in config JSON; stored in `SecretStoreHost`). */
  providers: AiProviderConfig[];
  /** Active provider + model route for AI title generation (`null` until selected). */
  route: AiTitleRoute | null;
  /** HTTP request timeout in ms. Default: `15_000`. */
  requestTimeoutMs: number;
  /** Cooldown in ms after settled/failed background attempt. Default: `600_000` (10 min). */
  settleIntervalMs: number;
  /** Retry attempts waiting for agent native title before invoking LLM/prompt fallback. Default: `2`. */
  nativeGraceAttempts: number;
  /** Backoff delays in ms for `.working` polling. Default: `[1000, 2000, 4000, 8000, 16000]`. */
  retryDelaysMs: readonly number[];
  /** Trailing debounce in ms after `.done` activity events. Default: `1500`. */
  debounceDoneMs: number;
  /** Trailing debounce in ms after `.working` activity events. Default: `3000`. */
  debounceWorkingMs: number;
  /** Max concurrent outbound AI requests. Default: `2`. */
  maxInFlight: number;
  /** Max queued AI requests before shedding background work. Default: `64`. */
  maxQueueDepth: number;
  /** Consecutive transient failures before tripping circuit breaker. Default: `3`. */
  breakerFailures: number;
  /** Circuit breaker open duration in ms. Default: `300_000` (5 min). */
  breakerPauseMs: number;
  /** Default `max_tokens` / `max_completion_tokens` sent to model APIs. Default: `1024`. */
  maxOutputTokens: number;
}

/** Resolved active endpoint ready for HTTP dispatch (API key loaded from `SecretStoreHost`). */
export interface ResolvedEndpointConfig {
  providerId: string;
  providerName: string;
  kind: AiProviderKind;
  baseURL: string;
  model: string;
  apiKey: string;
  maxOutputTokens: number;
}

/** Read-only shape of legacy OMG 0.x `settings.json` fields relevant to AI Rename. */
export interface LegacyOmgSettingsInput {
  general?: {
    language?: string | null;
  } | null;
  agents?: {
    sessionTitle?: {
      mode?: string | null;
      alwaysUseAI?: boolean | null;
    } | null;
  } | null;
  ai?: {
    providers?: readonly {
      id?: string | null;
      name?: string | null;
      kind?: string | null;
      protocol?: string | null;
      baseURL?: string | null;
      baseUrl?: string | null;
      enabled?: boolean | null;
      apiKey?: string | null;
      models?: readonly (
        | string
        | {
            id?: string | null;
            label?: string | null;
            contextWindow?: number | string | null;
            maxOutputTokens?: number | string | null;
          }
      )[] | null;
    }[] | null;
    routes?: {
      title?: {
        kind?: string | null;
        provider?: string | null;
        providerId?: string | null;
        agent?: string | null;
        model?: string | null;
      } | null;
    } | null;
    endpoint?: {
      protocol?: string | null;
      kind?: string | null;
      baseURL?: string | null;
      baseUrl?: string | null;
      model?: string | null;
      apiKey?: string | null;
    } | null;
  } | null;
}

/** Read-only shape of legacy `rex-ai-rename` `ai-rename.json` / `ai.json` config objects. */
export interface LegacyRexConfigInput {
  enabled?: boolean | null;
  auto_rename?: boolean | null;
  auto_rename_session?: boolean | null;
  language?: string | null;
  max_width?: number | null;
  custom_prompt?: string | null;
  max_in_flight?: number | null;
  max_queue?: number | null;
  debounce_done?: number | null;
  debounce_working?: number | null;
  settle_cooldown?: number | null;
  breaker_failures?: number | null;
  breaker_pause?: number | null;
  max_output_tokens?: number | string | null;
  sync_timeout?: number | null;
  async_timeout?: number | null;
  /** Optional structured `ai.json` route shapes. */
  title?: LegacyRexEndpointInput | null;
  ai_title?: LegacyRexEndpointInput | null;
  title_routes?: readonly LegacyRexEndpointInput[] | null;
  routes?: {
    title?: LegacyRexEndpointInput | null;
    ai_title?: LegacyRexEndpointInput | null;
  } | null;
  /** Optional flat endpoint fields from `ai.json`. */
  kind?: string | null;
  protocol?: string | null;
  name?: string | null;
  base_url?: string | null;
  baseURL?: string | null;
  model?: string | null;
  apiKey?: string | null;
  api_key?: string | null;
}

export interface LegacyRexEndpointInput {
  id?: string | null;
  name?: string | null;
  kind?: string | null;
  protocol?: string | null;
  base_url?: string | null;
  baseURL?: string | null;
  model?: string | null;
  enabled?: boolean | null;
  max_output_tokens?: number | string | null;
  maxOutputTokens?: number | string | null;
  apiKey?: string | null;
  api_key?: string | null;
}

export interface LegacyImportResult {
  patch: Partial<AiRenameConfig>;
  warnings: string[];
  importedProviderIds: string[];
}

// ---------------------------------------------------------------------------
// 4. Injectable Host Interfaces
// ---------------------------------------------------------------------------

export interface WorkspaceToast {
  kind: "info" | "success" | "error" | "warning";
  title: string;
  body?: string;
  paneId?: number;
}

/** Read-only Nex workspace model, terminal event, and optional text/toast bridge. */
export interface WorkspaceHost {
  getModel(): Model;
  getPane(paneId: number): PaneInfo | undefined;
  getTab(tabId: number): { sessionId: number; tab: TabInfo } | undefined;
  getTabOfPane(paneId: number): { sessionId: number; tab: TabInfo } | undefined;
  getFocusedPaneId(): number | null;
  subscribeModel(listener: (model: Model) => void): () => void;
  subscribePaneEvents(listener: (event: PaneEvent) => void): () => void;
  /** Optional terminal scrollback/screen text reader (e.g. `Nex.paneText`). */
  getPaneText?(paneId: number): string | null;
  /** Optional user-facing toast/notice sink. */
  notify?(toast: WorkspaceToast): void;
}

/** Injectable 4-slot host adapter keeping Slot 1 (manual user title) strictly
 * isolated from Slot 2 (AI display title). */
export interface TitleSlotHost {
  /** Reads Slot 1 manual override for a tab (`null` if unnamed by user). */
  getTabManualTitle(tabId: number): string | null;
  /** Reads Slot 1 manual override for a pane (`null` if unnamed by user). */
  getPaneManualTitle(paneId: number): string | null;
  /** Returns whether the pane has an explicit user-set manual title lock. */
  hasPaneManualTitle?(paneId: number): boolean;
  /** Sets or clears Slot 1 tab manual title (ONLY on explicit user rename / restore-auto). */
  setTabManualTitle(tabId: number, title: string | null): Promise<void> | void;
  /** Sets or clears Slot 1 pane manual title. */
  setPaneManualTitle(paneId: number, title: string | null): Promise<void> | void;
  /** Focus-ordered pane IDs for a tab (focused pane first) for split-tab fallback & multi-pane rename. */
  getFocusOrderedPaneIds?(tabId: number): number[];
  /** Optional manual-lock read/write for single-slot host adapters. */
  isTabManualLocked?(tabId: number): boolean;
  setTabManualLocked?(tabId: number, locked: boolean): Promise<void> | void;
  /** Notifies host chrome/tabs when Slot 2 / effective display title changes (never overwrites Slot 1). */
  onDisplayTitleChanged?(notification: TitleChangeNotification): void;
}

/** Live binding between a workspace pane and a coding agent conversation. */
export interface PaneAgentBinding {
  paneId: number;
  tabId: number | null;
  sessionId: number | null;
  scope: SessionScope;
  agent: AgentKind | null;
  conversationId: string | null;
  activity: Activity;
  /** True when the pane/session was restored from disk/snapshot. */
  restored?: boolean;
  /** Optional live OSC 7501 / program status title and message. */
  programStatusTitle?: string | null;
  programStatusMessage?: string | null;
}

/** Injectable host bridge for agent session discovery and transcript/status seed lookup. */
export interface AgentSessionHost {
  /** Resolves the current agent binding and verified scope for a pane (`null` for plain shells). */
  resolvePaneBinding(paneId: number): PaneAgentBinding | null;
  /** Optional subscription invoked whenever a pane's agent binding or scope changes. */
  subscribeBindings?(listener: (paneId: number) => void): () => void;
  /** Fetches the conversation title seed for a verified `(scope, agent, conversationId)` key. */
  fetchTitleSeed(
    key: AgentConversationKey,
    options?: { paneId?: number; signal?: AbortSignal },
  ): Promise<ConversationTitleSeed | null>;
}

/** Request payload handed to `ModelTitleGenerator`. */
export interface TitleGenerationRequest {
  firstPrompt?: string | null;
  nativeTitle?: string | null;
  projectName?: string | null;
  cwd?: string | null;
  language: ResolvedTitleLanguage;
  maxWidth: number;
  customPrompt?: string;
  /** Explicit user-requested rename: queues ahead of background work and evicts tail background waiter when full. */
  force?: boolean;
  /** Tab/conversation naming (default) or shorter session-level naming. */
  targetKind?: "tab" | "session";
  /** Local scheduling metadata. Never included in a provider request. */
  paneId?: number;
  /** Revalidate after async key lookup, queuing and before HTTP dispatch. */
  isCurrent?: () => boolean;
  signal?: AbortSignal;
}

/** Structured, non-throwing outcome from `ModelTitleGenerator`. */
export type TitleGenerationOutcome =
  | { status: "ok"; title: string; rawText?: string; model?: string; providerId?: string }
  | { status: "disabled"; reason?: string }
  | { status: "unconfigured"; reason?: string }
  | { status: "empty_output"; reason?: string }
  | { status: "truncated_output"; reason?: string }
  | { status: "paused"; retryAfterMs?: number; reason?: string }
  | { status: "auth_blocked"; httpStatus?: number; reason?: string }
  | { status: "rejected_or_cancelled"; reason?: string }
  | { status: "timeout"; reason?: string }
  | { status: "error"; httpStatus?: number; reason: string };

/** Injectable AI model generator interface (implemented by `service.ts` or test doubles). */
export interface ModelTitleGenerator {
  generateTitle(request: TitleGenerationRequest): Promise<TitleGenerationOutcome>;
  /** Resets circuit breaker and cancels queued stale requests on config/secret changes. */
  onConfigChanged?(): void;
  /** Current circuit-breaker and queue telemetry for UI feedback. */
  getCircuitState?(): AiRenameCircuitState;
  /** Cancels all in-flight and queued work cleanly. */
  dispose?(): void;
}

/** Injectable secret store (e.g. macOS Keychain host adapter or in-memory test store).
 * API keys live here exclusively and are never written to `StorageHost`. */
export interface SecretStoreHost {
  /** A credential kept only for this activation cannot authorize the next one. */
  ephemeral?: boolean;
  has(key: string): Promise<boolean>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Injectable async key-value store (defaults to NSH `Storage`). */
export interface StorageHost {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface HttpRequestInit {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  redirect?: "manual" | "follow" | "error";
}

export interface HttpResponseLike {
  status: number;
  ok: boolean;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

export type HttpFetchFn = (url: string, init?: HttpRequestInit) => Promise<HttpResponseLike>;

/** Injectable HTTP transport (defaults to global `fetch`). */
export interface HttpHost {
  fetch: HttpFetchFn;
}

export type TimerHandle = ReturnType<typeof setTimeout>;

/** Injectable clock & timer host for deterministic testing and zero-leak teardown. */
export interface ClockHost {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

// ---------------------------------------------------------------------------
// 5. Runtime Status, Error Feedback, Triggers & Action Results
// ---------------------------------------------------------------------------

export type AiRenameTrigger =
  | "bound"
  | "working"
  | "done"
  | "restored"
  | "manual"
  | "batch"
  | "config_changed";

export type AiRenameErrorCode =
  | "unconfigured"
  | "privacy_opt_in_required"
  | "invalid_endpoint"
  | "auth_failed"
  | "rate_limited"
  | "timeout"
  | "network"
  | "empty_output"
  | "truncated_output"
  | "malformed_response"
  | "response_too_large"
  | "redirected"
  | "paused"
  | "cancelled"
  | "unknown";

export interface AiRenameErrorInfo {
  code: AiRenameErrorCode;
  message: string;
  httpStatus?: number;
  occurredAt: number;
}

export interface AiRenameCircuitState {
  state: "closed" | "paused" | "auth_blocked";
  consecutiveFailures: number;
  pausedUntil: number | null;
  inFlight: number;
  queued: number;
  lastError: AiRenameErrorInfo | null;
}

/** Reactive runtime telemetry surfaced in Settings UI and quick action views. */
export interface AiRenameRuntimeStatus {
  enabled: boolean;
  mode: TitleNamingMode;
  externalAiReady: boolean;
  privacyOptInRequired: boolean;
  activeProviderName: string | null;
  activeModel: string | null;
  generatingCount: number;
  generatingKeys: string[];
  manualRenamingTabIds: number[];
  circuit: AiRenameCircuitState;
  lastError: AiRenameErrorInfo | null;
  lastRenamedAt: number | null;
}

export interface ManualRenameResult {
  ok: boolean;
  tabId: number;
  title: string | null;
  source: StoredTitleSource | null;
  outcome?: TitleGenerationOutcome["status"];
  error?: string;
  processedPaneIds: number[];
}

export interface RestoreAutoResult {
  ok: boolean;
  tabId: number;
  clearedManualTitle: boolean;
  unlocked: boolean;
  triggeredRegenerate: boolean;
}
