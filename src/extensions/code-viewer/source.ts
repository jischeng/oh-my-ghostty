// Target-scoped bounded file reader & Git diff loader for OMG 1.0's Code Viewer & Diff Viewer.
// Enforces `ExecPane`'s 1 MiB stdout+stderr cap via POSIX chunked reads and strict target isolation:
// remote errors NEVER fall back to local execution or local filesystem access.

import { runPaneCommand } from "../../nex/actions";
import type { CommandResult, PaneTarget } from "../../nex/target";
import type { Change, Commit, Repository, Run } from "../git/repository";
import { detectLanguage, inspectPatch } from "./diffModel";
import {
  DEFAULT_CHUNK_BYTES,
  DEFAULT_DIFF_FULL_CONTEXT_MAX_BYTES,
  DEFAULT_MAX_BYTES,
  type DiffFileStatus,
  type DiffFileSummary,
  type FileLoadError,
  type LoadedFile,
  type LoadFileOptions,
  type LoadFileResult,
  type LoadGitDiffOptions,
  type LoadGitDiffResult,
  type ViewerSource,
  type ViewerSourceInput,
} from "./types";

/** Hard ceiling for a single `ExecPane` chunk read (safely under `ExecPane`'s 1 MiB combined cap). */
const MAX_SAFE_CHUNK_BYTES = 768 * 1024;
/** Maximum bytes fetched in a single `git show` blob call for full-context diff mode. */
const MAX_SINGLE_GIT_BLOB_BYTES = 768 * 1024;
/** Standard POSIX `dd` block size (64 KiB). */
const DD_BLOCK_SIZE = 65_536;
/** Leading byte window inspected for binary detection (never depends on external `file` binary). */
const BINARY_PROBE_BYTES = 8 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;

const EXEC_LIMIT_MARKER = "\x1eOMG-EXEC-LIMIT\x1f";
const EXEC_UNSUPPORTED_MARKER = "\x1eOMG-EXEC-UNSUPPORTED\x1f";
const EXEC_TRANSPORT_MARKER = "\x1eOMG-EXEC-TRANSPORT\x1f";

const COMMIT_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_BASE = [
  "git",
  "--no-pager",
  "--no-optional-locks",
  "--literal-pathspecs",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "color.ui=false",
  "-c",
  "log.showSignature=false",
];
const GIT_DIFF_FLAGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-relative",
  "--unified=3",
  "--no-color-moved",
];

// Single-RTT fast path: validates existence, directory, regular-file (prevents FIFO/device hangs),
// readability, prints `<totalBytes>\0`, and streams the first bounded chunk via `dd < "$1"`.
const POSIX_PROBE_AND_READ_SCRIPT =
  'if [ ! -e "$1" ]; then exit 2; ' +
  'elif [ -d "$1" ]; then exit 3; ' +
  'elif [ ! -f "$1" ]; then exit 5; ' +
  'elif [ ! -r "$1" ]; then exit 4; ' +
  'else ' +
  'sz=$(wc -c < "$1" | tr -d "[:space:]") || exit 4; ' +
  'printf "%s\\0" "$sz"; ' +
  'if [ "$2" -gt 0 ]; then exec dd bs="$3" count="$2" < "$1" 2>/dev/null; fi; ' +
  "fi";

// Bounded continuation chunk read; verifies path still exists and is readable.
const POSIX_CHUNK_READ_SCRIPT =
  'if [ ! -e "$1" ]; then exit 2; ' +
  'elif [ ! -f "$1" ]; then exit 5; ' +
  'elif [ ! -r "$1" ]; then exit 4; ' +
  'else exec dd bs="$3" skip="$2" count="$4" < "$1" 2>/dev/null; fi';

const lossyDecoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

// Internal runner supporting custom timeoutMs for PaneTarget-backed sources without altering custom mock `Run` arity.
const timedRunners = new WeakMap<ViewerSource, (argv: string[], timeoutMs: number) => ReturnType<Run>>();

// ---------------------------------------------------------------------------
// 1. Target-scoped ViewerSource constructors
// ---------------------------------------------------------------------------

/** Builds a target-scoped `ViewerSource` bound strictly to one live `PaneTarget`. */
export function createPaneViewerSource(target: PaneTarget): ViewerSource {
  const remote = target.location !== "Local";
  const host = target.location === "Local" ? "Local" : target.location.Ssh.host;
  const locationKey =
    target.location === "Local"
      ? "local"
      : ["ssh", target.location.Ssh.host, target.location.Ssh.session];
  const id = JSON.stringify([
    target.serverGeneration,
    target.pane,
    locationKey,
    target.generation,
    target.cwd,
  ]);
  const runWithTimeout = (argv: string[], timeoutMs: number) =>
    runPaneCommand(target, argv, timeoutMs);
  const source: ViewerSource = {
    id,
    host,
    remote,
    cwd: target.cwd,
    pane: target.pane,
    generation: target.generation,
    serverGeneration: target.serverGeneration,
    run: (argv: string[]) => runWithTimeout(argv, DEFAULT_COMMAND_TIMEOUT_MS),
  };
  timedRunners.set(source, runWithTimeout);
  return source;
}

/** Normalizes a `GitSource` or `ViewerSource` into a `ViewerSource` with a stable `id`. */
export function normalizeViewerSource(source: ViewerSourceInput): ViewerSource {
  if ("id" in source && typeof source.id === "string" && source.id.length > 0) {
    return source;
  }
  const id = JSON.stringify([source.remote ? "remote" : "local", source.host, source.cwd]);
  return {
    id,
    host: source.host,
    remote: source.remote,
    cwd: source.cwd,
    run: source.run,
  };
}

/** Resolves the effective viewer source; a live `PaneTarget` takes precedence over `source`. */
export function resolveViewerSource(
  target?: PaneTarget | null,
  source?: ViewerSourceInput | null,
): ViewerSource | null {
  if (target) return createPaneViewerSource(target);
  if (source) return normalizeViewerSource(source);
  return null;
}

// ---------------------------------------------------------------------------
// 2. Command execution & error classification (ZERO remote->local fallback)
// ---------------------------------------------------------------------------

