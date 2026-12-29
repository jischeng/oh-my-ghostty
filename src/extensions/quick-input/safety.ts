// Pure safety, target-identity, payload-validation, sensitive-content, and
// agent-lifecycle gating logic for OMG 1.x Quick Input.

import {
  DEFAULT_QUICK_INPUT_CONFIG,
  type AgentActivityPhase,
  type AgentLifecycleEvent,
  type AgentStatusTier,
  type DeliveryGuardState,
  type DeliveryTargetRequest,
  type GuardReason,
  type HistoryLocation,
  type PaneActivity,
  type PaneConnectionState,
  type PaneLocation,
  type PaneSnapshot,
  type QueueItem,
  type QuickInputHost,
  type TargetIdentity,
  type TargetKey,
} from "./types";

const utf8Encoder = new TextEncoder();

/** Returns exact UTF-8 byte length of `text`. */
export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

// ---------------------------------------------------------------------------
// Target Identity & Location Normalization
// ---------------------------------------------------------------------------

export function isSshLocation(
  location: PaneLocation,
): location is { readonly Ssh: { readonly host: string; readonly session: string } } {
  return (
    typeof location === "object" &&
    location !== null &&
    "Ssh" in location &&
    typeof location.Ssh === "object" &&
    location.Ssh !== null
  );
}

/** True when a pane's location is unambiguously confirmed (Local or SSH with non-empty host & session). */
export function isConfirmedLocation(location: PaneLocation): boolean {
  if (location === "Local") return true;
  if (isSshLocation(location)) {
    return location.Ssh.host.trim().length > 0 && location.Ssh.session.trim().length > 0;
  }
  return false;
}

/**
 * Canonical stable key for drafts and queue ownership:
 * - Local: `local:<paneId>`
 * - Confirmed SSH: `ssh:<host>:<session>` (survives reconnect to same remote PTY)
 * - Unconfirmed/Unknown: `unknown:<paneId>`
 */
export function paneLocationKey(location: PaneLocation, paneId: number): TargetKey {
  if (location === "Local") return `local:${paneId}`;
  if (isSshLocation(location)) {
    const host = location.Ssh.host.trim();
    const session = location.Ssh.session.trim();
    if (host.length > 0 && session.length > 0) {
      return `ssh:${host}:${session}`;
    }
  }
  return `unknown:${paneId}`;
}

/** Numeric pane ids are only unique for one lifetime of nexd. */
export function paneKey(p: PaneSnapshot): TargetKey {
  return p.location === "Local" && p.serverInstance
    ? `local:${p.serverInstance}:${p.paneId}`
    : paneLocationKey(p.location, p.paneId);
}

/** Structural equality check for `PaneLocation`. */
export function samePaneLocation(a: PaneLocation, b: PaneLocation): boolean {
  if (a === b) return true;
  if (isSshLocation(a) && isSshLocation(b)) {
    return a.Ssh.host.trim() === b.Ssh.host.trim() && a.Ssh.session.trim() === b.Ssh.session.trim();
  }
  return false;
}

/** Captures an immutable target identity snapshot from a live `PaneSnapshot`. */
export function resolveTargetIdentity(pane: PaneSnapshot): TargetIdentity {
  return {
    key: paneKey(pane),
    paneId: pane.paneId,
    tabId: pane.tabId,
    sessionId: pane.sessionId ?? null,
    location: isSshLocation(pane.location)
      ? { Ssh: { host: pane.location.Ssh.host.trim(), session: pane.location.Ssh.session.trim() } }
      : pane.location,
    cwd: pane.cwd,
    serverGeneration: pane.serverGeneration,
    contextGeneration: pane.contextGeneration,
  };
}

/** Lexically normalizes a POSIX/SSH working directory path for directory-sharing comparisons. */
export function normalizeDirectoryPath(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  const slashNormalized = trimmed.replace(/\\/g, "/");
  const isAbsolute = slashNormalized.startsWith("/");
  const rawParts = slashNormalized.split("/");
  const stack: string[] = [];
  for (const part of rawParts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbsolute) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  if (isAbsolute) return `/${stack.join("/")}`;
  return stack.length > 0 ? stack.join("/") : ".";
}

