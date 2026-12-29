// Claude Code subscription quota provider.
//
// STRICTLY PASSIVE & READ-ONLY:
// - NEVER auto-installs, modifies, or overwrites `~/.claude/settings.json` / `statusLine`.
// - NEVER reads Keychain entries, OAuth tokens, or calls `api.anthropic.com`.
// - Discovers the newest valid `claude-usage.json` across plugin & OMG/Rex cache dirs
//   (skipping symlinks), resolves passive email from `~/.claude.json` (`oauthAccount.emailAddress`),
//   and inspects `settings.json` read-only (`absent` / `installed` / `foreign` / `unreadable`).
// - Remote targets probe strictly via a read-only `host.runCommand` script and NEVER
//   fall back to local files.

import {
  DEFAULT_QUOTA_TTL_MS,
  DEFAULT_REMOTE_CLAUDE_TTL_MS,
  buildQuotaWindow,
  formatPlanLabel,
  normalizeAccountId,
  parseISO8601ToMs,
  parseTimestampToMs,
} from "../format";
import type {
  AgentQuotaWindow,
  ClaudeStatusLineState,
  HostEnvironment,
  HostFileSystem,
  PassiveIdentityResult,
  ProviderPassiveContext,
  ProviderProbeContext,
  ProviderProbeResult,
  QuotaProvider,
} from "../types";
import {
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
  shellQuote,
  toFiniteNumber,
  unavailableResult,
} from "./shared";

export const CLAUDE_OMG_MARKER = "omg-claude-quota";
export const CLAUDE_REX_MARKER = "rex-agent-quota-claude";

export interface ClaudeSettingsInspection {
  readonly state: ClaudeStatusLineState;
  readonly command?: string;
}

/**
 * Pure read-only inspection of Claude Code's `settings.json` contents.
 * Never mutates settings; detects `absent`, `installed`, `foreign`, and `unreadable`.
 */
export function parseClaudeSettingsReadOnly(raw: string | null): ClaudeSettingsInspection {
  if (raw === null) {
    return { state: "absent" };
  }
  let root: unknown;
  try {
    root = JSON.parse(raw);
  } catch {
    return { state: "unreadable" };
  }
  if (!isPlainObject(root)) {
    return { state: "unreadable" };
  }
  const statusLine = isPlainObject(root.statusLine) ? root.statusLine : null;
  const command = typeof statusLine?.command === "string" ? statusLine.command : null;
  if (!command) {
    return { state: "absent" };
  }
  if (command.includes(CLAUDE_OMG_MARKER) || command.includes(CLAUDE_REX_MARKER)) {
    return { state: "installed", command };
  }
  return { state: "foreign", command };
}

/**
 * Pure parser for a passive `claude-usage.json` statusLine snapshot.
 * Supports both Unix epoch seconds and ISO-8601 strings in `resets_at`.
 */