type ExecOutcome =
  | { kind: "ok"; result: CommandResult }
  | { kind: "stale" }
  | { kind: "aborted" }
  | { kind: "error"; error: FileLoadError };

function decodeStderr(bytes: number[]): string {
  if (!bytes || bytes.length === 0) return "";
  return lossyDecoder
    .decode(new Uint8Array(bytes))
    .replace(/\x1eOMG-EXEC-[A-Z-]+\x1f/g, "")
    .trim();
}

function rawStderr(bytes: number[]): string {
  if (!bytes || bytes.length === 0) return "";
  return lossyDecoder.decode(new Uint8Array(bytes));
}

function hostSuffix(source: ViewerSource): string {
  return source.remote ? ` on ${source.host}` : "";
}

function mapThrownError(
  source: ViewerSource,
  err: unknown,
  path?: string,
): { stale: true } | { stale: false; error: FileLoadError } {
  const raw = err instanceof Error ? err.message : String(err);
  const msg = raw.trim() || "Command execution failed.";

  if (/pane closed|connection or directory changed/i.test(msg)) {
    return { stale: true };
  }
  if (/timed?\s*out|timeout/i.test(msg)) {
    return {
      stale: false,
      error: {
        code: "timeout",
        message: `Command timed out${hostSuffix(source)}: ${msg}`,
        path,
      },
    };
  }
  if (/exceeded 1 mib|output.*limit|OMG-EXEC-LIMIT/i.test(msg)) {
    return {
      stale: false,
      error: {
        code: "limit_exceeded",
        message: `Command output exceeded 1 MiB limit${hostSuffix(source)}.`,
        path,
      },
    };
  }
  if (
    source.remote ||
    /relay offline|exec unsupported|transport failed|ssh|disconnected|broken pipe|connection/i.test(
      msg,
    )
  ) {
    return {
      stale: false,
      error: {
        code: "remote_error",
        message: source.remote && !msg.includes(source.host)
          ? `Remote command failed on ${source.host}: ${msg}`
          : msg,
        path,
      },
    };
  }
  return {
    stale: false,
    error: {
      code: "unknown",
      message: msg,
      path,
    },
  };
}

function mapRemoteExitMarker(
  source: ViewerSource,
  result: CommandResult,
  path?: string,
): FileLoadError | null {
  const rawErr = rawStderr(result.stderr);
  const cleanErr = decodeStderr(result.stderr);

  if (result.code === 252 || rawErr.includes(EXEC_LIMIT_MARKER)) {
    return {
      code: "limit_exceeded",
      message: `Pane command output exceeded 1 MiB limit${hostSuffix(source)}.`,
      path,
    };
  }
  if (result.code === 253 || rawErr.includes(EXEC_UNSUPPORTED_MARKER)) {
    return {
      code: "remote_error",
      message: `SSH relay offline or remote exec unsupported${hostSuffix(source)}.`,
      path,
    };
  }
  if (
    (source.remote && result.code === 255) ||
    rawErr.includes(EXEC_TRANSPORT_MARKER)
  ) {
    const detail = cleanErr ? `: ${cleanErr.slice(0, 240)}` : "";
    return {
      code: "remote_error",
      message: `SSH transport failed${hostSuffix(source)}${detail}`,
      path,
    };
  }
  return null;
}

async function execSource(
  source: ViewerSource,
  argv: string[],
  opts: { timeoutMs?: number; signal?: AbortSignal; isStale?: () => boolean; path?: string },
): Promise<ExecOutcome> {
  if (opts.isStale?.()) return { kind: "stale" };
  if (opts.signal?.aborted) return { kind: "aborted" };

  const runner = timedRunners.get(source);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  let result: CommandResult | null;
  try {
    result = runner ? await runner(argv, timeoutMs) : await source.run(argv);
  } catch (err) {
    if (opts.isStale?.()) return { kind: "stale" };
    if (opts.signal?.aborted) return { kind: "aborted" };
    const mapped = mapThrownError(source, err, opts.path);
    return mapped.stale ? { kind: "stale" } : { kind: "error", error: mapped.error };
  }

  if (opts.isStale?.() || result === null) return { kind: "stale" };
  if (opts.signal?.aborted) return { kind: "aborted" };

  return { kind: "ok", result };
}

function abortedError(path?: string): FileLoadError {
  return { code: "aborted", message: "Operation was cancelled.", path };
}

// ---------------------------------------------------------------------------
// 3. Raw binary detection, UTF-8 boundary holdback, and incremental stats
// ---------------------------------------------------------------------------

function isBinaryBytes(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.length, BINARY_PROBE_BYTES);
  if (sampleLen === 0) return false;
  let suspiciousControls = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = bytes[i]!;
    if (b === 0x00) return true;
    // Allow standard whitespace (\t, \n, \v, \f, \r) and ANSI ESC (0x1B).
    if (b < 0x09 || (b >= 0x0e && b <= 0x1a) || (b >= 0x1c && b <= 0x1f) || b === 0x7f) {
      suspiciousControls++;
    }
  }
  return sampleLen >= 16 && suspiciousControls / sampleLen > 0.1;
}

/**
 * Counts trailing bytes (0..3) that belong to an incomplete multibyte UTF-8 sequence.
 * Used when more file bytes follow, so chunk/truncation boundaries never split a CJK/Emoji glyph.
 */
function trailingIncompleteUtf8Bytes(bytes: Uint8Array): number {
  const len = bytes.length;
  if (len === 0) return 0;
  const last = bytes[len - 1]!;
  if (last < 0x80) return 0;

  let back = 0;
  while (back < 3 && back < len) {
    const b = bytes[len - 1 - back]!;
    if (b >= 0x80 && b <= 0xbf) {
      back++;
    } else {
      break;
    }
  }

  const leadIdx = len - 1 - back;
  if (leadIdx < 0) return 0;
  const lead = bytes[leadIdx]!;
  if (lead < 0xc2 || lead > 0xf4) return 0;

  const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
  const available = len - leadIdx;
  return available < expected ? available : 0;
}

interface IncrementalTextStats {
  hasAnyChar: boolean;
  pendingNewline: boolean;
  lineCount: number;
  currentLineLen: number;
  maxLineLength: number;
}

