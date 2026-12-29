// Antigravity subscription quota provider.
//
// Safety & manual-trigger guardrails:
// - Respects `settings.antigravityManualQuota` (true by default): automatic inspect
//   returns `awaiting_manual_trigger` without spawning `agy`.
// - Explicit manual refresh (or auto when `antigravityManualQuota === false`) runs
//   `agy usage --json` ONLY — NEVER runs `agy -p` or any paid model inference prompt,
//   NEVER reads OAuth tokens, and NEVER calls vendor HTTP endpoints directly.
// - Passive identity from `cli.log` / `app_storage.json` is tagged `"inferred"`
//   (strictly isolated per host); ONLY email returned directly by `agy usage --json`
//   or observed from the active terminal startup banner is tagged `"verified"`.

import {
  DEFAULT_QUOTA_TTL_MS,
  buildQuotaWindow,
  formatAntigravityPlanLabel,
  normalizeAccountId,
  normalizeAntigravityGroupName,
  parseISO8601ToMs,
  usedPercentFromRemainingFraction,
} from "../format";
import type {
  AgentQuotaWindow,
  HostEnvironment,
  HostFileSystem,
  PassiveIdentityResult,
  ProviderPassiveContext,
  ProviderProbeContext,
  ProviderProbeResult,
  QuotaBannerObservation,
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
  isSafeDirectory,
  joinPath,
  readRegularFileUtf8,
  redactSensitiveText,
  resolveHomeDir,
  resolvePathPrelude,
  shellQuote,
  toFiniteNumber,
  unavailableResult,
} from "./shared";

export const ANTIGRAVITY_LOG_PREFIX_BYTES = 128 * 1024;
export const ANTIGRAVITY_MAX_LOG_FILES = 5;

function antigravityWindowKind(windowLabel: string): QuotaWindowKind {
  const normalized = windowLabel.trim().toLowerCase();
  if (normalized === "5h") return "session";
  if (normalized === "weekly") return "weekly";
  return "other";
}

function antigravityShortLabel(group: string, windowLabel: string): string {
  const trimmed = windowLabel.trim();
  const lower = trimmed.toLowerCase();
  const period = lower === "weekly" ? "wk" : lower === "monthly" ? "mo" : trimmed;
  return group ? `${group} ${period}` : period;
}

/**
 * Pure parser for `agy usage --json` output.
 * Converts `remaining_fraction` (0..1) to canonical `usedPercent` once, strips
 * `"Google AI "` from plan labels, normalizes `"Claude and GPT Models"` -> `"Claude/GPT"`,
 * keeps disabled/missing buckets as `isEnabled: false`, and differentiates verified CLI
 * email vs passive inferred email.
 */
