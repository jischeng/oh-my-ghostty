// Codex subscription quota provider.
//
// Strictly read-only & zero-secret:
// - Primary: one-shot `codex app-server` JSON-RPC (`initialize`,
//   `account/rateLimits/read` with `{ excludeResetCreditDetails: true }`, and
//   best-effort `account/read`). NEVER invokes `account/rateLimitResetCredit/consume`
//   or paid model calls, NEVER reads OAuth tokens, and NEVER calls vendor HTTP APIs.
// - Fallback: symlink-safe multi-file JSONL transcript scan (`~/.codex/sessions`,
//   up to 20 newest files, 256 KiB tail each, skipping null-only rollouts).
// - Remote targets execute strictly on the remote host via `host.runCommand`
//   (`/bin/sh -c` inline Python3 helper compatible with `stdin: Stdio::null()`)
//   and NEVER fall back to local files or local CLIs.

import {
  DEFAULT_QUOTA_TTL_MS,
  buildQuotaWindow,
  formatPlanLabel,
  normalizeAccountId,
  parseISO8601ToMs,
  parsePositiveCreditValue,
  parseTimestampToMs,
} from "../format";
import type {
  AgentQuotaCredit,
  AgentQuotaWindow,
  ProviderProbeContext,
  ProviderProbeResult,
  QuotaProvider,
  QuotaWindowKind,
} from "../types";
import {
  DEFAULT_LOCAL_TIMEOUT_MS,
  DEFAULT_REMOTE_TIMEOUT_MS,
  checkRemoteTargetConnection,
  decodeBase64Utf8,
  decodeLastJSONObject,
  disconnectedResult,
  isLikelyDisconnectError,
  isPlainObject,
  joinPath,
  readRegularFileUtf8,
  redactSensitiveText,
  resolveEnvVar,
  resolveHomeDir,
  toFiniteInt,
  toFiniteNumber,
  unavailableResult,
  walkNonSymlinkFiles,
} from "./shared";
import { quotaProbe } from "./probe";

export const CODEX_SESSION_WINDOW_MINUTES = 300;
export const CODEX_WEEKLY_WINDOW_MINUTES = 10_080;
export const CODEX_TRANSCRIPT_TAIL_BYTES = 256 * 1024;
export const CODEX_TRANSCRIPT_MAX_FILES_WALK = 50_000;
export const CODEX_TRANSCRIPT_MAX_CANDIDATES = 20;

function codexWindowKind(minutes: number | null): QuotaWindowKind {
  if (minutes === CODEX_SESSION_WINDOW_MINUTES) return "session";
  if (minutes === CODEX_WEEKLY_WINDOW_MINUTES) return "weekly";
  return "other";
}

function codexWindowLabel(kind: QuotaWindowKind, minutes: number | null): string {
  if (kind === "session") return "5-hour";
  if (kind === "weekly") return "Weekly";
  if (minutes !== null) return `${Math.floor(minutes / 60)}-hour`;
  return "Limit";
}

function codexWindowShortLabel(kind: QuotaWindowKind, minutes: number | null): string {
  if (kind === "session") return "5h";
  if (kind === "weekly") return "wk";
  if (minutes !== null) return `${Math.floor(minutes / 60)}h`;
  return "";
}

function parseCodexCredits(primary: Record<string, unknown> | null): AgentQuotaCredit | undefined {
  if (!primary) return undefined;
  const credit = isPlainObject(primary.credits) ? primary.credits : null;
  if (!credit) return undefined;
  const hasCredits = credit.hasCredits ?? credit.has_credits;
  const value = parsePositiveCreditValue(credit.balance, hasCredits);
  if (!value) return undefined;
  return { label: "Credits", value };
}

