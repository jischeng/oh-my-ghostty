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
  isLikelyDisconnectError,
  isPlainObject,
  joinPath,
  readRegularFileUtf8,
  redactSensitiveText,
  resolveEnvVar,
  resolveHomeDir,
  toFiniteNumber,
  unavailableResult,
} from "./shared";
import { quotaProbe } from "./probe";

export const CLAUDE_OMG_MARKER = "omg-claude-quota";
export const CLAUDE_REX_MARKER = "rex-agent-quota-claude";

export interface ClaudeSettingsInspection {
  readonly state: ClaudeStatusLineState;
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
    return { state: "installed" };
  }
  return { state: "foreign" };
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
    provenance: "cached",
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
  if (home && !resolveEnvVar("CLAUDE_CONFIG_DIR", envInfo)) candidates.push(joinPath(home, ".claude.json"));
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
  return quotaProbe(String.raw`
import datetime
config = configured('CLAUDE_CONFIG_DIR', os.path.join(home, '.claude'))
xdg = configured('XDG_CACHE_HOME', os.path.join(home, '.cache'))
candidates = [
    os.path.join(xdg, 'oh-my-ghostty', 'agent-quota', 'claude-usage.json'),
    os.path.join(xdg, 'rex-agent-quota', 'claude-usage.json'),
]
for name in ('OMG', 'OMG Dev', 'OMG Dev Workspace'):
    candidates.append(os.path.join(home, 'Library', 'Application Support', name, 'AgentQuota', 'claude-usage.json'))

def account():
    # Only look up a profile when there is a report to display. A custom
    # config directory belongs to its own profile, never the default one.
    path = os.path.join(config if os.environ.get('CLAUDE_CONFIG_DIR') else home, '.claude.json')
    obj = read_json(path)
    profile = obj.get('oauthAccount') if obj else None
    return email(profile.get('emailAddress')) if isinstance(profile, dict) else None

def settings_state():
    path = os.path.join(config, 'settings.json')
    if not os.path.lexists(path):
        return 'absent'
    settings = read_json(path)
    if settings is None:
        return 'unreadable'
    status = settings.get('statusLine')
    cmd = status.get('command') if isinstance(status, dict) else None
    if not isinstance(cmd, str) or not cmd:
        return 'absent'
    # The actual command can contain credentials and must stay on this host.
    return 'installed' if any(marker in cmd for marker in sys.argv[1:]) else 'foreign'

best = None
for path in candidates:
    obj = read_json(path)
    rl = obj.get('rate_limits') if obj else None
    if not isinstance(rl, dict):
        continue
    limits = {}
    for key in ('five_hour', 'seven_day'):
        window = fields(rl.get(key), 'used_percentage resets_at')
        if window:
            limits[key] = window
    if not limits:
        continue
    data = fields(obj, 'recorded_at subscription_type')
    data['model'] = fields(obj.get('model'), 'display_name')
    data['rate_limits'] = limits
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        continue
    try:
        ts = datetime.datetime.fromisoformat(data['recorded_at'].replace('Z', '+00:00')).timestamp()
    except (KeyError, AttributeError, ValueError, OverflowError):
        ts = mtime
    if best is None or ts >= best[0]:
        best = (ts, mtime, data, email(obj.get('account_email')))
if best:
    current = account()
    if current and best[3] and current.casefold() != best[3].casefold():
        # Never relabel the previous user's windows with the new profile.
        print(json.dumps({'state': 'account_changed'}))
    else:
        print(json.dumps({'state': 'ok', 'mtime_ms': int(best[1] * 1000), 'data': pack(best[2]),
                          'account_email': best[3] or current, 'profile_only': not best[3]}))
else:
    state = settings_state()
    print(json.dumps({'state': 'no_cache' if state == 'installed' else 'not_installed', 'settings_state': state}))
`, CLAUDE_OMG_MARKER, CLAUDE_REX_MARKER);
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
    return unavailableResult("The host returned no Claude quota.");
  }
  if (typeof root.error === "string" && root.error.trim()) {
    return unavailableResult(redactSensitiveText(root.error));
  }

  const settingsState = normalizeSettingsState(root.settings_state);

  switch (root.state) {
    case "not_installed":
      return {
        availability: "claude_status_line_not_enabled",
        claudeStatusLineState: settingsState,
      };
    case "no_cache":
      return {
        availability: "unavailable",
        reason: "Claude status line has not reported yet",
        claudeStatusLineState: "installed",
      };
    case "account_changed":
      return { ...unavailableResult("Claude account changed. Waiting for a new status line report."), invalidateAccount: true };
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
        ...(parsed.accountId && root.profile_only === true ? { identityConfidence: "inferred" as const } : {}),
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
  inspectReport: true,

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

    // Nex supplies a pane-bound command runner on both hosts. Use the same
    // filtered probe locally when no private filesystem adapter is provided.
    if (ctx.target.kind === "remote" || !ctx.host.fs) {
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
            `Claude probe exited with ${exec.code}`,
          );
        }
        return parseClaudeRemoteOutput(exec.stdout, ctx.nowMs);
      } catch (err) {
        if (ctx.target.kind === "remote" && isLikelyDisconnectError(err)) {
          return disconnectedResult(
            "Unable to reach remote host for Claude quota",
          );
        }
        return unavailableResult(
          "Unable to read Claude quota on this host",
        );
      }
    }

    // Local strictly passive file discovery via host.fs (never modifies settings.json).
    const fs = ctx.host.fs;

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
    };
  },
};
