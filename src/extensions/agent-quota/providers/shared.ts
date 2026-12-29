// Shared provider utilities: PATH prelude, MOTD-tolerant JSON decoding,
// UTF-8/Base64 helpers, symlink-safe local FS reads, and secret redaction.

import type {
  HostDirEntry,
  HostEnvironment,
  HostFileStat,
  HostFileSystem,
  ProviderProbeResult,
  QuotaTarget,
} from "../types";

export interface WalkedFileEntry {
  readonly path: string;
  readonly relativePath: string;
  readonly name: string;
  readonly mtimeMs: number;
  readonly size: number;
}

export const DEFAULT_LOCAL_TIMEOUT_MS = 18_000;
export const DEFAULT_REMOTE_TIMEOUT_MS = 25_000;

/**
 * Single-quotes a string for POSIX `/bin/sh`.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Builds the POSIX PATH-resolution prelude ported from legacy AgentQuotaRemote.swift.
 * Prepends common macOS/Linux user tool paths and falls back to login-shell PATH
 * discovery using sentinel markers if `binary` is still not found.
 */
export function resolvePathPrelude(binary: string): string {
  const safeBin = shellQuote(binary);
  return [
    "unset SDKROOT",
    'PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.volta/bin:$HOME/.local/share/mise/shims:$HOME/.asdf/shims:$PATH"',
    "export PATH",
    `if ! command -v ${safeBin} >/dev/null 2>&1; then`,
    '  _omg_shell="${SHELL:-/bin/sh}"',
    '  if [ -x "$_omg_shell" ]; then',
    '    _omg_raw=$("$_omg_shell" -lc \'printf "__OMG_PATH_START__%s__OMG_PATH_END__" "$PATH"\' </dev/null 2>/dev/null || true)',
    '    case "$_omg_raw" in',
    "      *__OMG_PATH_START__*__OMG_PATH_END__*)",
    '        _omg_after="${_omg_raw#*__OMG_PATH_START__}"',
    '        _omg_login_path="${_omg_after%%__OMG_PATH_END__*}"',
    '        if [ -n "$_omg_login_path" ]; then',
    '          PATH="$_omg_login_path:$PATH"',
    "          export PATH",
    "        fi",
    "        ;;",
    "    esac",
    "  fi",
    "fi",
  ].join("\n");
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toFiniteNumber(value: unknown): number | null {
  if (typeof value !== "number") return null;
  return Number.isFinite(value) ? value : null;
}

export function toFiniteInt(value: unknown): number | null {
  if (typeof value !== "number") return null;
  return Number.isInteger(value) ? value : null;
}

/**
 * Decodes the last valid JSON object in `text`.
 * Tolerates MOTD banners, login-shell warnings, or stray lines before the payload.
 */
export function decodeLastJSONObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const direct: unknown = JSON.parse(trimmed);
    if (isPlainObject(direct)) return direct;
  } catch {
    // Fall through to reverse line scan.
  }

  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      continue;
    }
  }
  return null;
}

const textEncoder = new TextEncoder();
const textDecoderLenient = new TextDecoder("utf-8", { fatal: false });
const textDecoderFatal = new TextDecoder("utf-8", { fatal: true });

export function encodeUtf8(text: string): Uint8Array {
  return textEncoder.encode(text);
}

/**
 * Decodes UTF-8 bytes. When `dropPartialTrailingUtf8` is true (e.g. a 128 KiB
 * prefix read that may split a multi-byte sequence), trims up to 3 trailing bytes
 * before falling back to lenient decoding.
 */
export function decodeUtf8(bytes: Uint8Array, dropPartialTrailingUtf8 = false): string {
  if (bytes.byteLength === 0) return "";
  if (dropPartialTrailingUtf8) {
    const maxDrop = Math.min(3, bytes.byteLength);
    for (let drop = 0; drop <= maxDrop; drop++) {
      const slice = drop === 0 ? bytes : bytes.subarray(0, bytes.byteLength - drop);
      try {
        return textDecoderFatal.decode(slice);
      } catch {
        continue;
      }
    }
  }
  return textDecoderLenient.decode(bytes);
}

export function encodeBase64Utf8(text: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(text, "utf8").toString("base64");
  }
  const bytes = encodeUtf8(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export function decodeBase64Utf8(encoded: string): string | null {
  const compact = encoded.replace(/\s+/g, "");
  if (!compact || compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    return null;
  }
  try {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(compact, "base64").toString("utf8");
    }
    const binary = atob(compact);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return decodeUtf8(bytes);
  } catch {
    return null;
  }
}