export function parseClaudeStatusLinePayload(
  raw: string,
  options: {
    readonly accountEmail?: string | null;
    readonly nowMs: number;
    readonly fileMtimeMs?: number;
  },
): ProviderProbeResult {
  let root: unknown;
  try {
    root = JSON.parse(raw);
  } catch {
    return unavailableResult("Claude status line cache is unreadable");
  }
  if (!isPlainObject(root)) {
    return unavailableResult("Claude status line cache is unreadable");
  }

  const limits = isPlainObject(root.rate_limits) ? root.rate_limits : null;
  if (!limits) {
    return unavailableResult("This Claude plan does not report rate limits");
  }

  const specs = [
    { key: "five_hour", kind: "session" as const, label: "5-hour", shortLabel: "5h" },
    { key: "seven_day", kind: "weekly" as const, label: "Weekly", shortLabel: "wk" },
  ];

  const windows: AgentQuotaWindow[] = [];
  for (const spec of specs) {
    const entry = limits[spec.key];
    if (!isPlainObject(entry)) continue;
    const used = toFiniteNumber(entry.used_percentage);
    const resetsAt = parseTimestampToMs(entry.resets_at);
    windows.push(
      buildQuotaWindow({
        id: spec.key,
        label: spec.label,
        shortLabel: spec.shortLabel,
        kind: spec.kind,
        isEnabled: true,
        usedPercent: used ?? undefined,
        resetsAt,
      }),
    );
  }

  if (windows.length === 0) {
    return unavailableResult("Claude reported no rate limits");
  }

  const trimmedEmail =
    typeof options.accountEmail === "string" && options.accountEmail.trim()
      ? options.accountEmail.trim()
      : undefined;
  const accountId = normalizeAccountId(trimmedEmail);

  const model = isPlainObject(root.model) ? root.model : null;
  const modelDisplay =
    typeof model?.display_name === "string" && model.display_name.trim()
      ? model.display_name.trim()
      : undefined;

  const planLabel = formatPlanLabel(root.subscription_type);
  const lastSuccessAt =
    parseISO8601ToMs(root.recorded_at) ??
    (typeof options.fileMtimeMs === "number" &&
    Number.isFinite(options.fileMtimeMs) &&
    options.fileMtimeMs > 0
      ? Math.round(options.fileMtimeMs)
      : options.nowMs);

  return {
    availability: "available",
    source: "status_line",
    provenance: "live",
    ...(planLabel ? { planLabel } : {}),
    ...(accountId && trimmedEmail
      ? {
          accountEmail: trimmedEmail,
          accountId,
          accountDisplayLabel: trimmedEmail,
          identityConfidence: "verified" as const,
        }
      : {
          ...(modelDisplay ? { accountDisplayLabel: modelDisplay } : {}),
          identityConfidence: "unconfirmed" as const,
        }),
    windows,
    lastSuccessAt,
  };
}

export function resolveClaudeConfigDir(envInfo?: HostEnvironment): string | null {
  const configured = resolveEnvVar("CLAUDE_CONFIG_DIR", envInfo);
  if (configured) return configured;
  const home = resolveHomeDir(envInfo);
  return home ? joinPath(home, ".claude") : null;
}

/**
 * Returns deduplicated passive read-only candidate paths for `claude-usage.json`.
 */
export function claudeUsageCandidatePaths(envInfo?: HostEnvironment): string[] {
  const home = resolveHomeDir(envInfo);
  const xdg =
    resolveEnvVar("XDG_CACHE_HOME", envInfo) ??
    (home ? joinPath(home, ".cache") : null);

  const candidates: string[] = [];
  const pushUnique = (p: string | null) => {
    if (!p || candidates.includes(p)) return;
    candidates.push(p);
  };

  if (envInfo?.cacheDir?.trim()) {
    pushUnique(joinPath(envInfo.cacheDir.trim(), "claude-usage.json"));
  }
  if (home) {
    pushUnique(
      joinPath(home, "Library", "Application Support", "OMG", "AgentQuota", "claude-usage.json"),
    );
    pushUnique(
      joinPath(
        home,
        "Library",
        "Application Support",
        "OMG Dev",
        "AgentQuota",
        "claude-usage.json",
      ),
    );
    pushUnique(
      joinPath(
        home,
        "Library",
        "Application Support",
        "OMG Dev Workspace",
        "AgentQuota",
        "claude-usage.json",
      ),
    );
  }
  if (xdg) {
    pushUnique(joinPath(xdg, "oh-my-ghostty", "agent-quota", "claude-usage.json"));
    pushUnique(joinPath(xdg, "rex-agent-quota", "claude-usage.json"));
  }
  return candidates;
}

export async function readLocalClaudeAccountEmail(
  fs: HostFileSystem,
  envInfo?: HostEnvironment,
): Promise<string | null> {
  const home = resolveHomeDir(envInfo);
  const configDir = resolveClaudeConfigDir(envInfo);
  const candidates: string[] = [];
  if (home) candidates.push(joinPath(home, ".claude.json"));
  if (configDir) {
    const alt = joinPath(configDir, ".claude.json");
    if (!candidates.includes(alt)) candidates.push(alt);
  }

  for (const candidate of candidates) {
    const file = await readRegularFileUtf8(fs, candidate);
    if (!file) continue;
    try {
      const root: unknown = JSON.parse(file.text);
      if (!isPlainObject(root) || !isPlainObject(root.oauthAccount)) continue;
      const email = root.oauthAccount.emailAddress;
      if (typeof email === "string" && normalizeAccountId(email)) {
        return email.trim();
      }
    } catch {
      continue;
    }
  }
  return null;
}