function parseCodexWindows(
  snapshot: Record<string, unknown> | null,
  group?: string,
): AgentQuotaWindow[] {
  if (!snapshot) return [];
  const windows: AgentQuotaWindow[] = [];
  for (const slot of ["primary", "secondary"] as const) {
    const raw = snapshot[slot];
    if (!isPlainObject(raw)) continue;
    const minutes = toFiniteInt(raw.windowDurationMins) ?? toFiniteInt(raw.window_minutes);
    const used = toFiniteNumber(raw.usedPercent) ?? toFiniteNumber(raw.used_percent);
    const resetsAt = parseTimestampToMs(raw.resetsAt ?? raw.resets_at);
    if (used === null && resetsAt === undefined) continue;

    const kind = codexWindowKind(minutes);
    const baseLabel = codexWindowLabel(kind, minutes);
    windows.push(
      buildQuotaWindow({
        id: group ? `${group}:${slot}` : slot,
        label: group ? `${group} · ${baseLabel}` : baseLabel,
        shortLabel: codexWindowShortLabel(kind, minutes),
        kind,
        group,
        isEnabled: true,
        usedPercent: used ?? undefined,
        resetsAt,
      }),
    );
  }
  return windows;
}

/**
 * Pure parser for `codex app-server` `account/rateLimits/read` + optional `account/read` payloads.
 */
export function parseCodexRateLimitsPayload(
  limits: unknown,
  account: unknown,
  nowMs: number,
): ProviderProbeResult {
  if (!isPlainObject(limits)) {
    return unavailableResult("Codex returned no rate limits");
  }

  const primary = isPlainObject(limits.rateLimits) ? limits.rateLimits : null;
  const windows: AgentQuotaWindow[] = [...parseCodexWindows(primary)];

  const primaryLimitId = typeof primary?.limitId === "string" ? primary.limitId : undefined;
  const byId = isPlainObject(limits.rateLimitsByLimitId) ? limits.rateLimitsByLimitId : null;
  if (byId) {
    for (const key of Object.keys(byId).sort()) {
      const entry = byId[key];
      if (!isPlainObject(entry)) continue;
      const entryLimitId = typeof entry.limitId === "string" ? entry.limitId : undefined;
      const rawName =
        typeof entry.limitName === "string" ? entry.limitName : entryLimitId;
      const name = rawName?.trim();
      if (!name) continue;
      if (primaryLimitId !== undefined && entryLimitId === primaryLimitId) continue;
      windows.push(...parseCodexWindows(entry, name));
    }
  }

  if (windows.length === 0) {
    return unavailableResult("Codex reported no rate limits");
  }

  let rawPlan: unknown = primary?.planType ?? primary?.plan_type;
  let rawEmail: string | undefined;
  if (isPlainObject(account) && isPlainObject(account.account)) {
    const info = account.account;
    if (typeof info.email === "string" && info.email.trim()) {
      rawEmail = info.email.trim();
    }
    const acctPlan = info.planType ?? info.plan_type;
    if (typeof acctPlan === "string" && acctPlan.trim()) {
      rawPlan = acctPlan;
    }
  }

  const accountId = normalizeAccountId(rawEmail);
  const credits = parseCodexCredits(primary);
  const resetObj = isPlainObject(limits.rateLimitResetCredits)
    ? limits.rateLimitResetCredits
    : null;
  const rawResetCount = toFiniteInt(resetObj?.availableCount);
  const resetCreditsCount =
    rawResetCount !== null && rawResetCount > 0 ? rawResetCount : undefined;

  return {
    availability: "available",
    source: "cli",
    provenance: "live",
    ...(formatPlanLabel(rawPlan) ? { planLabel: formatPlanLabel(rawPlan) } : {}),
    ...(accountId && rawEmail
      ? {
          accountEmail: rawEmail,
          accountId,
          accountDisplayLabel: rawEmail,
          identityConfidence: "verified" as const,
        }
      : {
          identityConfidence: "unconfirmed" as const,
        }),
    windows,
    ...(credits ? { credits } : {}),
    ...(resetCreditsCount !== undefined ? { resetCreditsCount } : {}),
    lastSuccessAt: nowMs,
  };
}