/**
 * Resolves a normalized `HistoryLocation` for directory-based history sharing.
 * Returns `null` when cwd is empty, location is Unknown, or an SSH pane is not Ready.
 */
export function resolveHistoryLocation(pane: PaneSnapshot | null): HistoryLocation | null {
  if (!pane) return null;
  const cwd = normalizeDirectoryPath(pane.cwd);
  if (!cwd) return null;
  if (pane.location === "Local") {
    return { kind: "local", cwd };
  }
  if (isSshLocation(pane.location)) {
    if (pane.connectionState !== "Ready") return null;
    const host = pane.location.Ssh.host.trim();
    if (!host) return null;
    return { kind: "ssh", cwd, remoteHostKey: host };
  }
  return null;
}

export function sameHistoryLocation(a: HistoryLocation | null, b: HistoryLocation | null): boolean {
  if (!a || !b) return false;
  return a.kind === b.kind && a.cwd === b.cwd && (a.remoteHostKey ?? "") === (b.remoteHostKey ?? "");
}

// ---------------------------------------------------------------------------
// Payload & Delivery Readiness Guards
// ---------------------------------------------------------------------------

/** Validates a prompt payload before sending or enqueueing. Returns `null` if valid. */
export function validatePayload(
  text: string,
  maxPayloadBytes: number = DEFAULT_QUICK_INPUT_CONFIG.maxPayloadBytes,
): GuardReason | null {
  if (text.includes("\0")) return "payload-nul-byte";
  // Neither terminal controls nor an embedded bracketed-paste terminator
  // may turn a paste into additional keystrokes. LF and TAB are data.
  if (/[\x01-\x08\x0b-\x1f\x7f-\x9f]/.test(text)) return "unsafe-payload";
  if (text.trim().length === 0) return "empty-payload";
  if (utf8ByteLength(text) > maxPayloadBytes) return "payload-too-large";
  return null;
}

export function connectionStateGuardReason(state: PaneConnectionState): GuardReason | null {
  switch (state) {
    case "Ready":
      return null;
    case "Connecting":
      return "pane-connecting";
    case "Reconnecting":
      return "pane-reconnecting";
    case "Attention":
      return "pane-attention";
    case "SessionGone":
      return "pane-session-gone";
    case "Disconnected":
    case "Unknown":
      return "pane-disconnected";
  }
}

/** Combines pane snapshot password state with the optional host probe. */
export function isPanePasswordLocked(
  pane: PaneSnapshot | null,
  host?: Pick<QuickInputHost, "isPasswordInput">,
): boolean {
  if (!pane) return false;
  if (pane.isPasswordInput) return true;
  if (host?.isPasswordInput) {
    try {
      return Boolean(host.isPasswordInput(pane.paneId));
    } catch {
      // Fail closed if the host password probe throws unexpectedly.
      return true;
    }
  }
  return false;
}

export interface GuardEvaluationInput {
  readonly enabled: boolean;
  readonly disposed: boolean;
  readonly pane: PaneSnapshot | null;
  readonly passwordLocked: boolean;
  readonly deliveryInFlight?: boolean;
  readonly editingQueueItem?: boolean;
  readonly hasUnconfirmedQueue?: boolean;
  readonly queuePaused?: boolean;
  readonly autoDeliveryEnabled?: boolean;
}