async function inspectLocalClaudeSettings(
  fs: HostFileSystem,
  envInfo?: HostEnvironment,
): Promise<ClaudeSettingsInspection> {
  const configDir = resolveClaudeConfigDir(envInfo);
  if (!configDir) return { state: "absent" };
  const settingsPath = joinPath(configDir, "settings.json");

  let stat = null;
  try {
    stat = await fs.lstat(settingsPath);
  } catch {
    return { state: "absent" };
  }
  if (!stat) return { state: "absent" };
  if (stat.isSymbolicLink || !stat.isFile) {
    return { state: "unreadable" };
  }
  const file = await readRegularFileUtf8(fs, settingsPath, { checkParentSymlink: true });
  if (!file) return { state: "unreadable" };
  return parseClaudeSettingsReadOnly(file.text);
}

/**
 * Builds the strictly read-only remote probe script for Claude Code.
 * Checks passive `claude-usage.json` caches (newest valid wins), passive
 * `~/.claude.json` email, and read-only `settings.json` statusLine state.
 * NEVER modifies `settings.json` or installs any script.
 */
export function buildClaudeRemoteProbeScript(): string {
  const omgMarker = shellQuote(CLAUDE_OMG_MARKER);
  const rexMarker = shellQuote(CLAUDE_REX_MARKER);

  const pythonCode = [
    "import base64, datetime, json, os, sys",
    "markers = (sys.argv[1], sys.argv[2])",
    "home = os.path.expanduser('~')",
    "claude_dir = os.environ.get('CLAUDE_CONFIG_DIR') or os.path.join(home, '.claude')",
    "settings_path = os.path.join(claude_dir, 'settings.json')",
    "xdg = os.environ.get('XDG_CACHE_HOME') or os.path.join(home, '.cache')",
    "settings_state = 'absent'",
    "foreign_command = None",
    "if os.path.islink(settings_path):",
    "    settings_state = 'unreadable'",
    "elif os.path.exists(settings_path):",
    "    try:",
    "        with open(settings_path, 'r', encoding='utf-8') as f:",
    "            root = json.load(f)",
    "        if not isinstance(root, dict):",
    "            settings_state = 'unreadable'",
    "        else:",
    "            sl = root.get('statusLine')",
    "            cmd = sl.get('command') if isinstance(sl, dict) and isinstance(sl.get('command'), str) else None",
    "            if not cmd:",
    "                settings_state = 'absent'",
    "            elif any(m in cmd for m in markers):",
    "                settings_state = 'installed'",
    "            else:",
    "                settings_state = 'foreign'",
    "                foreign_command = cmd",
    "    except Exception:",
    "        settings_state = 'unreadable'",
    "account_email = None",
    "for candidate in (os.path.join(home, '.claude.json'), os.path.join(claude_dir, '.claude.json')):",
    "    if os.path.islink(candidate) or not os.path.isfile(candidate):",
    "        continue",
    "    try:",
    "        with open(candidate, 'r', encoding='utf-8') as cf:",
    "            croot = json.load(cf)",
    "        oa = croot.get('oauthAccount') if isinstance(croot, dict) else None",
    "        email = oa.get('emailAddress') if isinstance(oa, dict) else None",
    "        if isinstance(email, str) and email.strip() and '@' in email.strip():",
    "            account_email = email.strip()",
    "            break",
    "    except Exception:",
    "        continue",
    "cache_candidates = [",
    "    os.path.join(xdg, 'oh-my-ghostty', 'agent-quota', 'claude-usage.json'),",
    "    os.path.join(xdg, 'rex-agent-quota', 'claude-usage.json'),",
    "    os.path.join(home, 'Library', 'Application Support', 'OMG', 'AgentQuota', 'claude-usage.json'),",
    "    os.path.join(home, 'Library', 'Application Support', 'OMG Dev', 'AgentQuota', 'claude-usage.json'),",
    "    os.path.join(home, 'Library', 'Application Support', 'OMG Dev Workspace', 'AgentQuota', 'claude-usage.json'),",
    "]",
    "def parse_rec_ts(obj, fallback):",
    "    rec = obj.get('recorded_at')",
    "    if isinstance(rec, str) and rec.strip():",
    "        s = rec.strip()",
    "        if s.endswith('Z'):",
    "            s = s[:-1] + '+00:00'",
    "        dot = s.find('.')",
    "        if dot > 0:",
    "            end = dot + 1",
    "            while end < len(s) and s[end].isdigit():",
    "                end += 1",
    "            if end - (dot + 1) > 6:",
    "                s = s[:dot + 7] + s[end:]",
    "        try:",
    "            return datetime.datetime.fromisoformat(s).timestamp()",
    "        except Exception:",
    "            pass",
    "    return fallback",
    "best = None",
    "for path in cache_candidates:",
    "    parent = os.path.dirname(path)",
    "    if os.path.islink(parent) or os.path.islink(path) or not os.path.isfile(path):",
    "        continue",
    "    try:",
    "        mtime = os.path.getmtime(path)",
    "        with open(path, 'rb') as f:",
    "            raw = f.read()",
    "        obj = json.loads(raw.decode('utf-8'))",
    "        rl = obj.get('rate_limits') if isinstance(obj, dict) else None",
    "        if not isinstance(rl, dict):",
    "            continue",
    "        if not (isinstance(rl.get('five_hour'), dict) or isinstance(rl.get('seven_day'), dict)):",
    "            continue",
    "        ts = parse_rec_ts(obj, mtime)",
    "        if best is None or ts >= best[0]:",
    "            best = (ts, mtime, raw)",
    "    except Exception:",
    "        continue",
    "if best is not None:",
    "    payload = {'state': 'ok', 'settings_state': settings_state, 'mtime_ms': int(best[1] * 1000), 'data': base64.b64encode(best[2]).decode('ascii')}",
    "    if account_email:",
    "        payload['account_email'] = account_email",
    "    print(json.dumps(payload))",
    "elif settings_state == 'installed':",
    "    print(json.dumps({'state': 'no_cache', 'settings_state': 'installed'}))",
    "else:",
    "    payload = {'state': 'not_installed', 'settings_state': settings_state}",
    "    if foreign_command:",
    "        payload['foreign_command'] = foreign_command",
    "    print(json.dumps(payload))",
  ].join("\n");

  return [
    "unset SDKROOT",
    'PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"',
    "export PATH",
    "if ! command -v python3 >/dev/null 2>&1; then",
    '  printf \'{"error":"python3 is not installed on remote host"}\\n\'',
    "  exit 0",
    "fi",
    `python3 -c ${shellQuote(pythonCode)} ${omgMarker} ${rexMarker}`,
  ].join("\n");
}