/**
 * Pure parser for Codex session JSONL bytes/text.
 * Scans in reverse so the newest non-empty `rate_limits` entry wins, skipping
 * null-only rollouts and malformed/truncated lines from tail reads.
 * Always marks `identityConfidence: "unconfirmed"` because JSONL lacks account email.
 */
export function parseCodexTranscriptJsonl(
  text: string,
  nowMs: number,
): ProviderProbeResult | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const rawLine = lines[i];
    if (!rawLine || !rawLine.includes("rate_limits")) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (!isPlainObject(obj)) continue;
    const payload = isPlainObject(obj.payload) ? obj.payload : null;
    const rateLimits =
      (payload && isPlainObject(payload.rate_limits) ? payload.rate_limits : null) ??
      (isPlainObject(obj.rate_limits) ? obj.rate_limits : null);
    if (!rateLimits) continue;

    const windows = parseCodexWindows(rateLimits);
    if (windows.length === 0) continue;

    const rawPlan = rateLimits.plan_type ?? rateLimits.planType;
    const planLabel = formatPlanLabel(rawPlan);
    const credits = parseCodexCredits(rateLimits);
    const timestampMs = parseISO8601ToMs(obj.timestamp) ?? nowMs;

    return {
      availability: "available",
      source: "local_transcript",
      provenance: "cached",
      identityConfidence: "unconfirmed",
      ...(planLabel ? { planLabel } : {}),
      windows,
      ...(credits ? { credits } : {}),
      lastSuccessAt: timestampMs,
    };
  }
  return null;
}

/**
 * Builds the strictly read-only `/bin/sh -c` inline Python3 probe script for Codex.
 * Compatible with `runPaneCommand` (`stdin: Stdio::null()`): spawns `codex app-server`
 * locally on the target, ignores interleaved notifications, cleans up child processes,
 * and falls back to multi-file (20 newest, 256 KiB tail, symlink-safe) JSONL transcripts
 * when CLI is absent or fails on non-manual refreshes.
 */