/** Computes persistent delivery guard state for the currently targeted pane. */
export function evaluatePaneDeliveryGuard(input: GuardEvaluationInput): DeliveryGuardState {
  const reasons: GuardReason[] = [];
  const { enabled, disposed, pane, passwordLocked } = input;

  if (!enabled || disposed) reasons.push("disabled");
  if (!pane) {
    reasons.push("no-pane");
  } else {
    if (pane.exited !== null) reasons.push("pane-exited");
    if (pane.readonly === true) reasons.push("pane-readonly");
    if (pane.serverStatus !== "connected") reasons.push("server-disconnected");
    const connReason = connectionStateGuardReason(pane.connectionState);
    if (connReason) reasons.push(connReason);
    if (!isConfirmedLocation(pane.location)) reasons.push("pane-location-unknown");
    if (passwordLocked) reasons.push("password-input");
  }

  if (input.hasUnconfirmedQueue) reasons.push("post-restart-unconfirmed");
  if (input.queuePaused) reasons.push("queue-paused");
  if (input.deliveryInFlight) reasons.push("delivery-in-flight");
  if (input.editingQueueItem) reasons.push("editing-queue-item");

  const targetReady =
    enabled &&
    !disposed &&
    pane !== null &&
    pane.exited === null &&
    pane.readonly !== true &&
    pane.serverStatus === "connected" &&
    pane.connectionState === "Ready" &&
    isConfirmedLocation(pane.location);

  const isDisconnected =
    pane !== null && (pane.serverStatus !== "connected" || pane.connectionState !== "Ready");

  const canSendManual =
    targetReady && !passwordLocked && !input.deliveryInFlight && !input.editingQueueItem;

  // Text typed at a password prompt must never be replayed later.
  const canEnqueue = targetReady && !passwordLocked && !input.editingQueueItem;

  const canAutoDeliver =
    canSendManual &&
    input.autoDeliveryEnabled !== false &&
    !input.queuePaused &&
    !input.hasUnconfirmedQueue;

  return {
    canSendManual,
    canEnqueue,
    canAutoDeliver,
    isPasswordLocked: passwordLocked,
    isDisconnected,
    needsConfirmation: Boolean(input.hasUnconfirmedQueue),
    primaryReason: reasons[0] ?? null,
    reasons,
  };
}

/**
 * Verifies that a live pane still matches an immutable `DeliveryTargetRequest`
 * right before or across async delivery steps. Returns `null` when safe to proceed.
 */
export function verifyTargetBindingSnapshot(
  target: DeliveryTargetRequest,
  pane: PaneSnapshot | null,
  passwordLocked: boolean,
): GuardReason | null {
  if (!pane) return "no-pane";
  if (pane.exited !== null) return "pane-exited";
  if (pane.readonly === true) return "pane-readonly";
  if (pane.serverStatus !== "connected") return "server-disconnected";
  const connReason = connectionStateGuardReason(pane.connectionState);
  if (connReason) return connReason;
  if (!isConfirmedLocation(pane.location)) return "pane-location-unknown";
  if (passwordLocked) return "password-input";
  if (pane.paneId !== target.paneId) return "target-mismatch";
  if (!samePaneLocation(pane.location, target.location)) return "target-mismatch";
  if (paneKey(pane) !== target.targetKey) return "target-mismatch";
  if (pane.serverGeneration !== target.serverGeneration) return "generation-mismatch";
  if (pane.contextGeneration !== target.contextGeneration) return "generation-mismatch";
  return null;
}

export interface QueueItemVerificationOptions {
  readonly enabled: boolean;
  readonly disposed: boolean;
  readonly item: QueueItem;
  readonly pane: PaneSnapshot | null;
  readonly passwordLocked: boolean;
  readonly mode: "manual" | "auto";
  readonly deliveryInFlight?: boolean;
  readonly editingQueueItemId?: string | null;
  readonly autoDeliveryEnabled?: boolean;
  readonly queuePaused?: boolean;
}

export interface QueueItemVerificationResult {
  readonly ok: boolean;
  readonly reason: GuardReason | null;
}

/**
 * Verifies a bound `QueueItem` against the live `PaneSnapshot` before delivery.
 * Enforces strict target/location/generation checks, password lock, post-restart
 * unconfirmed guard, and manual-vs-auto distinctions.
 */