function normalizeSettingsState(raw: unknown): ClaudeStatusLineState {
  if (
    raw === "absent" ||
    raw === "installed" ||
    raw === "foreign" ||
    raw === "unreadable"
  ) {
    return raw;
  }
  return "absent";
}

/**
 * Parses stdout emitted by `buildClaudeRemoteProbeScript`.
 */
export function parseClaudeRemoteOutput(
  stdout: string,
  nowMs: number,
): ProviderProbeResult {
  const root = decodeLastJSONObject(stdout);
  if (!root) {
    return unavailableResult("Remote host returned no Claude quota");
  }
  if (typeof root.error === "string" && root.error.trim()) {
    return unavailableResult(redactSensitiveText(root.error));
  }

  const settingsState = normalizeSettingsState(root.settings_state);
  const foreignCommand =
    typeof root.foreign_command === "string" && root.foreign_command.trim()
      ? redactSensitiveText(root.foreign_command, 160)
      : undefined;

  switch (root.state) {
    case "not_installed":
      return {
        availability: "claude_status_line_not_enabled",
        claudeStatusLineState: settingsState,
        ...(settingsState === "foreign" && foreignCommand
          ? { claudeForeignCommand: foreignCommand }
          : {}),
      };
    case "no_cache":
      return {
        availability: "unavailable",
        reason: "Claude status line has not reported yet",
        claudeStatusLineState: "installed",
      };
    case "ok": {
      if (typeof root.data !== "string") {
        return unavailableResult("Claude status line cache is unreadable");
      }
      const decoded = decodeBase64Utf8(root.data);
      if (!decoded) {
        return unavailableResult("Claude status line cache is unreadable");
      }
      const accountEmail =
        typeof root.account_email === "string" ? root.account_email.trim() : null;
      const mtimeMs = toFiniteNumber(root.mtime_ms) ?? undefined;
      const parsed = parseClaudeStatusLinePayload(decoded, {
        accountEmail,
        nowMs,
        fileMtimeMs: mtimeMs,
      });
      return {
        ...parsed,
        claudeStatusLineState: settingsState,
      };
    }
    default:
      return unavailableResult("Claude status line cache is unreadable");
  }
}