export function buildCodexProbeScript(options: {
  readonly manual: boolean;
  readonly identityOnly?: boolean;
  readonly conversationId?: string | null;
}): string {
  return quotaProbe(String.raw`
import selectors, time
manual = sys.argv[1] == '1'
identity_only = sys.argv[3] == 'identity'
conv_id = sys.argv[2]
codex_bin = shutil.which('codex')

def pool(obj):
    if not isinstance(obj, dict):
        return {}
    out = fields(obj, 'limitId limitName planType plan_type')
    for key in ('primary', 'secondary'):
        data = fields(obj.get(key), 'usedPercent used_percent resetsAt resets_at windowDurationMins window_minutes')
        if data:
            out[key] = data
    out['credits'] = fields(obj.get('credits'), 'hasCredits has_credits balance')
    return out

def scan_tail(path):
    tail = regular(path, tail=256 * 1024)
    if not tail:
        return None
    for line in reversed(tail.splitlines()):
        if b'rate_limits' not in line:
            continue
        try:
            obj = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(obj, dict):
            continue
        payload = obj.get('payload')
        rl = pool((payload.get('rate_limits') if isinstance(payload, dict) else None) or obj.get('rate_limits'))
        if any(k in rl.get(slot, {}) for slot in ('primary', 'secondary')
               for k in ('usedPercent', 'used_percent', 'resetsAt', 'resets_at')):
            # A transcript may also contain private conversation content.
            return {**fields(obj, 'timestamp'), 'rate_limits': rl}
    return None

def transcript():
    codex_home = configured('CODEX_HOME', os.path.join(home, '.codex'))
    root_dir = os.path.join(codex_home, 'sessions')
    if os.path.islink(codex_home) or os.path.islink(root_dir):
        return False
    candidates = []
    inspected = 0
    for root, dirs, files in os.walk(root_dir, followlinks=False):
        dirs[:] = [d for d in dirs if not d.startswith('.') and not os.path.islink(os.path.join(root, d))]
        inspected += len(dirs)
        for name in files:
            inspected += 1
            if inspected > 50000:
                break
            if not name.endswith('.jsonl'):
                continue
            path = os.path.join(root, name)
            try:
                info = os.lstat(path)
                if stat.S_ISREG(info.st_mode):
                    candidates.append((bool(conv_id and conv_id in name), info.st_mtime, path))
            except OSError:
                continue
        if inspected > 50000:
            break
    for _, _, path in sorted(candidates, reverse=True)[:20]:
        data = scan_tail(path)
        if data:
            print(json.dumps({'mode': 'transcript', 'data': pack(data)}))
            return True
    return False

def send(obj):
    proc.stdin.write((json.dumps({'jsonrpc': '2.0', **obj}) + '\n').encode())
    proc.stdin.flush()

def rpc(req_id, method, params, timeout):
    send({'id': req_id, 'method': method, 'params': params})
    deadline = time.monotonic() + timeout
    global buffer
    while time.monotonic() < deadline:
        while b'\n' in buffer:
            line, buffer = buffer.split(b'\n', 1)
            try:
                reply = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if isinstance(reply, dict) and reply.get('id') == req_id:
                if reply.get('error') or not isinstance(reply.get('result'), dict):
                    raise ValueError()
                return reply['result']
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not sel.select(remaining):
            break
        chunk = os.read(proc.stdout.fileno(), 65536)
        if not chunk or len(buffer) > 1024 * 1024:
            break
        buffer += chunk
    raise TimeoutError()

if not codex_bin:
    if identity_only:
        print(json.dumps({'mode': 'identity', 'state': 'unknown'}))
    elif not transcript():
        print(json.dumps({'error': 'Codex is not installed on this host.', 'code': 'codex_not_installed'}))
    sys.exit(0)

proc = subprocess.Popen([codex_bin, 'app-server'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
try:
    with selectors.DefaultSelector() as sel:
        sel.register(proc.stdout, selectors.EVENT_READ)
        buffer = b''
        rpc(1, 'initialize', {'clientInfo': {'name': 'omg', 'title': 'OMG', 'version': '1'}}, 5)
        send({'method': 'initialized'})
        account = {}
        try:
            reply = rpc(2, 'account/read', {'refreshToken': False}, 3)
            info = reply.get('account')
            if 'account' in reply and (info is None or (isinstance(info, dict) and info.get('type') == 'apiKey')):
                print(json.dumps({'mode': 'identity', 'state': 'signed-out'}))
                sys.exit(0)
            if isinstance(info, dict):
                account = fields(info, 'planType plan_type')
                account['email'] = email(info.get('email'))
        except Exception:
            pass
        if identity_only:
            print(json.dumps({'mode': 'identity', 'email': account.get('email')}))
            sys.exit(0)
        result = rpc(3, 'account/rateLimits/read', {'excludeResetCreditDetails': True}, 8)
        limits = {'rateLimits': pool(result.get('rateLimits')),
                  'rateLimitResetCredits': fields(result.get('rateLimitResetCredits'), 'availableCount')}
        extra = result.get('rateLimitsByLimitId')
        if isinstance(extra, dict):
            limits['rateLimitsByLimitId'] = {str(i): pool(extra[k]) for i, k in enumerate(sorted(extra)[:32])}
        # Check the same process again before reconciling two RPC results.
        # A login change during the call invalidates the entire report.
        if account.get('email'):
            after = rpc(4, 'account/read', {'refreshToken': False}, 3).get('account')
            observed = email(after.get('email')) if isinstance(after, dict) else None
            if not observed or observed.casefold() != account['email'].casefold():
                print(json.dumps({'mode': 'identity', 'state': 'changed'}))
                sys.exit(0)
        print(json.dumps({'mode': 'cli', 'limits': limits, 'account': {'account': account}}))
except Exception:
    if identity_only or manual or not transcript():
        print(json.dumps({'error': 'Codex could not read quota. Check sign-in on this host.'}))
finally:
    proc.stdin.close()
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=1.0)
`, options.manual ? "1" : "0", options.conversationId ?? "", options.identityOnly ? "identity" : "quota");
}

