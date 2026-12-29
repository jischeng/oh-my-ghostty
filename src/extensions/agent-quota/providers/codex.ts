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
  formatSafeErrorReason,
  isLikelyDisconnectError,
  isPlainObject,
  joinPath,
  readRegularFileUtf8,
  redactSensitiveText,
  resolveEnvVar,
  resolveHomeDir,
  resolvePathPrelude,
  shellQuote,
  toFiniteInt,
  toFiniteNumber,
  unavailableResult,
  walkNonSymlinkFiles,
} from "./shared";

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
      provenance: "live",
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
  readonly conversationId?: string | null;
}): string {
  const manualFlag = options.manual ? "1" : "0";
  const convArg = shellQuote(options.conversationId ?? "");

  const pythonCode = [
    "import base64, json, os, selectors, subprocess, sys, time",
    "manual = sys.argv[1] == '1'",
    "conv_id = sys.argv[2] if len(sys.argv) > 2 else ''",
    "codex_bin = sys.argv[3] if len(sys.argv) > 3 else ''",
    "TAIL_BYTES = 256 * 1024",
    "MAX_WALK = 50000",
    "MAX_CANDIDATES = 20",
    "def scan_tail(path):",
    "    if os.path.islink(path):",
    "        return None",
    "    try:",
    "        with open(path, 'rb') as h:",
    "            h.seek(0, os.SEEK_END)",
    "            size = h.tell()",
    "            if size <= 0:",
    "                return None",
    "            h.seek(max(0, size - TAIL_BYTES))",
    "            tail = h.read()",
    "    except OSError:",
    "        return None",
    "    for raw_line in reversed(tail.splitlines()):",
    "        if b'rate_limits' not in raw_line:",
    "            continue",
    "        try:",
    "            obj = json.loads(raw_line)",
    "        except Exception:",
    "            continue",
    "        if not isinstance(obj, dict):",
    "            continue",
    "        payload = obj.get('payload') if isinstance(obj.get('payload'), dict) else None",
    "        rl = (payload.get('rate_limits') if payload else None) or obj.get('rate_limits')",
    "        if not isinstance(rl, dict):",
    "            continue",
    "        def has_window(slot):",
    "            w = rl.get(slot)",
    "            if not isinstance(w, dict):",
    "                return False",
    "            return any(w.get(k) is not None for k in ('usedPercent', 'used_percent', 'resetsAt', 'resets_at'))",
    "        if has_window('primary') or has_window('secondary'):",
    "            return raw_line",
    "    return None",
    "def find_transcript_rate_limits():",
    "    codex_home = os.environ.get('CODEX_HOME') or os.path.join(os.path.expanduser('~'), '.codex')",
    "    sessions_dir = os.path.join(codex_home, 'sessions')",
    "    if os.path.islink(sessions_dir) or not os.path.isdir(sessions_dir):",
    "        return None",
    "    named = []",
    "    others = []",
    "    inspected = 0",
    "    for root, dirs, files in os.walk(sessions_dir, followlinks=False):",
    "        dirs[:] = [d for d in dirs if not d.startswith('.') and not os.path.islink(os.path.join(root, d))]",
    "        for name in files:",
    "            inspected += 1",
    "            if inspected > MAX_WALK:",
    "                break",
    "            if not name.endswith('.jsonl'):",
    "                continue",
    "            path = os.path.join(root, name)",
    "            if os.path.islink(path):",
    "                continue",
    "            try:",
    "                mtime = os.path.getmtime(path)",
    "            except OSError:",
    "                continue",
    "            rel = path[len(sessions_dir):]",
    "            if conv_id and (conv_id in name or conv_id in rel):",
    "                named.append((mtime, path))",
    "            else:",
    "                others.append((mtime, path))",
    "        if inspected > MAX_WALK:",
    "            break",
    "    named.sort(key=lambda x: x[0], reverse=True)",
    "    others.sort(key=lambda x: x[0], reverse=True)",
    "    for _, path in (named + others)[:MAX_CANDIDATES]:",
    "        line = scan_tail(path)",
    "        if line:",
    "            return line",
    "    return None",
    "def rpc_call(proc, sel, buf_state, req_id, method, params, timeout=10.0):",
    "    req = json.dumps({'jsonrpc': '2.0', 'id': req_id, 'method': method, 'params': params}) + '\\n'",
    "    proc.stdin.write(req.encode('utf-8'))",
    "    proc.stdin.flush()",
    "    deadline = time.monotonic() + timeout",
    "    while time.monotonic() < deadline:",
    "        while b'\\n' in buf_state[0]:",
    "            line, buf_state[0] = buf_state[0].split(b'\\n', 1)",
    "            line = line.strip()",
    "            if not line:",
    "                continue",
    "            try:",
    "                obj = json.loads(line)",
    "            except Exception:",
    "                continue",
    "            if isinstance(obj, dict) and obj.get('id') == req_id:",
    "                if isinstance(obj.get('error'), dict):",
    "                    raise RuntimeError(obj['error'].get('message') or 'codex app-server returned an error')",
    "                return obj.get('result')",
    "        remaining = deadline - time.monotonic()",
    "        if remaining <= 0 or not sel.select(remaining):",
    "            break",
    "        chunk = os.read(proc.stdout.fileno(), 65536)",
    "        if not chunk:",
    "            break",
    "        buf_state[0] += chunk",
    "    raise RuntimeError('codex app-server did not answer ' + method)",
    "def emit_transcript_fallback(allow_on_manual=False):",
    "    if manual and not allow_on_manual:",
    "        return False",
    "    line = find_transcript_rate_limits()",
    "    if line:",
    "        print(json.dumps({'mode': 'transcript', 'data': base64.b64encode(line).decode('ascii')}))",
    "        return True",
    "    return False",
    "if not codex_bin:",
    "    if emit_transcript_fallback(allow_on_manual=True):",
    "        sys.exit(0)",
    "    print(json.dumps({'error': 'codex is not installed', 'code': 'codex_not_installed'}))",
    "    sys.exit(0)",
    "proc = subprocess.Popen([codex_bin, 'app-server'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)",
    "sel = selectors.DefaultSelector()",
    "sel.register(proc.stdout, selectors.EVENT_READ)",
    "try:",
    "    buf_state = [b'']",
    "    rpc_call(proc, sel, buf_state, 1, 'initialize', {'clientInfo': {'name': 'omg', 'title': 'Oh My Ghostty', 'version': '1'}}, timeout=8.0)",
    "    limits = rpc_call(proc, sel, buf_state, 2, 'account/rateLimits/read', {'excludeResetCreditDetails': True}, timeout=8.0)",
    "    try:",
    "        account = rpc_call(proc, sel, buf_state, 3, 'account/read', {}, timeout=4.0)",
    "    except Exception:",
    "        account = None",
    "    print(json.dumps({'mode': 'cli', 'limits': limits, 'account': account}))",
    "except Exception as exc:",
    "    if not emit_transcript_fallback(allow_on_manual=False):",
    "        print(json.dumps({'error': str(exc)}))",
    "finally:",
    "    try:",
    "        sel.close()",
    "    except Exception:",
    "        pass",
    "    try:",
    "        proc.stdin.close()",
    "    except Exception:",
    "        pass",
    "    if proc.poll() is None:",
    "        proc.terminate()",
    "        try:",
    "            proc.wait(timeout=0.5)",
    "        except subprocess.TimeoutExpired:",
    "            proc.kill()",
    "            proc.wait(timeout=1.0)",
  ].join("\n");

  return [
    resolvePathPrelude("codex"),
    "_omg_bin=$(command -v codex 2>/dev/null || true)",
    "if ! command -v python3 >/dev/null 2>&1; then",
    '  printf \'{"error":"python3 is not installed","code":"python_missing"}\\n\'',
    "  exit 0",
    "fi",
    `python3 -c ${shellQuote(pythonCode)} ${manualFlag} ${convArg} "$_omg_bin"`,
  ].join("\n");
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
        if (result.availability === "available") {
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
          redactSensitiveText(exec.stderr) ||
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
            formatSafeErrorReason(err, "Unable to reach remote host for Codex quota"),
          );
        }
        return unavailableResult(
          formatSafeErrorReason(err, "Unable to read Codex quota from remote host"),
        );
      }

      if (!ctx.manual) {
        const fallback = await readLocalCodexTranscriptFallback(ctx);
        if (fallback) return fallback;
      }
      return unavailableResult(formatSafeErrorReason(err, "Unable to read Codex quota"));
    }
  },
};