function initStatsFromExisting(existing?: LoadedFile): IncrementalTextStats {
  if (!existing || !existing.content) {
    return {
      hasAnyChar: false,
      pendingNewline: false,
      lineCount: 0,
      currentLineLen: 0,
      maxLineLength: 0,
    };
  }
  const text = existing.content;
  const pendingNewline = text.endsWith("\n");
  let currentLineLen = 0;
  if (!pendingNewline) {
    const lastNl = text.lastIndexOf("\n");
    for (let i = lastNl + 1; i < text.length; i++) {
      if (text.charCodeAt(i) !== 13) currentLineLen++;
    }
  }
  return {
    hasAnyChar: true,
    pendingNewline,
    lineCount: existing.lineCount,
    currentLineLen,
    maxLineLength: existing.maxLineLength,
  };
}

function updateStats(stats: IncrementalTextStats, piece: string): void {
  for (let i = 0; i < piece.length; i++) {
    const code = piece.charCodeAt(i);
    if (!stats.hasAnyChar) {
      stats.hasAnyChar = true;
      stats.lineCount = 1;
    } else if (stats.pendingNewline) {
      stats.lineCount++;
      stats.pendingNewline = false;
    }
    if (code === 10) {
      if (stats.currentLineLen > stats.maxLineLength) {
        stats.maxLineLength = stats.currentLineLen;
      }
      stats.currentLineLen = 0;
      stats.pendingNewline = true;
    } else if (code !== 13) {
      stats.currentLineLen++;
    }
  }
  if (stats.currentLineLen > stats.maxLineLength) {
    stats.maxLineLength = stats.currentLineLen;
  }
}

interface DdPlan {
  blockSize: number;
  skipBlocks: number;
  countBlocks: number;
  leadTrim: number;
  sliceLen: number;
}

function planDdRead(offset: number, wantBytes: number): DdPlan {
  if (wantBytes <= 0) {
    return { blockSize: DD_BLOCK_SIZE, skipBlocks: 0, countBlocks: 0, leadTrim: 0, sliceLen: 0 };
  }
  const cappedWant = Math.min(wantBytes, MAX_SAFE_CHUNK_BYTES);
  const blockSize =
    offset >= DD_BLOCK_SIZE || cappedWant >= DD_BLOCK_SIZE
      ? DD_BLOCK_SIZE
      : Math.max(1, cappedWant);
  const skipBlocks = Math.floor(offset / blockSize);
  const leadTrim = offset - skipBlocks * blockSize;
  const maxBlocks = Math.max(1, Math.floor(MAX_SAFE_CHUNK_BYTES / blockSize));
  const neededBlocks = Math.ceil((leadTrim + cappedWant) / blockSize);
  const countBlocks = Math.min(maxBlocks, neededBlocks);
  const maxReadable = Math.max(1, countBlocks * blockSize - leadTrim);
  const sliceLen = Math.min(cappedWant, maxReadable);
  return { blockSize, skipBlocks, countBlocks, leadTrim, sliceLen };
}