export const claudeQuotaProvider: QuotaProvider = {
  id: "claude",
  displayName: "Claude",
  defaultTtlMs: DEFAULT_QUOTA_TTL_MS,
  remoteTtlMs: DEFAULT_REMOTE_CLAUDE_TTL_MS,
  localPassiveReadOnly: true,

  async resolvePassiveIdentity(
    ctx: ProviderPassiveContext,
  ): Promise<PassiveIdentityResult | null> {
    if (ctx.target.kind !== "local" || !ctx.host.fs) return null;
    const email = await readLocalClaudeAccountEmail(ctx.host.fs, ctx.host.env);
    if (!email) return null;
    const accountId = normalizeAccountId(email);
    if (!accountId) return null;
    return {
      email,
      accountId,
      confidence: "verified",
    };
  },

  async probe(ctx: ProviderProbeContext): Promise<ProviderProbeResult> {
    const connGuard = checkRemoteTargetConnection(ctx.target);
    if (connGuard) return connGuard;

    if (ctx.target.kind === "remote") {
      try {
        const exec = await ctx.host.runCommand(
          ctx.target,
          ["/bin/sh", "-c", buildClaudeRemoteProbeScript()],
          { timeoutMs: DEFAULT_REMOTE_TIMEOUT_MS, signal: ctx.signal },
        );
        if (exec === null) {
          return unavailableResult("Active pane target changed during Claude probe");
        }
        if (!exec.stdout.trim() && exec.code !== 0) {
          return unavailableResult(
            redactSensitiveText(exec.stderr) ||
              `Remote Claude probe exited with ${exec.code}`,
          );
        }
        return parseClaudeRemoteOutput(exec.stdout, ctx.nowMs);
      } catch (err) {
        if (isLikelyDisconnectError(err)) {
          return disconnectedResult(
            formatSafeErrorReason(err, "Unable to reach remote host for Claude quota"),
          );
        }
        return unavailableResult(
          formatSafeErrorReason(err, "Unable to read Claude quota from remote host"),
        );
      }
    }

    // Local strictly passive file discovery via host.fs (never modifies settings.json).
    const fs = ctx.host.fs;
    if (!fs) {
      return {
        availability: "claude_status_line_not_enabled",
        claudeStatusLineState: "absent",
      };
    }

    const accountEmail = await readLocalClaudeAccountEmail(fs, ctx.host.env);
    const candidates = claudeUsageCandidatePaths(ctx.host.env);

    let bestResult: ProviderProbeResult | null = null;
    let bestTs = -1;

    for (const candidatePath of candidates) {
      if (ctx.signal.aborted) break;
      const file = await readRegularFileUtf8(fs, candidatePath, {
        checkParentSymlink: true,
      });
      if (!file) continue;

      const parsed = parseClaudeStatusLinePayload(file.text, {
        accountEmail,
        nowMs: ctx.nowMs,
        fileMtimeMs: file.stat.mtimeMs,
      });
      if (parsed.availability !== "available") continue;
      const ts = parsed.lastSuccessAt ?? file.stat.mtimeMs;
      if (ts >= bestTs) {
        bestTs = ts;
        bestResult = parsed;
      }
    }

    const settings = await inspectLocalClaudeSettings(fs, ctx.host.env);
    if (bestResult) {
      return {
        ...bestResult,
        claudeStatusLineState: settings.state,
        ...(settings.state === "foreign" && settings.command
          ? { claudeForeignCommand: redactSensitiveText(settings.command, 160) }
          : {}),
      };
    }

    if (settings.state === "installed") {
      return {
        availability: "unavailable",
        reason: "Claude status line has not reported yet",
        claudeStatusLineState: "installed",
      };
    }

    return {
      availability: "claude_status_line_not_enabled",
      claudeStatusLineState: settings.state,
      ...(settings.state === "foreign" && settings.command
        ? { claudeForeignCommand: redactSensitiveText(settings.command, 160) }
        : {}),
    };
  },
};