/**
 * Parses stdout emitted by `buildCodexProbeScript` (tolerates MOTD lines).
 */
export function parseCodexCommandOutput(
  stdout: string,
  nowMs: number,
  isRemote: boolean,
): { readonly result: ProviderProbeResult; readonly cliMissing?: boolean } {
  const root = decodeLastJSONObject(stdout);
  if (!root) {
    return {
      result: unavailableResult(
        isRemote ? "Remote host returned no Codex quota" : "Codex returned no quota",
      ),
    };
  }
  if (typeof root.error === "string" && root.error.trim()) {
    const cliMissing =
      root.code === "codex_not_installed" ||
      root.code === "python_missing" ||
      root.error.toLowerCase().includes("not installed");
    return {
      result: unavailableResult(redactSensitiveText(root.error)),
      cliMissing,
    };
  }
  if (root.mode === "identity" && root.state === "changed") {
    return { result: { ...unavailableResult("Codex account changed during refresh. Try again."), invalidateAccount: true } };
  }
  if (root.mode === "identity" && root.state === "signed-out") {
    return { result: { ...unavailableResult("Sign in to Codex on this host to see subscription quota."), invalidateAccount: true } };
  }
  if (root.mode === "transcript") {
    if (typeof root.data !== "string") {
      return { result: unavailableResult("Codex returned no rate limits") };
    }
    const decoded = decodeBase64Utf8(root.data);
    if (!decoded) {
      return { result: unavailableResult("Codex transcript payload is unreadable") };
    }
    const report = parseCodexTranscriptJsonl(decoded, nowMs);
    return {
      result: report ?? unavailableResult("Codex returned no rate limits"),
    };
  }
  if (root.mode === "cli") {
    return {
      result: parseCodexRateLimitsPayload(root.limits, root.account, nowMs),
    };
  }
  return { result: unavailableResult("Codex returned no rate limits") };
}

async function readLocalCodexTranscriptFallback(
  ctx: ProviderProbeContext,
): Promise<ProviderProbeResult | null> {
  const fs = ctx.host.fs;
  if (!fs) return null;

  if (ctx.sessionPath) {
    const direct = await readRegularFileUtf8(fs, ctx.sessionPath, {
      tailBytes: CODEX_TRANSCRIPT_TAIL_BYTES,
    });
    if (direct) {
      const parsed = parseCodexTranscriptJsonl(direct.text, ctx.nowMs);
      if (parsed) return parsed;
    }
  }

  const codexHome =
    resolveEnvVar("CODEX_HOME", ctx.host.env) ??
    (() => {
      const home = resolveHomeDir(ctx.host.env);
      return home ? joinPath(home, ".codex") : null;
    })();
  if (!codexHome) return null;

  const sessionsDir = joinPath(codexHome, "sessions");
  const walked = await walkNonSymlinkFiles(fs, sessionsDir, {
    suffix: ".jsonl",
    maxFilesWalk: CODEX_TRANSCRIPT_MAX_FILES_WALK,
    skipHidden: true,
  });
  if (walked.length === 0) return null;

  const convId = ctx.conversationId?.trim();
  const ordered = convId
    ? [
        ...walked.filter((f) => f.name.includes(convId) || f.relativePath.includes(convId)),
        ...walked.filter((f) => !f.name.includes(convId) && !f.relativePath.includes(convId)),
      ]
    : walked;

  for (const entry of ordered.slice(0, CODEX_TRANSCRIPT_MAX_CANDIDATES)) {
    if (ctx.signal.aborted) return null;
    const file = await readRegularFileUtf8(fs, entry.path, {
      tailBytes: CODEX_TRANSCRIPT_TAIL_BYTES,
    });
    if (!file) continue;
    const parsed = parseCodexTranscriptJsonl(file.text, ctx.nowMs);
    if (parsed) return parsed;
  }
  return null;
}