export function parseAntigravityUsagePayload(
  raw: string,
  options: {
    readonly passiveAccountEmail?: string | null;
    readonly nowMs: number;
  },
): ProviderProbeResult {
  let root: unknown;
  try {
    root = JSON.parse(raw);
  } catch {
    return unavailableResult("agy returned no JSON");
  }
  if (!isPlainObject(root)) {
    return unavailableResult("agy returned no JSON");
  }

  if (root.status !== "SUCCESS") {
    const rawReason =
      (typeof root.error === "string" && root.error) ||
      (typeof root.response === "string" && root.response) ||
      (typeof root.status === "string" && root.status) ||
      "agy usage failed";
    return unavailableResult(redactSensitiveText(rawReason));
  }

  const command = isPlainObject(root.command) ? root.command : null;
  const payload = command && isPlainObject(command.data) ? command.data : null;
  const groups = payload && Array.isArray(payload.groups) ? payload.groups : null;
  if (!groups) {
    return unavailableResult("agy reported no quota");
  }

  const includeGroupInShort = groups.length > 1;
  const windows: AgentQuotaWindow[] = [];

  for (const groupEntry of groups) {
    if (!isPlainObject(groupEntry)) continue;
    const groupName = normalizeAntigravityGroupName(groupEntry.name);
    const buckets = Array.isArray(groupEntry.buckets) ? groupEntry.buckets : [];

    for (const bucket of buckets) {
      if (!isPlainObject(bucket)) continue;
      const id = typeof bucket.id === "string" ? bucket.id.trim() : "";
      if (!id) continue;

      const windowText = typeof bucket.window === "string" ? bucket.window.trim() : "";
      const label = groupName ? `${groupName} · ${windowText}` : windowText;
      const shortLabel = antigravityShortLabel(
        includeGroupInShort ? groupName : "",
        windowText,
      );
      const kind = antigravityWindowKind(windowText);
      const disabled = bucket.disabled === true;
      const remainingFraction = toFiniteNumber(bucket.remaining_fraction);

      if (disabled || remainingFraction === null) {
        windows.push(
          buildQuotaWindow({
            id,
            label,
            shortLabel,
            kind,
            group: groupName || undefined,
            isEnabled: false,
          }),
        );
        continue;
      }

      const usedPercent = usedPercentFromRemainingFraction(remainingFraction);
      const resetsAt = parseISO8601ToMs(bucket.reset_time);
      windows.push(
        buildQuotaWindow({
          id,
          label,
          shortLabel,
          kind,
          group: groupName || undefined,
          isEnabled: true,
          usedPercent,
          resetsAt,
        }),
      );
    }
  }

  if (windows.length === 0) {
    return unavailableResult("agy reported no quota");
  }

  const directRawAccount =
    (typeof payload?.email === "string" && payload.email.trim()) ||
    (typeof payload?.account === "string" && payload.account.trim()) ||
    (typeof root.email === "string" && root.email.trim()) ||
    undefined;
  const directAccountId = normalizeAccountId(directRawAccount);

  const passiveRawAccount =
    typeof options.passiveAccountEmail === "string" && options.passiveAccountEmail.trim()
      ? options.passiveAccountEmail.trim()
      : undefined;
  const passiveAccountId = normalizeAccountId(passiveRawAccount);

  const rawPlan =
    (typeof payload?.tier === "string" && payload.tier) ||
    (typeof payload?.plan === "string" && payload.plan) ||
    (typeof root.tier === "string" && root.tier) ||
    (typeof root.plan === "string" && root.plan) ||
    undefined;
  const planLabel = formatAntigravityPlanLabel(rawPlan);

  let identityFields: Pick<
    ProviderProbeResult,
    "accountEmail" | "accountId" | "accountDisplayLabel" | "identityConfidence"
  >;
  if (directAccountId && directRawAccount) {
    identityFields = {
      accountEmail: directRawAccount,
      accountId: directAccountId,
      accountDisplayLabel: directRawAccount,
      identityConfidence: "verified",
    };
  } else if (passiveAccountId && passiveRawAccount) {
    identityFields = {
      accountEmail: passiveRawAccount,
      accountId: passiveAccountId,
      accountDisplayLabel: passiveRawAccount,
      identityConfidence: "inferred",
    };
  } else {
    identityFields = {
      identityConfidence: "unconfirmed",
    };
  }

  return {
    availability: "available",
    source: "cli",
    provenance: "live",
    ...(planLabel ? { planLabel } : {}),
    ...identityFields,
    windows,
    lastSuccessAt: options.nowMs,
  };
}

const APPLY_AUTH_RE = /applyAuthResult:\s*email=([^,\s]+)/;
const AUTH_SUCCESS_RE = /authenticated successfully as\s+(\S+)/;

/**
 * Extracts the latest signed-in Antigravity email from non-secret CLI log text.
 * Scans in reverse so the most recent login wins.
 */
export function parseAntigravityEmailFromLog(text: string): string | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    const m1 = APPLY_AUTH_RE.exec(line);
    if (m1?.[1] && normalizeAccountId(m1[1])) {
      return m1[1].trim();
    }
    const m2 = AUTH_SUCCESS_RE.exec(line);
    if (m2?.[1] && normalizeAccountId(m2[1])) {
      return m2[1].trim();
    }
  }
  return null;
}