function mapFileProbeExit(
  source: ViewerSource,
  result: CommandResult,
  path: string,
): FileLoadError {
  const remoteMarker = mapRemoteExitMarker(source, result, path);
  if (remoteMarker) return remoteMarker;

  switch (result.code) {
    case 2:
      return {
        code: "not_found",
        message: `File not found${hostSuffix(source)}: ${path}`,
        path,
      };
    case 3:
      return {
        code: "is_directory",
        message: `Path is a directory: ${path}`,
        path,
      };
    case 4:
      return {
        code: "permission_denied",
        message: `Permission denied reading ${path}${hostSuffix(source)}.`,
        path,
      };
    case 5:
      return {
        code: "not_regular",
        message: `Cannot preview non-regular file (FIFO, socket, or device): ${path}`,
        path,
      };
    default: {
      const stderr = decodeStderr(result.stderr);
      return {
        code: source.remote ? "remote_error" : "unknown",
        message:
          stderr.slice(0, 240) ||
          `Failed to read ${path}${hostSuffix(source)} (exit code ${result.code}).`,
        path,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Bounded chunked file loader (`loadFileBounded`)
// ---------------------------------------------------------------------------

/** Reads a file on `source` in bounded POSIX chunks (`<= 512 KiB` default, capped under 1 MiB). */
export async function loadFileBounded(
  source: ViewerSource,
  path: string,
  options?: LoadFileOptions,
): Promise<LoadFileResult> {
  if (options?.isStale?.()) return { ok: false, stale: true };
  if (options?.signal?.aborted) return { ok: false, error: abortedError(path) };
  if (!path || path.includes("\0")) {
    return {
      ok: false,
      error: { code: "not_found", message: "Invalid file path.", path },
    };
  }

  const maxBytes = Math.max(0, Math.floor(options?.maxBytes ?? DEFAULT_MAX_BYTES));
  const requestedChunk = Math.floor(options?.chunkBytes ?? DEFAULT_CHUNK_BYTES);
  const chunkBytes = Math.max(
    1,
    Math.min(requestedChunk > 0 ? requestedChunk : DEFAULT_CHUNK_BYTES, MAX_SAFE_CHUNK_BYTES),
  );
  const language = options?.language ?? detectLanguage(path);
  const existing = options?.existing;

  if (existing && (!existing.truncated || existing.bytesLoaded >= maxBytes)) {
    return { ok: true, file: existing };
  }

  const stats = initStatsFromExisting(existing);
  const parts: string[] = existing && existing.content ? [existing.content] : [];
  let bytesLoaded = existing?.bytesLoaded ?? 0;
  let totalBytes = existing?.totalBytes ?? 0;
  let lossy = existing?.encoding === "utf-8-lossy";
  let pendingTail: Uint8Array = new Uint8Array(0);

  // Strip UTF-8 BOM only at byte 0; keep U+FEFF mid-file when continuing via `existing`.
  const streamDecoder = new TextDecoder("utf-8", {
    fatal: false,
    ignoreBOM: Boolean(existing),
  });
  const strictValidator = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  });

  const appendBytes = (rawChunk: Uint8Array, hasMoreInFile: boolean, isFinalStep: boolean) => {
    let combined: Uint8Array;
    if (pendingTail.length > 0) {
      combined = new Uint8Array(pendingTail.length + rawChunk.length);
      combined.set(pendingTail, 0);
      combined.set(rawChunk, pendingTail.length);
      pendingTail = new Uint8Array(0);
    } else {
      combined = rawChunk;
    }

    let toDecode = combined;
    if (hasMoreInFile && combined.length > 0) {
      const incomplete = trailingIncompleteUtf8Bytes(combined);
      // Avoid zero-progress holdback if the entire allowed read is < 4 bytes.
      if (incomplete > 0 && (bytesLoaded + combined.length - incomplete > 0 || !isFinalStep)) {
        pendingTail = combined.slice(combined.length - incomplete);
        toDecode = combined.subarray(0, combined.length - incomplete);
      }
    }

    if (toDecode.length > 0) {
      if (!lossy) {
        try {
          strictValidator.decode(toDecode, { stream: !isFinalStep || hasMoreInFile });
        } catch {
          lossy = true;
        }
      }
      const text = streamDecoder.decode(toDecode, { stream: !isFinalStep || hasMoreInFile });
      if (text) {
        parts.push(text);
        updateStats(stats, text);
      }
      bytesLoaded += toDecode.length;
    }

    if (isFinalStep && !hasMoreInFile) {
      if (pendingTail.length > 0) {
        lossy = true;
        const tailText = streamDecoder.decode(pendingTail, { stream: false });
        if (tailText) {
          parts.push(tailText);
          updateStats(stats, tailText);
        }
        bytesLoaded += pendingTail.length;
        pendingTail = new Uint8Array(0);
      } else {
        const flushed = streamDecoder.decode();
        if (flushed) {
          parts.push(flushed);
          updateStats(stats, flushed);
        }
      }
    }
  };

  const buildSnapshot = (truncated: boolean): LoadedFile => ({
    path,
    content: parts.join(""),
    bytesLoaded,
    totalBytes: Math.max(totalBytes, bytesLoaded),
    truncated,
    binary: false,
    lineCount: stats.lineCount,
    language,
    maxLineLength: stats.maxLineLength,
    encoding: lossy ? "utf-8-lossy" : "utf-8",
    remote: source.remote,
    host: source.host,
  });

  let readOffset = bytesLoaded;

  // Step 1: Single-RTT fast path when starting fresh (probe metadata + first chunk together).
  if (!existing) {
    const firstWant = Math.min(chunkBytes, maxBytes);
    const plan = planDdRead(0, firstWant);
    const argv = [
      "sh",
      "-c",
      POSIX_PROBE_AND_READ_SCRIPT,
      "_",
      path,
      String(plan.countBlocks),
      String(plan.blockSize),
    ];
    const outcome = await execSource(source, argv, {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
      isStale: options?.isStale,
      path,
    });
    if (outcome.kind === "stale") return { ok: false, stale: true };
    if (outcome.kind === "aborted") return { ok: false, error: abortedError(path) };
    if (outcome.kind === "error") return { ok: false, error: outcome.error };

    if (outcome.result.code !== 0) {
      return { ok: false, error: mapFileProbeExit(source, outcome.result, path) };
    }

    const stdoutBytes = new Uint8Array(outcome.result.stdout);
    const nulIdx = stdoutBytes.indexOf(0);
    if (nulIdx < 0) {
      return {
        ok: false,
        error: {
          code: source.remote ? "remote_error" : "unknown",
          message: `Malformed file size response reading ${path}${hostSuffix(source)}.`,
          path,
        },
      };
    }

    const sizeText = lossyDecoder.decode(stdoutBytes.subarray(0, nulIdx)).trim();
    if (!/^\d+$/.test(sizeText)) {
      return {
        ok: false,
        error: {
          code: source.remote ? "remote_error" : "unknown",
          message: `Invalid file size "${sizeText}" reading ${path}${hostSuffix(source)}.`,
          path,
        },
      };
    }
    totalBytes = Number(sizeText);

    const rawBody = stdoutBytes.subarray(nulIdx + 1);
    const firstChunk =
      plan.sliceLen > 0 && rawBody.length > plan.sliceLen
        ? rawBody.subarray(0, plan.sliceLen)
        : rawBody;

    if (isBinaryBytes(firstChunk)) {
      return {
        ok: false,
        error: {
          code: "binary",
          message: "Binary file cannot be displayed as text.",
          path,
          totalBytes,
        },
      };
    }

    readOffset = firstChunk.length;
    const moreAfterFirst = readOffset < totalBytes;
    const doneAfterFirst = !moreAfterFirst || readOffset >= maxBytes || firstWant === 0;
    appendBytes(firstChunk, moreAfterFirst, doneAfterFirst);

    if (doneAfterFirst) {
      return { ok: true, file: buildSnapshot(bytesLoaded < totalBytes) };
    }
    options?.onProgress?.(buildSnapshot(true));
  }

  // Step 2: Bounded continuation chunks up to `min(totalBytes, maxBytes)`.
  while (readOffset < maxBytes && readOffset < totalBytes) {
    if (options?.isStale?.()) return { ok: false, stale: true };
    if (options?.signal?.aborted) return { ok: false, error: abortedError(path) };

    const remainingTarget = Math.min(maxBytes, totalBytes) - readOffset;
    const want = Math.min(chunkBytes, remainingTarget);
    const plan = planDdRead(readOffset, want);
    if (plan.countBlocks <= 0) break;

    const argv = [
      "sh",
      "-c",
      POSIX_CHUNK_READ_SCRIPT,
      "_",
      path,
      String(plan.skipBlocks),
      String(plan.blockSize),
      String(plan.countBlocks),
    ];
    const outcome = await execSource(source, argv, {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
      isStale: options?.isStale,
      path,
    });
    if (outcome.kind === "stale") return { ok: false, stale: true };
    if (outcome.kind === "aborted") return { ok: false, error: abortedError(path) };
    if (outcome.kind === "error") return { ok: false, error: outcome.error };

    if (outcome.result.code !== 0) {
      return { ok: false, error: mapFileProbeExit(source, outcome.result, path) };
    }

    const raw = new Uint8Array(outcome.result.stdout);
    if (raw.length <= plan.leadTrim) {
      // File shrank on disk before reported EOF.
      totalBytes = readOffset;
      appendBytes(new Uint8Array(0), false, true);
      return { ok: true, file: buildSnapshot(false) };
    }

    const endIdx = Math.min(raw.length, plan.leadTrim + plan.sliceLen);
    const chunk = raw.subarray(plan.leadTrim, endIdx);
    readOffset += chunk.length;

    const diskEofReachedInRaw = raw.length < plan.countBlocks * plan.blockSize;
    const consumedToDiskEof = diskEofReachedInRaw && endIdx >= raw.length;
    if (diskEofReachedInRaw) {
      const actualDiskSize = plan.skipBlocks * plan.blockSize + raw.length;
      if (actualDiskSize < totalBytes) {
        totalBytes = actualDiskSize;
      }
    }

    const hasMoreInFile = !consumedToDiskEof && readOffset < totalBytes;
    const isFinalStep = !hasMoreInFile || readOffset >= maxBytes;
    appendBytes(chunk, hasMoreInFile, isFinalStep);

    if (isFinalStep) {
      return { ok: true, file: buildSnapshot(bytesLoaded < totalBytes) };
    }
    options?.onProgress?.(buildSnapshot(true));
  }

  // Finalize if loop ended without executing another read.
  const hasMore = bytesLoaded < totalBytes;
  if (!hasMore && pendingTail.length > 0) {
    appendBytes(new Uint8Array(0), false, true);
  }
  return { ok: true, file: buildSnapshot(bytesLoaded < totalBytes) };
}

// ---------------------------------------------------------------------------
// 5. Git diff loader (`loadGitDiff`) with fullContext & >1 MiB `--numstat` fallback
// ---------------------------------------------------------------------------

function validateRepoPath(raw: string): string | null {
  if (
    !raw ||
    raw.includes("\0") ||
    raw.startsWith("/") ||
    raw.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    return null;
  }
  return raw;
}

function joinRepoPath(root: string, relPath: string): string {
  const cleanRoot = root.endsWith("/") && root.length > 1 ? root.slice(0, -1) : root;
  return `${cleanRoot}/${relPath}`;
}

function mapChangeStatus(change: Change): DiffFileStatus {
  if (change.area === "untracked" || change.status === "A" || change.status === "?") {
    return "added";
  }
  if (change.status === "D") return "deleted";
  if (change.status === "R") return "renamed";
  if (change.status === "C") return "copied";
  return "modified";
}

function mapGitFailure(
  source: ViewerSource,
  result: CommandResult,
  path?: string,
): FileLoadError {
  const remoteMarker = mapRemoteExitMarker(source, result, path);
  if (remoteMarker) return remoteMarker;

  const stderr = decodeStderr(result.stderr);
  if (/not a git repository/i.test(stderr)) {
    return { code: "not_found", message: "This folder is outside a Git repository.", path };
  }
  return {
    code: source.remote ? "remote_error" : "unknown",
    message:
      stderr.slice(0, 300) || `Git exited with code ${result.code}${hostSuffix(source)}.`,
    path,
  };
}

async function execGit(
  source: ViewerSource,
  gitArgs: string[],
  opts: {
    allowDiffExit?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    isStale?: () => boolean;
    path?: string;
  },
): Promise<ExecOutcome> {
  const outcome = await execSource(source, [...GIT_BASE, ...gitArgs], opts);
  if (outcome.kind !== "ok") return outcome;

  const { result } = outcome;
  if (result.code === 0 || (opts.allowDiffExit && result.code === 1)) {
    return outcome;
  }
  return { kind: "error", error: mapGitFailure(source, result, opts.path) };
}

type BlobFetchResult =
  | { kind: "ok"; text: string }
  | { kind: "binary" }
  | { kind: "too_large" }
  | { kind: "missing" }
  | { kind: "stale" }
  | { kind: "aborted" }
  | { kind: "fatal"; error: FileLoadError };

async function fetchGitBlob(
  source: ViewerSource,
  repoRoot: string,
  spec: string,
  maxBytes: number,
  opts: { timeoutMs?: number; signal?: AbortSignal; isStale?: () => boolean; path?: string },
): Promise<BlobFetchResult> {
  const sizeCap = Math.min(maxBytes, MAX_SINGLE_GIT_BLOB_BYTES);

  // Check exact blob size first so `git show` never triggers ExecPane's 1 MiB limit.
  const sizeOutcome = await execGit(source, ["-C", repoRoot, "cat-file", "-s", spec], opts);
  if (sizeOutcome.kind === "stale") return { kind: "stale" };
  if (sizeOutcome.kind === "aborted") return { kind: "aborted" };
  if (sizeOutcome.kind === "error") {
    const err = sizeOutcome.error;
    if (err.code === "timeout" || err.code === "limit_exceeded") {
      return { kind: "fatal", error: err };
    }
    if (
      err.code === "remote_error" &&
      /relay offline|exec unsupported|transport failed|ssh|disconnected|broken pipe/i.test(
        err.message,
      )
    ) {
      return { kind: "fatal", error: err };
    }
    return { kind: "missing" };
  }

  const sizeText = lossyDecoder.decode(new Uint8Array(sizeOutcome.result.stdout)).trim();
  if (!/^\d+$/.test(sizeText)) return { kind: "missing" };
  const blobSize = Number(sizeText);
  if (blobSize > sizeCap) return { kind: "too_large" };

  const showOutcome = await execGit(source, ["-C", repoRoot, "show", spec], opts);
  if (showOutcome.kind === "stale") return { kind: "stale" };
  if (showOutcome.kind === "aborted") return { kind: "aborted" };
  if (showOutcome.kind === "error") {
    const err = showOutcome.error;
    if (err.code === "limit_exceeded") return { kind: "too_large" };
    if (
      err.code === "timeout" ||
      (err.code === "remote_error" &&
        /relay offline|exec unsupported|transport failed|ssh|disconnected|broken pipe/i.test(
          err.message,
        ))
    ) {
      return { kind: "fatal", error: err };
    }
    return { kind: "missing" };
  }

  const bytes = new Uint8Array(showOutcome.result.stdout);
  if (isBinaryBytes(bytes)) return { kind: "binary" };
  return { kind: "ok", text: lossyDecoder.decode(bytes) };
}

/** Parses `git diff/show --numstat -z` (and line-delimited `--numstat` fallback) into `DiffFileSummary[]`. */
function parseNumstatOutput(raw: string, singleChange?: Change): DiffFileSummary[] {
  const files: DiffFileSummary[] = [];
  if (!raw) return files;

  const defaultStatus: DiffFileStatus = singleChange ? mapChangeStatus(singleChange) : "modified";

  if (raw.includes("\0")) {
    const tokens = raw.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const entry = tokens[i]!;
      i++;
      if (!entry) continue;

      const tab1 = entry.indexOf("\t");
      const tab2 = tab1 >= 0 ? entry.indexOf("\t", tab1 + 1) : -1;
      if (tab1 < 0 || tab2 < 0) continue;

      const addStr = entry.slice(0, tab1);
      const delStr = entry.slice(tab1 + 1, tab2);
      const pathField = entry.slice(tab2 + 1);
      const binary = addStr === "-" && delStr === "-";
      const added = binary ? 0 : Number(addStr) || 0;
      const deleted = binary ? 0 : Number(delStr) || 0;

      if (pathField === "") {
        // Rename/copy record in `-z`: `<add>\t<del>\t\0<oldPath>\0<newPath>\0`.
        const oldPath = tokens[i++] ?? "";
        const newPath = tokens[i++] ?? "";
        if (!newPath && !oldPath) continue;
        files.push({
          path: newPath || oldPath,
          oldPath: oldPath && oldPath !== newPath ? oldPath : undefined,
          status: oldPath && newPath && oldPath !== newPath ? "renamed" : defaultStatus,
          added,
          deleted,
          binary,
          hunks: 0,
          statOnly: true,
        });
      } else {
        files.push({
          path: pathField,
          status: defaultStatus,
          added,
          deleted,
          binary,
          hunks: 0,
          statOnly: true,
        });
      }
    }
    return files;
  }

  // Fallback for newline-separated `--numstat` output (e.g. simplified mocks).
  for (const line of raw.split("\n")) {
    const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!clean) continue;
    const tab1 = clean.indexOf("\t");
    const tab2 = tab1 >= 0 ? clean.indexOf("\t", tab1 + 1) : -1;
    if (tab1 < 0 || tab2 < 0) continue;

    const addStr = clean.slice(0, tab1);
    const delStr = clean.slice(tab1 + 1, tab2);
    const pathField = clean.slice(tab2 + 1);
    if (!pathField) continue;

    const binary = addStr === "-" && delStr === "-";
    const added = binary ? 0 : Number(addStr) || 0;
    const deleted = binary ? 0 : Number(delStr) || 0;
    files.push({
      path: pathField,
      status: defaultStatus,
      added,
      deleted,
      binary,
      hunks: 0,
      statOnly: true,
    });
  }

  return files;
}