export const codexQuotaProvider: QuotaProvider = {
  id: "codex",
  displayName: "Codex",
  defaultTtlMs: DEFAULT_QUOTA_TTL_MS,

  async checkAccount(ctx) {
    if (checkRemoteTargetConnection(ctx.target)) return { state: "unknown" };
    const query = buildCodexProbeScript({ manual: false, identityOnly: true });
    const output = await ctx.host.runCommand(ctx.target, ["/bin/sh", "-c", query], {
      timeoutMs: 10_000, signal: ctx.signal,
    });
    if (!output || output.code !== 0) return { state: "unknown" };
    const info = decodeLastJSONObject(output.stdout);
    if (info?.mode !== "identity") return { state: "unknown" };
    if (info.state === "signed-out") return { state: "signed-out" };
    const accountId = normalizeAccountId(info.email);
    return accountId ? { state: "verified", accountId } : { state: "unknown" };
  },

  async probe(ctx: ProviderProbeContext): Promise<ProviderProbeResult> {
    const connGuard = checkRemoteTargetConnection(ctx.target);
    if (connGuard) return connGuard;

    const isRemote = ctx.target.kind === "remote";
    const script = buildCodexProbeScript({
      manual: ctx.manual,
      conversationId: ctx.conversationId,
    });

    try {
      const exec = await ctx.host.runCommand(ctx.target, ["/bin/sh", "-c", script], {
        timeoutMs: isRemote ? DEFAULT_REMOTE_TIMEOUT_MS : DEFAULT_LOCAL_TIMEOUT_MS,
        signal: ctx.signal,
      });

      if (exec === null) {
        return unavailableResult("Active pane target changed during Codex probe");
      }

      if (exec.stdout.trim()) {
        const { result, cliMissing } = parseCodexCommandOutput(
          exec.stdout,
          ctx.nowMs,
          isRemote,
        );
        if (result.availability === "available" || result.invalidateAccount) {
          return result;
        }
        // Local-only host.fs transcript fallback (remote MUST NEVER touch local FS).
        if (!isRemote && (!ctx.manual || cliMissing)) {
          const fallback = await readLocalCodexTranscriptFallback(ctx);
          if (fallback) return fallback;
        }
        return result;
      }

      if (exec.code !== 0) {
        if (!isRemote && !ctx.manual) {
          const fallback = await readLocalCodexTranscriptFallback(ctx);
          if (fallback) return fallback;
        }
        const reason =
          (isRemote
            ? `Remote Codex probe exited with ${exec.code}`
            : `Codex probe exited with ${exec.code}`);
        return unavailableResult(reason);
      }

      if (!isRemote && !ctx.manual) {
        const fallback = await readLocalCodexTranscriptFallback(ctx);
        if (fallback) return fallback;
      }
      return unavailableResult(
        isRemote ? "Remote host returned no Codex quota" : "Codex returned no quota",
      );
    } catch (err) {
      if (isRemote) {
        if (isLikelyDisconnectError(err)) {
          return disconnectedResult(
            "Unable to reach remote host for Codex quota",
          );
        }
        return unavailableResult(
          "Unable to read Codex quota from remote host",
        );
      }

      if (!ctx.manual) {
        const fallback = await readLocalCodexTranscriptFallback(ctx);
        if (fallback) return fallback;
      }
      return unavailableResult("Unable to read Codex quota");
    }
  },
};