/**
 * Extracts `agy.onboarding.lastLoginUsername` from Antigravity desktop `app_storage.json`.
 */
export function parseAntigravityAppStorageEmail(raw: string): string | null {
  try {
    const root: unknown = JSON.parse(raw);
    if (!isPlainObject(root)) return null;
    const val = root["agy.onboarding.lastLoginUsername"];
    if (typeof val === "string" && normalizeAccountId(val)) {
      return val.trim();
    }
  } catch {
    return null;
  }
  return null;
}

function parseBannerAccountLine(line: string): QuotaBannerObservation | null {
  const openParen = line.indexOf("(");
  const closeParen = line.lastIndexOf(")");
  if (openParen <= 0 || closeParen <= openParen) return null;

  const email = line.slice(0, openParen).trim();
  const accountId = normalizeAccountId(email);
  if (!accountId) return null;

  const rawPlan = line.slice(openParen + 1, closeParen).trim();
  if (!rawPlan) return null;
  const planLabel = formatAntigravityPlanLabel(rawPlan);
  if (!planLabel) return null;

  return {
    provider: "antigravity",
    email,
    accountId,
    planLabel,
    confidence: "verified",
  };
}

/**
 * Parses the startup banner rendered by `agy` in terminal scrollback/viewport:
 * ```
 * Antigravity CLI 1.5.24
 * user@example.com (Google AI Ultra)
 * ```
 * Keeps the latest banner occurrence (supports plan upgrade/downgrade and 8 KiB
 * chunk-straddling scrollback buffers).
 */
export function parseAntigravityBannerText(text: string): QuotaBannerObservation | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  let latest: QuotaBannerObservation | null = null;

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("Antigravity CLI")) continue;
    const searchEnd = Math.min(lines.length, i + 4);
    for (let j = i + 1; j < searchEnd; j++) {
      const candidate = lines[j];
      if (!candidate) continue;
      const parsed = parseBannerAccountLine(candidate);
      if (parsed) {
        latest = parsed;
        break;
      }
    }
  }
  return latest;
}

export async function readLocalAntigravityPassiveEmail(
  fs: HostFileSystem,
  envInfo?: HostEnvironment,
): Promise<string | null> {
  const home = resolveHomeDir(envInfo);
  if (!home) return null;

  const cliDir = joinPath(home, ".gemini", "antigravity-cli");
  const candidates: string[] = [joinPath(cliDir, "cli.log")];

  const logDir = joinPath(cliDir, "log");
  if (await isSafeDirectory(fs, logDir)) {
    try {
      const entries = await fs.readdir(logDir);
      const datedLogs: Array<{ path: string; mtimeMs: number }> = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink || entry.isDirectory) continue;
        if (!entry.name.startsWith("cli-") || !entry.name.endsWith(".log")) continue;
        const fullPath = joinPath(logDir, entry.name);
        const stat = await fs.lstat(fullPath);
        if (!stat || stat.isSymbolicLink || !stat.isFile) continue;
        datedLogs.push({ path: fullPath, mtimeMs: stat.mtimeMs });
      }
      datedLogs.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const log of datedLogs.slice(0, ANTIGRAVITY_MAX_LOG_FILES)) {
        candidates.push(log.path);
      }
    } catch {
      // Ignore unreadable log directory.
    }
  }

  for (const candidate of candidates) {
    const file = await readRegularFileUtf8(fs, candidate, {
      maxBytes: ANTIGRAVITY_LOG_PREFIX_BYTES,
      dropPartialTrailingUtf8: true,
    });
    if (!file) continue;
    const email = parseAntigravityEmailFromLog(file.text);
    if (email) return email;
  }

  const storageCandidates = [
    joinPath(home, "Library", "Application Support", "Antigravity", "app_storage.json"),
    joinPath(home, ".config", "Antigravity", "app_storage.json"),
  ];
  for (const storagePath of storageCandidates) {
    const file = await readRegularFileUtf8(fs, storagePath);
    if (!file) continue;
    const email = parseAntigravityAppStorageEmail(file.text);
    if (email) return email;
  }
  return null;
}