export function verifyQueueItemDelivery(
  opts: QueueItemVerificationOptions,
): QueueItemVerificationResult {
  const { enabled, disposed, item, pane, passwordLocked, mode } = opts;

  if (!enabled || disposed) return { ok: false, reason: "disabled" };
  if (opts.deliveryInFlight) return { ok: false, reason: "delivery-in-flight" };
  if (opts.editingQueueItemId === item.id) return { ok: false, reason: "editing-queue-item" };

  if (!pane) return { ok: false, reason: "no-pane" };
  if (pane.exited !== null) return { ok: false, reason: "pane-exited" };
  if (pane.readonly === true) return { ok: false, reason: "pane-readonly" };
  if (pane.serverStatus !== "connected") return { ok: false, reason: "server-disconnected" };
  const connReason = connectionStateGuardReason(pane.connectionState);
  if (connReason) return { ok: false, reason: connReason };
  if (!isConfirmedLocation(pane.location)) return { ok: false, reason: "pane-location-unknown" };
  if (passwordLocked) return { ok: false, reason: "password-input" };

  // Target identity (paneId + Local/SSH host+session) MUST always match in every mode.
  if (pane.paneId !== item.boundTarget.paneId) return { ok: false, reason: "target-mismatch" };
  if (!samePaneLocation(pane.location, item.boundTarget.location)) {
    return { ok: false, reason: "target-mismatch" };
  }
  if (paneKey(pane) !== item.targetKey) {
    return { ok: false, reason: "target-mismatch" };
  }

  // The UI disables Send until confirmation. Apply that same rule to
  // commands and programmatic sends of a recovered remote queue.
  if (isSshLocation(pane.location) && item.requiresConfirmation) {
    return { ok: false, reason: item.blockReason ?? "post-restart-unconfirmed" };
  }
  const generationChanged =
    pane.serverGeneration !== item.boundServerGeneration ||
    pane.contextGeneration !== item.boundContextGeneration;

  if (mode === "auto") {
    if (opts.autoDeliveryEnabled === false) return { ok: false, reason: "disabled" };
    if (item.requiresConfirmation) {
      return {
        ok: false,
        reason: item.blockReason ?? "post-restart-unconfirmed",
      };
    }
    if (opts.queuePaused || item.status === "paused") return { ok: false, reason: "queue-paused" };
    if (item.status === "blocked") {
      return { ok: false, reason: item.blockReason ?? "generation-mismatch" };
    }
    if (generationChanged) return { ok: false, reason: "generation-mismatch" };

    // Verify bound agent identity & exact epoch if item was bound to a specific agent session.
    if (item.boundAgentId !== null && pane.agentSession) {
      if (pane.agentSession.agentId !== item.boundAgentId) {
        return { ok: false, reason: "agent-not-foreground" };
      }
      if (
        item.boundAgentEpoch !== null &&
        pane.agentSession.agentEpoch !== item.boundAgentEpoch
      ) {
        return { ok: false, reason: "agent-not-foreground" };
      }
    }
    if ((pane.agentSession?.activeSubagents ?? 0) > 0) {
      return { ok: false, reason: "agent-not-ready" };
    }
    return { ok: true, reason: null };
  }

  // Manual "Send Now":
  // - Explicit manual send on a post-restart restored item acts as explicit confirmation
  //   once live target identity & readiness are verified above.
  // - Any unconfirmed reconnect generation jump (`generation-mismatch`) or unexpected
  //   generation divergence on a non-restored item fails closed until confirmed.
  if (generationChanged) {
    const isRestoredExplicitSend =
      item.requiresConfirmation && item.blockReason === "post-restart-unconfirmed";
    if (!isRestoredExplicitSend) {
      return { ok: false, reason: "generation-mismatch" };
    }
  }

  return { ok: true, reason: null };
}

// ---------------------------------------------------------------------------
// Sensitive Content Detection & Redaction (Persistence Safety)
// ---------------------------------------------------------------------------

interface SensitivePatternRule {
  readonly name: string;
  readonly regex: RegExp;
  readonly redact: (text: string) => string;
}