/**
 * Redacts potential tokens, auth headers, cookies, JWTs, or secret key/value pairs
 * before any error message reaches UI state or logs.
 */
export function redactSensitiveText(text: string, maxLength = 240): string {
  let out = text
    // Authorization / Cookie / API key headers
    .replace(
      /\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*[^\r\n]+/gi,
      "$1: [REDACTED]",
    )
    // Bearer / Basic tokens
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 [REDACTED]")
    // JWTs (header.payload.signature)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    // Common vendor key prefixes
    .replace(
      /\b(sk-ant-[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{10,})\b/g,
      "[REDACTED]",
    )
    // JSON / query / env secret key-value assignments
    .replace(
      /((?:access|refresh|id|session|oauth|api|auth)[_-]?(?:token|key|secret)|password|passwd|client_secret)(["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi,
      "$1$2[REDACTED]",
    )
    .replace(/\s+/g, " ")
    .trim();

  if (out.length > maxLength) {
    out = `${out.slice(0, Math.max(1, maxLength - 1))}…`;
  }
  return out;
}

export function formatSafeErrorReason(err: unknown, fallback: string): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "";
  const cleaned = redactSensitiveText(raw);
  return cleaned || fallback;
}

export function joinPath(...segments: string[]): string {
  const filtered = segments.filter((s) => s.length > 0);
  if (filtered.length === 0) return "";
  const leadingSlash = filtered[0].startsWith("/");
  const parts: string[] = [];
  for (const seg of filtered) {
    for (const piece of seg.split("/")) {
      if (!piece || piece === ".") continue;
      parts.push(piece);
    }
  }
  return (leadingSlash ? "/" : "") + parts.join("/");
}

export function parentDirPath(filePath: string): string | null {
  const trimmed = filePath.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx < 0) return null;
  if (idx === 0) return "/";
  return trimmed.slice(0, idx);
}

export function resolveHomeDir(envInfo?: HostEnvironment): string | null {
  const fromHost = envInfo?.homeDir?.trim();
  if (fromHost) return fromHost;
  const fromEnv = envInfo?.env?.HOME?.trim();
  if (fromEnv) return fromEnv;
  return null;
}

export function resolveEnvVar(name: string, envInfo?: HostEnvironment): string | null {
  const raw = envInfo?.env?.[name]?.trim();
  return raw ? raw : null;
}

/**
 * Checks whether a directory exists and is NOT a symbolic link.
 */
export async function isSafeDirectory(
  fs: HostFileSystem,
  dirPath: string,
): Promise<boolean> {
  try {
    const stat = await fs.lstat(dirPath);
    return stat !== null && !stat.isSymbolicLink && stat.isDirectory;
  } catch {
    return false;
  }
}

/**
 * Reads a regular non-symlink file via `host.fs`.
 * Refuses symlinks (and optionally symlinked parent directory).
 * Supports either tail reading (`tailBytes`) or prefix reading (`maxBytes`).
 */
export async function readRegularFileBytes(
  fs: HostFileSystem,
  filePath: string,
  opts?: {
    readonly tailBytes?: number;
    readonly maxBytes?: number;
    readonly checkParentSymlink?: boolean;
  },
): Promise<{ readonly bytes: Uint8Array; readonly stat: HostFileStat } | null> {
  try {
    if (opts?.checkParentSymlink) {
      const parent = parentDirPath(filePath);
      if (parent) {
        const parentStat = await fs.lstat(parent);
        if (!parentStat || parentStat.isSymbolicLink || !parentStat.isDirectory) {
          return null;
        }
      }
    }
    const stat = await fs.lstat(filePath);
    if (!stat || stat.isSymbolicLink || !stat.isFile) {
      return null;
    }
    if (stat.size <= 0) {
      return { bytes: new Uint8Array(0), stat };
    }
    let readOpts: { readonly offset?: number; readonly maxBytes?: number } | undefined;
    if (opts?.tailBytes !== undefined && opts.tailBytes > 0) {
      const offset = stat.size > opts.tailBytes ? stat.size - opts.tailBytes : 0;
      readOpts = { offset, maxBytes: opts.tailBytes };
    } else if (opts?.maxBytes !== undefined && opts.maxBytes > 0) {
      readOpts = { offset: 0, maxBytes: opts.maxBytes };
    }
    const bytes = await fs.readFile(filePath, readOpts);
    if (!bytes) return null;
    return { bytes, stat };
  } catch {
    return null;
  }
}

export async function readRegularFileUtf8(
  fs: HostFileSystem,
  filePath: string,
  opts?: {
    readonly tailBytes?: number;
    readonly maxBytes?: number;
    readonly checkParentSymlink?: boolean;
    readonly dropPartialTrailingUtf8?: boolean;
  },
): Promise<{ readonly text: string; readonly stat: HostFileStat } | null> {
  const result = await readRegularFileBytes(fs, filePath, opts);
  if (!result) return null;
  return {
    text: decodeUtf8(result.bytes, opts?.dropPartialTrailingUtf8 === true),
    stat: result.stat,
  };
}

/**
 * Walks a directory tree without following symlinks, collecting regular files
 * matching `suffix`, sorted descending by `mtimeMs`.
 */
export async function walkNonSymlinkFiles(
  fs: HostFileSystem,
  rootDir: string,
  opts: {
    readonly suffix: string;
    readonly maxFilesWalk: number;
    readonly skipHidden?: boolean;
  },
): Promise<WalkedFileEntry[]> {
  if (!(await isSafeDirectory(fs, rootDir))) {
    return [];
  }
  const skipHidden = opts.skipHidden !== false;
  const results: WalkedFileEntry[] = [];
  const stack: Array<{ dir: string; rel: string }> = [{ dir: rootDir, rel: "" }];
  let inspected = 0;

  while (stack.length > 0 && inspected < opts.maxFilesWalk) {
    const current = stack.pop();
    if (!current) break;

    let entries: readonly HostDirEntry[];
    try {
      entries = await fs.readdir(current.dir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (inspected >= opts.maxFilesWalk) break;
      if (!entry.name || entry.isSymbolicLink) continue;
      if (skipHidden && entry.name.startsWith(".")) continue;

      const fullPath = joinPath(current.dir, entry.name);
      const relativePath = current.rel ? `${current.rel}/${entry.name}` : entry.name;

      if (entry.isDirectory) {
        if (await isSafeDirectory(fs, fullPath)) {
          stack.push({ dir: fullPath, rel: relativePath });
        }
        continue;
      }

      inspected += 1;
      if (!entry.name.endsWith(opts.suffix)) continue;

      try {
        const stat = await fs.lstat(fullPath);
        if (!stat || stat.isSymbolicLink || !stat.isFile) continue;
        results.push({
          path: fullPath,
          relativePath,
          name: entry.name,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
      } catch {
        continue;
      }
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

/**
 * Classifies whether a remote execution error represents a disconnected transport.
 */
export function isLikelyDisconnectError(err: unknown): boolean {
  const msg = (
    err instanceof Error ? err.message : typeof err === "string" ? err : ""
  ).toLowerCase();
  if (!msg) return false;
  return (
    msg.includes("disconnect") ||
    msg.includes("connection refused") ||
    msg.includes("connection reset") ||
    msg.includes("connection closed") ||
    msg.includes("broken pipe") ||
    msg.includes("unreachable") ||
    msg.includes("session gone") ||
    msg.includes("ssh") ||
    msg.includes("transport") ||
    msg.includes("not connected")
  );
}

/**
 * Enforces the remote-isolation guardrail before probing: a disconnected or
 * connecting remote target MUST return a disconnected result and NEVER fall back
 * to local host files or local CLIs.
 */
export function checkRemoteTargetConnection(target: QuotaTarget): ProviderProbeResult | null {
  if (target.kind !== "remote") return null;
  if (target.connectionState === "disconnected") {
    return {
      availability: "disconnected",
      disconnected: true,
      reason: "Remote host is disconnected",
    };
  }
  if (target.connectionState === "connecting") {
    return {
      availability: "disconnected",
      disconnected: true,
      reason: "Connecting to remote host…",
    };
  }
  return null;
}

export function unavailableResult(reason: string): ProviderProbeResult {
  return {
    availability: "unavailable",
    reason: redactSensitiveText(reason) || "Quota unavailable",
  };
}

export function disconnectedResult(reason: string): ProviderProbeResult {
  return {
    availability: "disconnected",
    disconnected: true,
    reason: redactSensitiveText(reason) || "Remote host disconnected",
  };
}