/**
 * Builds the strictly read-only `/bin/sh -c` probe script for Antigravity (`agy usage --json`).
 */
export function buildAntigravityProbeScript(): string {
  const pythonCode = [
    "import base64, glob, json, os, re, subprocess, sys",
    "def detect_email():",
    "    home = os.path.expanduser('~')",
    "    cli_dir = os.path.join(home, '.gemini', 'antigravity-cli')",
    "    candidates = [os.path.join(cli_dir, 'cli.log')]",
    "    log_files = [p for p in glob.glob(os.path.join(cli_dir, 'log', 'cli-*.log')) if not os.path.islink(p)]",
    "    log_files.sort(key=lambda p: os.path.getmtime(p) if os.path.exists(p) else 0, reverse=True)",
    "    candidates.extend(log_files[:5])",
    "    patterns = (",
    "        re.compile(r'applyAuthResult:\\s*email=([^,\\s]+@[^,\\s]+)'),",
    "        re.compile(r'authenticated successfully as\\s+([^\\s]+@[^\\s]+)'),",
    "    )",
    "    for path in candidates:",
    "        if os.path.islink(path) or not os.path.isfile(path):",
    "            continue",
    "        try:",
    "            with open(path, 'rb') as f:",
    "                raw = f.read(128 * 1024)",
    "            text = raw.decode('utf-8', errors='ignore')",
    "        except OSError:",
    "            continue",
    "        for line in reversed(text.splitlines()):",
    "            for pat in patterns:",
    "                m = pat.search(line)",
    "                if m:",
    "                    return m.group(1).strip()",
    "    for storage in (",
    "        os.path.join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json'),",
    "        os.path.join(home, '.config', 'Antigravity', 'app_storage.json'),",
    "    ):",
    "        if os.path.islink(storage) or not os.path.isfile(storage):",
    "            continue",
    "        try:",
    "            with open(storage, 'r', encoding='utf-8') as f:",
    "                obj = json.load(f)",
    "            val = obj.get('agy.onboarding.lastLoginUsername') if isinstance(obj, dict) else None",
    "            if isinstance(val, str) and '@' in val.strip():",
    "                return val.strip()",
    "        except Exception:",
    "            continue",
    "    return None",
    "try:",
    "    res = subprocess.run([sys.argv[1], 'usage', '--json'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20)",
    "    if res.returncode != 0:",
    "        print(json.dumps({'omg_error': 'agy exited with %d' % res.returncode}))",
    "    else:",
    "        payload = {'omg_agy_data': base64.b64encode(res.stdout).decode('ascii')}",
    "        email = detect_email()",
    "        if email:",
    "            payload['account_email'] = email",
    "        print(json.dumps(payload))",
    "except subprocess.TimeoutExpired:",
    "    print(json.dumps({'omg_error': 'agy timed out'}))",
    "except Exception as exc:",
    "    print(json.dumps({'omg_error': str(exc)}))",
  ].join("\n");

  return [
    resolvePathPrelude("agy"),
    "_omg_bin=$(command -v agy 2>/dev/null || true)",
    'if [ -z "$_omg_bin" ]; then',
    '  printf \'{"omg_error":"agy is not installed"}\\n\'',
    "  exit 0",
    "fi",
    "if command -v python3 >/dev/null 2>&1; then",
    `  python3 -c ${shellQuote(pythonCode)} "$_omg_bin"`,
    "else",
    '  "$_omg_bin" usage --json </dev/null 2>/dev/null || printf \'{"omg_error":"agy usage failed"}\\n\'',
    "fi",
  ].join("\n");
}

/**
 * Parses stdout emitted by `buildAntigravityProbeScript` (supports both wrapped
 * base64 payload and raw `agy usage --json` fallback when python3 is absent).
 */