const SENSITIVE_RULES: readonly SensitivePatternRule[] = [
  {
    name: "private-key",
    regex: /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----/i,
    redact: (text) =>
      text.replace(
        /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----[\s\S]*?(?:-----END\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----|$)/gi,
        "[REDACTED_PRIVATE_KEY]",
      ),
  },
  {
    name: "api-key-prefix",
    regex:
      /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/,
    redact: (text) =>
      text.replace(
        /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g,
        "[REDACTED_TOKEN]",
      ),
  },
  {
    name: "jwt-token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
    redact: (text) =>
      text.replace(
        /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
        "[REDACTED_JWT]",
      ),
  },
  {
    name: "bearer-token",
    regex: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i,
    redact: (text) => text.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, "$1[REDACTED]"),
  },
  {
    name: "basic-auth-url",
    regex: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@[^/\s]+/i,
    redact: (text) =>
      text.replace(
        /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+(@[^/\s]+)/gi,
        "$1[REDACTED]$2",
      ),
  },
  {
    name: "credential-assignment",
    regex:
      /(?:^|[\s;,&'"(])(?:[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|PRIVATE_KEY)|password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|token)\s*[:=]\s*(?:(['"])[^\r\n'"]{4,}\1|[^\s'"`;&]{4,})/i,
    redact: (text) =>
      text.replace(
        /((?:^|[\s;,&'"(])(?:[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|PRIVATE_KEY)|password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|token)\s*[:=]\s*)(?:(['"])[^\r\n'"]{4,}\2|[^\s'"`;&]{4,})/gi,
        "$1[REDACTED]",
      ),
  },
];

export interface SensitiveMatchResult {
  readonly sensitive: boolean;
  readonly matches: readonly string[];
}

export function detectSensitiveContent(text: string): SensitiveMatchResult {
  if (!text) return { sensitive: false, matches: [] };
  const matches: string[] = [];
  for (const rule of SENSITIVE_RULES) {
    if (rule.regex.test(text)) {
      matches.push(rule.name);
    }
  }
  return { sensitive: matches.length > 0, matches };
}

export function isSensitiveContent(text: string): boolean {
  return detectSensitiveContent(text).sensitive;
}

export function redactSensitiveContent(text: string): string {
  let out = text;
  for (const rule of SENSITIVE_RULES) {
    out = rule.redact(out);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Agent Lifecycle Deduplication & Stale-Event Gate
// ---------------------------------------------------------------------------

export const AGENT_TIER_RANK: Readonly<Record<AgentStatusTier, number>> = Object.freeze({
  detector: 1,
  hook: 2,
  osc7501: 3,
});

interface TrackedPaneAgentState {
  agentId: string;
  agentEpoch: number;
  phase: AgentActivityPhase;
  tier: AgentStatusTier | null;
  lastTurnId: string | null;
}

export type AgentEventRejectReason =
  | "accepted"
  | "duplicate-event-id"
  | "duplicate-completion"
  | "restoring"
  | "stale-epoch"
  | "agent-mismatch"
  | "lower-tier"
  | "subagents-active"
  | "not-transition";

export interface AgentEventDecision {
  readonly accepted: boolean;
  readonly reason: AgentEventRejectReason;
  readonly shouldAutoDeliver: boolean;
  readonly shouldAutoOpenOnStart: boolean;
  readonly shouldAutoOpenOnComplete: boolean;
}

export interface AgentEventEvaluateOptions {
  readonly focusedPaneId?: number | null;
  readonly openOnAgentStart?: boolean;
  readonly openOnAgentComplete?: boolean;
}

const MAX_SEEN_EVENT_IDS = 512;
const MAX_SEEN_COMPLETIONS = 512;

function addBounded(set: Set<string>, value: string, max: number): void {
  if (set.has(value)) return;
  set.add(value);
  if (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

export function activityToAgentPhase(activity: PaneActivity | undefined): AgentActivityPhase {
  switch (activity) {
    case "Working":
      return "working";
    case "Blocked":
      return "blocked";
    case "Error":
      return "error";
    case "Done":
      return "done";
    default:
      return "idle";
  }
}

function eventKindToPhase(kind: AgentLifecycleEvent["kind"]): AgentActivityPhase {
  switch (kind) {
    case "started":
    case "working":
      return "working";
    case "blocked":
      return "blocked";
    case "completed":
      return "done";
    case "error":
      return "error";
    case "exited":
      return "idle";
  }
}

/**
 * Stateful, pure gate for normalized `AgentLifecycleEvent`s.
 * Enforces:
 * - eventId deduplication
 * - completion deduplication by `(paneId, agentId, agentEpoch, turnId)` and repeated-done suppression
 * - `restoring: true` hydration ignore
 * - stale `agentEpoch` and mismatched `agentId` rejection
 * - tier precedence (`osc7501 > hook > detector`)
 * - active subagent deferral (`activeSubagents > 0`)
 */
export class AgentEventGate {
  private readonly seenEventIds = new Set<string>();
  private readonly seenCompletions = new Set<string>();
  private readonly byPane = new Map<number, TrackedPaneAgentState>();
  private readonly awaitingNewTurn = new Map<number, { agentId: string; agentEpoch: number }>();

  evaluate(
    event: AgentLifecycleEvent,
    pane: PaneSnapshot | null,
    opts?: AgentEventEvaluateOptions,
  ): AgentEventDecision {
    const reject = (reason: AgentEventRejectReason): AgentEventDecision => ({
      accepted: false,
      reason,
      shouldAutoDeliver: false,
      shouldAutoOpenOnStart: false,
      shouldAutoOpenOnComplete: false,
    });

    // 1. Exact eventId deduplication.
    if (this.seenEventIds.has(event.eventId)) {
      return reject("duplicate-event-id");
    }
    addBounded(this.seenEventIds, event.eventId, MAX_SEEN_EVENT_IDS);

    const tracked = this.byPane.get(event.paneId) ?? null;
    const liveSession = pane?.agentSession ?? null;

    // 2. Reject stale agent epochs against both live pane session and tracked state.
    if (liveSession && event.agentEpoch < liveSession.agentEpoch) {
      return reject("stale-epoch");
    }
    if (tracked && event.agentEpoch < tracked.agentEpoch) {
      return reject("stale-epoch");
    }

    // 3. Reject events from a different agent within the same epoch when live/tracked session differs.
    if (
      liveSession &&
      event.agentEpoch === liveSession.agentEpoch &&
      liveSession.agentId !== event.agentId
    ) {
      return reject("agent-mismatch");
    }
    if (
      tracked &&
      event.agentEpoch === tracked.agentEpoch &&
      tracked.agentId !== event.agentId &&
      liveSession?.agentId !== event.agentId &&
      event.kind !== "started"
    ) {
      return reject("agent-mismatch");
    }

    // 4. Authority tier precedence: lower-tier detector cannot override active higher-tier session.
    const incomingTierRank = event.tier ? AGENT_TIER_RANK[event.tier] : 0;
    const trackedTier =
      tracked && tracked.agentId === event.agentId && tracked.agentEpoch === event.agentEpoch
        ? tracked.tier
        : null;
    const liveTier =
      liveSession &&
      liveSession.agentId === event.agentId &&
      liveSession.agentEpoch === event.agentEpoch
        ? (liveSession.tier ?? null)
        : null;
    const currentTierRank = Math.max(
      trackedTier ? AGENT_TIER_RANK[trackedTier] : 0,
      liveTier ? AGENT_TIER_RANK[liveTier] : 0,
    );
    if (
      event.kind === "completed" &&
      incomingTierRank > 0 &&
      currentTierRank > incomingTierRank &&
      (tracked?.phase === "working" ||
        tracked?.phase === "backgroundWorking" ||
        liveSession?.phase === "working" ||
        liveSession?.phase === "backgroundWorking")
    ) {
      return reject("lower-tier");
    }

    const nextTier: AgentStatusTier | null =
      incomingTierRank >= currentTierRank
        ? (event.tier ?? trackedTier ?? liveTier)
        : (trackedTier ?? liveTier);

    // 5. Hydration / reattach events silently sync tracking and NEVER trigger actions.
    if (event.restoring === true) {
      if (event.kind === "completed" && event.turnId !== undefined && event.turnId !== "") {
        const completionKey = `${event.paneId}\0${event.agentId}\0${event.agentEpoch}\0${event.turnId}`;
        addBounded(this.seenCompletions, completionKey, MAX_SEEN_COMPLETIONS);
      }
      this.byPane.set(event.paneId, {
        agentId: event.agentId,
        agentEpoch: event.agentEpoch,
        phase: eventKindToPhase(event.kind),
        tier: nextTier,
        lastTurnId: event.turnId ?? tracked?.lastTurnId ?? null,
      });
      return reject("restoring");
    }

    const previousPhase: AgentActivityPhase =
      tracked && tracked.agentId === event.agentId && tracked.agentEpoch === event.agentEpoch
        ? tracked.phase
        : "idle";

    // 6. Active background subagents defer completion.
    const activeSubagents = Math.max(
      event.activeSubagents ?? 0,
      liveSession?.activeSubagents ?? 0,
    );
    if (event.kind === "completed" && activeSubagents > 0) {
      this.byPane.set(event.paneId, {
        agentId: event.agentId,
        agentEpoch: event.agentEpoch,
        phase: "backgroundWorking",
        tier: nextTier,
        lastTurnId: event.turnId ?? tracked?.lastTurnId ?? null,
      });
      return reject("subagents-active");
    }

    // 7. Completion deduplication & edge-transition check.
    if (event.kind === "completed") {
      if (event.turnId !== undefined && event.turnId !== "") {
        const completionKey = `${event.paneId}\0${event.agentId}\0${event.agentEpoch}\0${event.turnId}`;
        if (this.seenCompletions.has(completionKey)) {
          return reject("duplicate-completion");
        }
        addBounded(this.seenCompletions, completionKey, MAX_SEEN_COMPLETIONS);
      } else {
        const waiting = this.awaitingNewTurn.get(event.paneId);
        if (
          waiting &&
          waiting.agentId === event.agentId &&
          waiting.agentEpoch === event.agentEpoch
        ) {
          return reject("duplicate-completion");
        }
        if (previousPhase === "done") {
          return reject("duplicate-completion");
        }
      }
    }

    // 8. Commit tracked state transition.
    const nextPhase = eventKindToPhase(event.kind);
    if (event.kind === "started" || event.kind === "working") {
      this.awaitingNewTurn.delete(event.paneId);
    } else if (event.kind === "exited") {
      this.awaitingNewTurn.delete(event.paneId);
    }

    this.byPane.set(event.paneId, {
      agentId: event.agentId,
      agentEpoch: event.agentEpoch,
      phase: nextPhase,
      tier: nextTier,
      lastTurnId: event.turnId ?? tracked?.lastTurnId ?? null,
    });

    const isFocused = opts?.focusedPaneId != null && opts.focusedPaneId === event.paneId;
    const hasDistinctTurnId = event.turnId !== undefined && event.turnId !== "";
    const isFreshCompletion =
      event.kind === "completed" && (hasDistinctTurnId || previousPhase !== "done");
    const isFreshStart =
      event.kind === "started" || (event.kind === "working" && previousPhase === "idle");

    return {
      accepted: true,
      reason: "accepted",
      shouldAutoDeliver: isFreshCompletion,
      shouldAutoOpenOnStart: Boolean(opts?.openOnAgentStart && isFocused && isFreshStart),
      shouldAutoOpenOnComplete: Boolean(
        opts?.openOnAgentComplete && isFocused && isFreshCompletion,
      ),
    };
  }

  /** Records that a completion for `(paneId, agentId, agentEpoch)` triggered delivery. */
  markDispatched(paneId: number, agentId: string, agentEpoch: number, turnId?: string): void {
    this.awaitingNewTurn.set(paneId, { agentId, agentEpoch });
    if (turnId !== undefined && turnId !== "") {
      const completionKey = `${paneId}\0${agentId}\0${agentEpoch}\0${turnId}`;
      addBounded(this.seenCompletions, completionKey, MAX_SEEN_COMPLETIONS);
    }
    const tracked = this.byPane.get(paneId);
    if (tracked && tracked.agentId === agentId && tracked.agentEpoch === agentEpoch) {
      tracked.phase = "idle";
    }
  }

  /** Resets tracked `done`/`error` state back to `idle` after user or queue submission. */
  acknowledgePane(paneId: number): void {
    const tracked = this.byPane.get(paneId);
    if (tracked && (tracked.phase === "done" || tracked.phase === "error")) {
      tracked.phase = "idle";
    }
  }

  /** Clears per-pane agent state (e.g. pane removed or SSH disconnect). */
  resetPane(paneId: number): void {
    this.byPane.delete(paneId);
    this.awaitingNewTurn.delete(paneId);
  }

  /** Clears all tracked agent state and dedup sets (used on disable/dispose). */
  clear(): void {
    this.seenEventIds.clear();
    this.seenCompletions.clear();
    this.byPane.clear();
    this.awaitingNewTurn.clear();
  }
}