async function loadNumstatFallback(
  source: ViewerSource,
  repo: Repository,
  item: Change | Commit,
  selectedPath: string | undefined,
  opts: { timeoutMs?: number; signal?: AbortSignal; isStale?: () => boolean },
): Promise<LoadGitDiffResult> {
  const isChange = "area" in item;
  let args: string[];
  let allowDiffExit = false;

  if (!isChange) {
    args = [
      "-C",
      repo.root,
      "show",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--format=",
      "--first-parent",
      "--find-renames",
      "--numstat",
      "-z",
      item.id,
      "--",
    ];
    if (selectedPath) args.push(selectedPath);
  } else if (item.area === "untracked") {
    allowDiffExit = true;
    args = [
      "-C",
      repo.root,
      "diff",
      "--no-index",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--numstat",
      "-z",
      "--",
      "/dev/null",
      item.path,
    ];
  } else {
    args = [
      "-C",
      repo.root,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--find-renames",
    ];
    if (item.area === "staged") args.push("--cached");
    args.push("--numstat", "-z", "--");
    if (item.from) args.push(item.from);
    args.push(item.path);
  }

  const statPath = selectedPath ?? (isChange ? item.path : undefined);
  const outcome = await execGit(source, args, {
    ...opts,
    allowDiffExit,
    path: statPath,
  });
  if (outcome.kind === "stale") return { ok: false, stale: true };
  if (outcome.kind === "aborted") return { ok: false, error: abortedError(statPath) };
  if (outcome.kind === "error") {
    if (outcome.error.code === "limit_exceeded") {
      return {
        ok: true,
        diff: {
          kind: "empty",
          reason: "oversized",
          message: "Diff output exceeded the 1 MiB pane command limit.",
          path: statPath,
          host: source.host,
          remote: source.remote,
          oversizedFiles: [],
        },
      };
    }
    return { ok: false, error: outcome.error };
  }

  const raw = lossyDecoder.decode(new Uint8Array(outcome.result.stdout));
  const oversizedFiles = parseNumstatOutput(raw, isChange ? item : undefined);
  const message =
    !isChange && !selectedPath && oversizedFiles.length > 0
      ? `Commit diff exceeded the 1 MiB pane output limit (${oversizedFiles.length} files changed). Choose an individual file to inspect.`
      : `Diff output for ${statPath ?? "this selection"} exceeded the 1 MiB pane output limit.`;

  return {
    ok: true,
    diff: {
      kind: "empty",
      reason: "oversized",
      message,
      path: statPath,
      host: source.host,
      remote: source.remote,
      oversizedFiles,
    },
  };
}