export function parseAntigravityCommandOutput(
  stdout: string,
  options: {
    readonly fallbackPassiveEmail?: string | null;
    readonly nowMs: number;
  },
): ProviderProbeResult {
  const root = decodeLastJSONObject(stdout);
  if (root) {
    if (typeof root.omg_error === "string" && root.omg_error.trim()) {
      return unavailableResult(redactSensitiveText(root.omg_error));
    }
    if (typeof root.omg_agy_data === "string") {
      const decoded = decodeBase64Utf8(root.omg_agy_data);
      if (!decoded) {
        return unavailableResult("agy usage payload is unreadable");
      }
      const scriptEmail =
        typeof root.account_email === "string" && root.account_email.trim()
          ? root.account_email.trim()
          : null;
      return parseAntigravityUsagePayload(decoded, {
        passiveAccountEmail: scriptEmail ?? options.fallbackPassiveEmail,
        nowMs: options.nowMs,
      });
    }
  }
  return parseAntigravityUsagePayload(stdout, {
    passiveAccountEmail: options.fallbackPassiveEmail,
    nowMs: options.nowMs,
  });
}

export const antigravityQuotaProvider: QuotaProvider = {
  id: "antigravity",
  displayName: "Antigravity",
  defaultTtlMs: DEFAULT_QUOTA_TTL_MS,
  manualOnlySettingAware: true,

  async resolvePassiveIdentity(
    ctx: ProviderPassiveContext,
  ): Promise<PassiveIdentityResult | null> {
    if (ctx.target.kind !== "local" || !ctx.host.fs) return null;
    const email = await readLocalAntigravityPassiveEmail(ctx.host.fs, ctx.host.env);
    if (!email) return null;
    const accountId = normalizeAccountId(email);
    if (!accountId) return null;
    return {
      email,
      accountId,
      confidence: "inferred",
    };
  },

  parseViewportBanner(text: string): QuotaBannerObservation | null {
    return parseAntigravityBannerText(text);
  },

  async probe(ctx: ProviderProbeContext): Promise<ProviderProbeResult> {
    const connGuard = checkRemoteTargetConnection(ctx.target);
    if (connGuard) return connGuard;

    if (!ctx.manual && ctx.settings.antigravityManualQuota) {
      return { availability: "awaiting_manual_trigger" };
    }

    const isRemote = ctx.target.kind === "remote";
    const script = buildAntigravityProbeScript();

    try {
      const exec = await ctx.host.runCommand(ctx.target, ["/bin/sh", "-c", script], {
        timeoutMs: isRemote ? DEFAULT_REMOTE_TIMEOUT_MS : DEFAULT_LOCAL_TIMEOUT_MS,
        signal: ctx.signal,
      });
      if (exec === null) {
        return unavailableResult("Active pane target changed during Antigravity probe");
      }
      if (!exec.stdout.trim() && exec.code !== 0) {
        return unavailableResult(
          redactSensitiveText(exec.stderr) ||
            (isRemote
              ? `Remote Antigravity probe exited with ${exec.code}`
              : `agy exited with ${exec.code}`),
        );
      }

      const fallbackPassiveEmail =
        !isRemote && ctx.host.fs
          ? await readLocalAntigravityPassiveEmail(ctx.host.fs, ctx.host.env)
          : null;

      return parseAntigravityCommandOutput(exec.stdout, {
        fallbackPassiveEmail,
        nowMs: ctx.nowMs,
      });
    } catch (err) {
      if (isRemote) {
        if (isLikelyDisconnectError(err)) {
          return disconnectedResult(
            formatSafeErrorReason(err, "Unable to reach remote host for Antigravity quota"),
          );
        }
        return unavailableResult(
          formatSafeErrorReason(err, "Unable to read Antigravity quota from remote host"),
        );
      }
      return unavailableResult(formatSafeErrorReason(err, "Unable to read Antigravity quota"));
    }
  },
};