/** Loads a Git `Change` or `Commit` diff via `source`, with optional `fullContext` and >1 MiB `--numstat` fallback. */
export async function loadGitDiff(
  source: ViewerSource,
  repo: Repository,
  item: Change | Commit,
  options?: LoadGitDiffOptions,
): Promise<LoadGitDiffResult> {
  if (options?.isStale?.()) return { ok: false, stale: true };
  if (options?.signal?.aborted) return { ok: false, error: abortedError() };

  const execOpts = {
    timeoutMs: options?.timeoutMs,
    signal: options?.signal,
    isStale: options?.isStale,
  };
  const fullContextMaxBytes =
    options?.fullContextMaxBytes ?? DEFAULT_DIFF_FULL_CONTEXT_MAX_BYTES;

  // -------------------------------------------------------------------------
  // Case A: Commit diff (multi-file or narrowed via `selectedPath`)
  // -------------------------------------------------------------------------
  if (!("area" in item)) {
    if (!COMMIT_HASH_RE.test(item.id)) {
      return {
        ok: false,
        error: { code: "unknown", message: `Invalid Git commit hash: ${item.id}` },
      };
    }

    let selectedPath: string | undefined;
    if (options?.selectedPath) {
      const validated = validateRepoPath(options.selectedPath);
      if (!validated) {
        return {
          ok: false,
          error: {
            code: "not_found",
            message: `Invalid repository path: ${options.selectedPath}`,
            path: options.selectedPath,
          },
        };
      }
      selectedPath = validated;
    }

    // Optional full-context blob fetch when narrowed to a single file inside a commit.
    if (options?.fullContext && selectedPath) {
      const [oldBlob, newBlob] = await Promise.all([
        fetchGitBlob(source, repo.root, `${item.id}^:${selectedPath}`, fullContextMaxBytes, {
          ...execOpts,
          path: selectedPath,
        }),
        fetchGitBlob(source, repo.root, `${item.id}:${selectedPath}`, fullContextMaxBytes, {
          ...execOpts,
          path: selectedPath,
        }),
      ]);
      if (oldBlob.kind === "stale" || newBlob.kind === "stale") {
        return { ok: false, stale: true };
      }
      if (oldBlob.kind === "aborted" || newBlob.kind === "aborted") {
        return { ok: false, error: abortedError(selectedPath) };
      }
      if (oldBlob.kind === "fatal") return { ok: false, error: oldBlob.error };
      if (newBlob.kind === "fatal") return { ok: false, error: newBlob.error };
      if (oldBlob.kind === "binary" || newBlob.kind === "binary") {
        return {
          ok: true,
          diff: {
            kind: "empty",
            reason: "binary",
            message: `Binary file changed (${selectedPath}).`,
            path: selectedPath,
            host: source.host,
            remote: source.remote,
          },
        };
      }
      if (
        (oldBlob.kind === "ok" || oldBlob.kind === "missing") &&
        (newBlob.kind === "ok" || newBlob.kind === "missing") &&
        !(oldBlob.kind === "missing" && newBlob.kind === "missing")
      ) {
        const oldText = oldBlob.kind === "ok" ? oldBlob.text : "";
        const newText = newBlob.kind === "ok" ? newBlob.text : "";
        if (oldText !== newText) {
          const status: DiffFileStatus =
            oldBlob.kind === "missing"
              ? "added"
              : newBlob.kind === "missing"
                ? "deleted"
                : "modified";
          return {
            ok: true,
            diff: {
              kind: "texts",
              oldText,
              newText,
              path: selectedPath,
              language: detectLanguage(selectedPath),
              status,
              host: source.host,
              remote: source.remote,
            },
          };
        }
      }
    }

    const showArgs = [
      "-C",
      repo.root,
      "show",
      ...GIT_DIFF_FLAGS,
      "--format=",
      "--patch",
      "--find-renames",
      "--first-parent",
      item.id,
      "--",
    ];
    if (selectedPath) showArgs.push(selectedPath);

    const outcome = await execGit(source, showArgs, { ...execOpts, path: selectedPath });
    if (outcome.kind === "stale") return { ok: false, stale: true };
    if (outcome.kind === "aborted") return { ok: false, error: abortedError(selectedPath) };
    if (outcome.kind === "error") {
      if (outcome.error.code === "limit_exceeded") {
        return loadNumstatFallback(source, repo, item, selectedPath, execOpts);
      }
      return { ok: false, error: outcome.error };
    }

    const patch = lossyDecoder.decode(new Uint8Array(outcome.result.stdout));
    const summary = inspectPatch(patch);
    if (summary.empty) {
      return {
        ok: true,
        diff: {
          kind: "empty",
          reason: "no_changes",
          message: selectedPath
            ? `No changes for ${selectedPath} in commit ${item.id.slice(0, 8)}.`
            : `Commit ${item.id.slice(0, 8)} has no file changes.`,
          path: selectedPath,
          host: source.host,
          remote: source.remote,
        },
      };
    }
    if (summary.binaryOnly && summary.fileCount === 1) {
      const only = summary.files[0]!;
      return {
        ok: true,
        diff: {
          kind: "empty",
          reason: "binary",
          message: summary.note ?? `Binary file changed (${only.path}).`,
          path: only.path || selectedPath,
          host: source.host,
          remote: source.remote,
        },
      };
    }

    const singleFile = summary.fileCount === 1 ? summary.files[0] : undefined;
    const displayPath = selectedPath ?? singleFile?.path;
    return {
      ok: true,
      diff: {
        kind: "patch",
        patch,
        summary,
        path: displayPath,
        oldPath: singleFile?.oldPath,
        language: displayPath ? detectLanguage(displayPath) : null,
        host: source.host,
        remote: source.remote,
        note: summary.note,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Case B: Working / Staged / Untracked / Conflict Change
  // -------------------------------------------------------------------------
  const itemPath = validateRepoPath(item.path);
  if (!itemPath) {
    return {
      ok: false,
      error: {
        code: "not_found",
        message: `Invalid repository path: ${item.path}`,
        path: item.path,
      },
    };
  }
  let fromPath: string | undefined;
  if (item.from) {
    const validatedFrom = validateRepoPath(item.from);
    if (!validatedFrom) {
      return {
        ok: false,
        error: {
          code: "not_found",
          message: `Invalid repository path: ${item.from}`,
          path: item.from,
        },
      };
    }
    fromPath = validatedFrom;
  }

  if (item.area === "untracked" && item.directory) {
    return {
      ok: true,
      diff: {
        kind: "empty",
        reason: "nested_repo",
        message: `${itemPath} is a nested Git repository.`,
        path: itemPath,
        host: source.host,
        remote: source.remote,
      },
    };
  }

  // Optional full-context path for single-file changes.
  if (options?.fullContext && item.area !== "conflict") {
    const absPath = joinRepoPath(repo.root, itemPath);

    if (item.area === "untracked") {
      const fileRes = await loadFileBounded(source, absPath, {
        maxBytes: fullContextMaxBytes,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        isStale: options.isStale,
      });
      if (!fileRes.ok) {
        if (fileRes.stale) return { ok: false, stale: true };
        if (fileRes.error.code === "binary") {
          return {
            ok: true,
            diff: {
              kind: "empty",
              reason: "binary",
              message: `Binary file (${itemPath}) cannot be displayed as text.`,
              path: itemPath,
              host: source.host,
              remote: source.remote,
            },
          };
        }
        return { ok: false, error: fileRes.error };
      }
      return {
        ok: true,
        diff: {
          kind: "texts",
          oldText: "",
          newText: fileRes.file.content,
          path: itemPath,
          language: fileRes.file.language,
          status: "added",
          host: source.host,
          remote: source.remote,
          truncated: fileRes.file.truncated,
          note: fileRes.file.truncated
            ? `Preview truncated at ${fileRes.file.bytesLoaded} of ${fileRes.file.totalBytes} bytes.`
            : undefined,
        },
      };
    }

    // Staged or working tree change: fetch old & new texts if both fit cleanly under the ceiling.
    const oldSpec =
      item.area === "staged"
        ? repo.oid === "(initial)" || item.status === "A"
          ? null
          : `HEAD:${fromPath ?? itemPath}`
        : `:0:${fromPath ?? itemPath}`;

    const oldPromise: Promise<BlobFetchResult> = oldSpec
      ? fetchGitBlob(source, repo.root, oldSpec, fullContextMaxBytes, {
          ...execOpts,
          path: fromPath ?? itemPath,
        })
      : Promise.resolve({ kind: "ok", text: "" });

    let newPromise: Promise<BlobFetchResult>;
    if (item.status === "D") {
      newPromise = Promise.resolve({ kind: "ok", text: "" });
    } else if (item.area === "staged") {
      newPromise = fetchGitBlob(source, repo.root, `:0:${itemPath}`, fullContextMaxBytes, {
        ...execOpts,
        path: itemPath,
      });
    } else {
      newPromise = loadFileBounded(source, absPath, {
        maxBytes: fullContextMaxBytes,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        isStale: options.isStale,
      }).then((res): BlobFetchResult => {
        if (!res.ok) {
          if (res.stale) return { kind: "stale" };
          if (res.error.code === "aborted") return { kind: "aborted" };
          if (res.error.code === "binary") return { kind: "binary" };
          if (res.error.code === "not_found") return { kind: "missing" };
          return { kind: "fatal", error: res.error };
        }
        if (res.file.truncated) return { kind: "too_large" };
        return { kind: "ok", text: res.file.content };
      });
    }

    const [oldRes, newRes] = await Promise.all([oldPromise, newPromise]);
    if (oldRes.kind === "stale" || newRes.kind === "stale") {
      return { ok: false, stale: true };
    }
    if (oldRes.kind === "aborted" || newRes.kind === "aborted") {
      return { ok: false, error: abortedError(itemPath) };
    }
    if (oldRes.kind === "fatal") return { ok: false, error: oldRes.error };
    if (newRes.kind === "fatal") return { ok: false, error: newRes.error };
    if (oldRes.kind === "binary" || newRes.kind === "binary") {
      return {
        ok: true,
        diff: {
          kind: "empty",
          reason: "binary",
          message: `Binary file changed (${itemPath}).`,
          path: itemPath,
          host: source.host,
          remote: source.remote,
        },
      };
    }

    if (
      (oldRes.kind === "ok" || (oldRes.kind === "missing" && item.status === "A")) &&
      (newRes.kind === "ok" || (newRes.kind === "missing" && item.status === "D"))
    ) {
      const oldText = oldRes.kind === "ok" ? oldRes.text : "";
      const newText = newRes.kind === "ok" ? newRes.text : "";
      if (oldText !== newText) {
        return {
          ok: true,
          diff: {
            kind: "texts",
            oldText,
            newText,
            path: itemPath,
            oldPath: fromPath,
            language: detectLanguage(itemPath),
            status: mapChangeStatus(item),
            host: source.host,
            remote: source.remote,
          },
        };
      }
    }
    // Otherwise fall through to unified `git diff` (oversized, mode-only, or pure rename).
  }

  // Unified patch fetch for single-file Change.
  let diffArgs: string[];
  let allowDiffExit = false;
  if (item.area === "untracked") {
    allowDiffExit = true;
    diffArgs = ["-C", repo.root, "diff", "--no-index", ...GIT_DIFF_FLAGS, "--", "/dev/null", itemPath];
  } else {
    diffArgs = ["-C", repo.root, "diff", ...GIT_DIFF_FLAGS, "--find-renames"];
    if (item.area === "staged") diffArgs.push("--cached");
    diffArgs.push("--");
    if (fromPath) diffArgs.push(fromPath);
    diffArgs.push(itemPath);
  }

  const outcome = await execGit(source, diffArgs, {
    ...execOpts,
    allowDiffExit,
    path: itemPath,
  });
  if (outcome.kind === "stale") return { ok: false, stale: true };
  if (outcome.kind === "aborted") return { ok: false, error: abortedError(itemPath) };
  if (outcome.kind === "error") {
    if (outcome.error.code === "limit_exceeded") {
      return loadNumstatFallback(source, repo, item, itemPath, execOpts);
    }
    return { ok: false, error: outcome.error };
  }

  const patch = lossyDecoder.decode(new Uint8Array(outcome.result.stdout));
  const summary = inspectPatch(patch);
  if (summary.empty) {
    return {
      ok: true,
      diff: {
        kind: "empty",
        reason: "no_changes",
        message: `No changes to display for ${itemPath}.`,
        path: itemPath,
        host: source.host,
        remote: source.remote,
      },
    };
  }
  if (summary.binaryOnly) {
    return {
      ok: true,
      diff: {
        kind: "empty",
        reason: "binary",
        message: summary.note ?? `Binary file changed (${itemPath}).`,
        path: itemPath,
        host: source.host,
        remote: source.remote,
      },
    };
  }

  return {
    ok: true,
    diff: {
      kind: "patch",
      patch,
      summary,
      path: itemPath,
      oldPath: fromPath ?? summary.files[0]?.oldPath,
      language: detectLanguage(itemPath),
      host: source.host,
      remote: source.remote,
      note: summary.note,
    },
  };
}
