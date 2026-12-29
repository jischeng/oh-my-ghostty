// Batched, strictly read-only filesystem and Git status provider for OMG 1.0's
// Files Inspector.
//
// Invariants:
// - Executes ONLY via `runPaneCommand(target, argv, timeoutMs)` — identical for
//   local and managed SSH panes.
// - NEVER spawns SSH directly and NEVER falls back to local filesystem APIs.
// - 1 batched command per directory listing; 1 batched command for Git toplevel + status;
//   1 strictly bounded non-recursive (depth <= 2) command for shallow locate.
// - All outputs are NUL-delimited and byte-capped strictly below the 1 MiB ExecPane limit.

import {
  baseName,
  compareFileEntries,
  isHiddenName,
  joinEntryPath,
  joinPosixPath,
  matchFilename,
  normalizePosixPath,
  parentPosixPath,
} from "./paths";
import type {
  CommandResult,
  DirectoryError,
  DirectoryErrorCode,
  DirectoryListingResult,
  FileEntry,
  FileEntryKind,
  FilesProvider,
  GitDirectoryRollup,
  GitFileStatus,
  GitFileStatusKind,
  GitStatusBadge,
  GitStatusOptions,
  GitStatusSnapshot,
  ListDirectoryOptions,
  PaneTarget,
  ShallowLocateMatch,
  ShallowLocateOptions,
  ShallowLocateResult,
  SymlinkTargetKind,
} from "./types";

export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
export const MAX_COMMAND_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_ENTRIES = 5_000;
export const DEFAULT_MAX_BYTES = 768 * 1024; // 768 KiB (strictly below 1 MiB ExecPane cap)
export const DEFAULT_LOCATE_MAX_DIRS = 40;
export const DEFAULT_LOCATE_MAX_RESULTS = 100;

export type PaneCommandRunner = (
  target: PaneTarget,
  argv: string[],
  timeoutMs?: number,
) => Promise<CommandResult | null>;

function clampTimeout(ms?: number): number {
  const val = ms ?? DEFAULT_COMMAND_TIMEOUT_MS;
  if (!Number.isFinite(val)) return DEFAULT_COMMAND_TIMEOUT_MS;
  return Math.max(1_000, Math.min(MAX_COMMAND_TIMEOUT_MS, Math.floor(val)));
}

function decodeUtf8(bytes: readonly number[]): string {
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(
    Uint8Array.from(bytes),
  );
}

// ---------------------------------------------------------------------------
// 1. Batched Directory Listing Script & Parser
// ---------------------------------------------------------------------------

// Note: Python snippet intentionally contains ZERO single quotes so it embeds
// directly inside `/bin/sh -c` without escaping ambiguity.
const LIST_DIR_PYTHON = [
  "import errno, os, stat, sys",
  "target = sys.argv[1]",
  "max_entries = int(sys.argv[2])",
  "max_bytes = int(sys.argv[3])",
  "scan_cap = max(max_entries * 4, 25000)",
  "count_cap = 100000",
  "out = sys.stdout.buffer",
  "def enc(s): return s.encode(\"utf-8\", \"replace\")",
  "def fail(code, msg):",
  "  out.write(b\"OMG_FILES_V1\\0ERR:\" + code + b\"\\0\" + enc(msg) + b\"\\0END\\0\")",
  "  sys.exit(0)",
  "try:",
  "  it = os.scandir(target)",
  "except PermissionError as e:",
  "  fail(b\"EACCES\", str(e) or \"Permission denied\")",
  "except FileNotFoundError as e:",
  "  fail(b\"ENOENT\", str(e) or \"Directory not found\")",
  "except NotADirectoryError as e:",
  "  fail(b\"ENOTDIR\", str(e) or \"Not a directory\")",
  "except OSError as e:",
  "  if e.errno in (errno.EACCES, errno.EPERM): fail(b\"EACCES\", str(e))",
  "  elif e.errno == errno.ENOENT: fail(b\"ENOENT\", str(e))",
  "  elif e.errno == errno.ENOTDIR: fail(b\"ENOTDIR\", str(e))",
  "  else: fail(b\"OTHER\", str(e))",
  "items = []",
  "total = 0",
  "truncated = False",
  "with it:",
  "  for e in it:",
  "    total += 1",
  "    if len(items) >= scan_cap:",
  "      truncated = True",
  "      if total >= count_cap: break",
  "      continue",
  "    name = e.name",
  "    is_link = False",
  "    try: is_link = e.is_symlink()",
  "    except OSError: pass",
  "    kind = \"f\"",
  "    size_str = \"\"",
  "    link_target = \"\"",
  "    if is_link:",
  "      try: link_target = os.readlink(e.path)[:512]",
  "      except OSError: link_target = \"\"",
  "      try:",
  "        st = os.stat(e.path)",
  "        if stat.S_ISDIR(st.st_mode): kind = \"ld\"",
  "        else:",
  "          kind = \"lf\"",
  "          size_str = str(st.st_size)",
  "      except OSError:",
  "        kind = \"lb\"",
  "    else:",
  "      try:",
  "        st = e.stat(follow_symlinks=False)",
  "        if stat.S_ISDIR(st.st_mode): kind = \"d\"",
  "        else:",
  "          kind = \"f\"",
  "          size_str = str(st.st_size)",
  "      except OSError:",
  "        kind = \"f\"",
  "    is_dir_like = 0 if kind in (\"d\", \"ld\") else 1",
  "    items.append((is_dir_like, name.lower(), name, kind, size_str, link_target))",
  "items.sort(key=lambda x: (x[0], x[1], x[2]))",
  "if len(items) > max_entries:",
  "  items = items[:max_entries]",
  "  truncated = True",
  "emitted = []",
  "used = 64",
  "for _, _, name, kind, size_str, link_target in items:",
  "  head = (kind + \":\" + size_str) if size_str else kind",
  "  rec = enc(head) + b\"\\0\" + enc(name) + b\"\\0\" + enc(link_target) + b\"\\0\"",
  "  if used + len(rec) > max_bytes:",
  "    truncated = True",
  "    break",
  "  emitted.append(rec)",
  "  used += len(rec)",
  "meta = (str(total) + \":\" + (\"1\" if truncated else \"0\")).encode(\"ascii\")",
  "out.write(b\"OMG_FILES_V1\\0OK\\0\" + meta + b\"\\0\")",
  "for rec in emitted: out.write(rec)",
  "out.write(b\"END\\0\")",
].join("\n");

export const LIST_DIR_SCRIPT = `if command -v python3 >/dev/null 2>&1; then
  exec python3 -c '${LIST_DIR_PYTHON}' "$1" "$2" "$3"
fi
dir="$1"
max_entries="\${2:-5000}"
max_bytes="\${3:-786432}"
if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
  printf 'OMG_FILES_V1\\000ERR:ENOENT\\000Directory not found\\000END\\000'
  exit 0
fi
if [ ! -e "$dir" ]; then
  printf 'OMG_FILES_V1\\000ERR:ENOENT\\000Broken symlink directory\\000END\\000'
  exit 0
fi
if [ ! -d "$dir" ]; then
  printf 'OMG_FILES_V1\\000ERR:ENOTDIR\\000Not a directory\\000END\\000'
  exit 0
fi
if [ ! -r "$dir" ] || [ ! -x "$dir" ]; then
  printf 'OMG_FILES_V1\\000ERR:EACCES\\000Permission denied\\000END\\000'
  exit 0
fi
CDPATH='' cd -- "$dir" 2>/dev/null || {
  printf 'OMG_FILES_V1\\000ERR:EACCES\\000Permission denied\\000END\\000'
  exit 0
}
count=0
for entry in ./* ./.[!.]* ./..?*; do
  if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi
  count=$((count + 1))
done
trunc=0
if [ "$count" -gt "$max_entries" ]; then trunc=1; fi
printf 'OMG_FILES_V1\\000OK\\000%s:%s\\000' "$count" "$trunc"
emitted=0
used=64
for entry in ./* ./.[!.]* ./..?*; do
  if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi
  if [ "$emitted" -ge "$max_entries" ]; then break; fi
  name=\${entry#./}
  rec_len=$(( \${#name} + 8 ))
  if [ $((used + rec_len)) -gt "$max_bytes" ]; then
    printf 'TRUNC\\000'
    break
  fi
  if [ -L "$entry" ]; then
    if [ -d "$entry" ]; then kind=ld
    elif [ -e "$entry" ]; then kind=lf
    else kind=lb
    fi
  elif [ -d "$entry" ]; then kind=d
  else kind=f
  fi
  printf '%s\\000%s\\000\\000' "$kind" "$name"
  emitted=$((emitted + 1))
  used=$((used + rec_len))
done
printf 'END\\000'`;

function mapProtocolErrorCode(tag: string): DirectoryErrorCode {
  switch (tag) {
    case "ERR:EACCES":
      return "permission-denied";
    case "ERR:ENOENT":
      return "not-found";
    case "ERR:ENOTDIR":
      return "not-a-directory";
    default:
      return "unknown";
  }
}

export function classifyTransportError(error: unknown): DirectoryError {
  const msg = error instanceof Error ? error.message : String(error);
  const trimmed = msg.trim() || "Remote command failed";
  if (/timed?\s*out|timeout/i.test(trimmed)) {
    return { code: "timeout", message: trimmed };
  }
  if (/output.*limit|too large|exceeded.*bytes|1\s*mib/i.test(trimmed)) {
    return { code: "output-limit", message: trimmed };
  }
  return { code: "transport-error", message: trimmed };
}

/** Parses NUL-delimited output produced by `LIST_DIR_SCRIPT`. */
export function parseDirectoryListing(
  dirPath: string,
  bytes: readonly number[],
): DirectoryListingResult {
  const normalizedDir = normalizePosixPath(dirPath) || "/";
  const raw = decodeUtf8(bytes);
  const parts = raw.split("\0");
  // Expect trailing empty segment after final `\0`.
  if (parts.length < 4 || parts[0] !== "OMG_FILES_V1") {
    return {
      path: normalizedDir,
      entries: [],
      totalCount: 0,
      truncated: false,
      error: { code: "parse-error", message: "Unexpected directory listing response." },
    };
  }

  const status = parts[1]!;
  if (status.startsWith("ERR:")) {
    const errMsg = parts[2]?.trim() || "Failed to read directory.";
    return {
      path: normalizedDir,
      entries: [],
      totalCount: 0,
      truncated: false,
      error: { code: mapProtocolErrorCode(status), message: errMsg },
    };
  }

  if (status !== "OK") {
    return {
      path: normalizedDir,
      entries: [],
      totalCount: 0,
      truncated: false,
      error: { code: "parse-error", message: `Unknown directory listing status: ${status}` },
    };
  }

  const meta = parts[2] ?? "";
  const [totalStr, truncStr] = meta.split(":");
  const parsedTotal = Number(totalStr);
  let truncated = truncStr === "1";

  const entries: FileEntry[] = [];
  let sawEnd = false;
  let i = 3;

  while (i < parts.length) {
    const head = parts[i]!;
    if (head === "END") {
      sawEnd = true;
      break;
    }
    if (head === "TRUNC") {
      truncated = true;
      i += 1;
      continue;
    }
    if (i + 2 >= parts.length) {
      break;
    }
    const name = parts[i + 1]!;
    const rawLinkTarget = parts[i + 2]!;
    i += 3;

    if (!name || name === "." || name === ".." || name.includes("/")) {
      continue;
    }

    const colonIdx = head.indexOf(":");
    const typeCode = colonIdx >= 0 ? head.slice(0, colonIdx) : head;
    const sizeText = colonIdx >= 0 ? head.slice(colonIdx + 1) : "";
    const parsedSize = sizeText !== "" && /^\d+$/.test(sizeText) ? Number(sizeText) : null;

    let kind: FileEntryKind;
    let isSymlink = false;
    let symlinkTargetKind: SymlinkTargetKind | null = null;
    let isDirectory = false;

    switch (typeCode) {
      case "d":
        kind = "directory";
        isDirectory = true;
        break;
      case "f":
        kind = "file";
        break;
      case "ld":
        kind = "symlink";
        isSymlink = true;
        symlinkTargetKind = "directory";
        isDirectory = true;
        break;
      case "lf":
        kind = "symlink";
        isSymlink = true;
        symlinkTargetKind = "file";
        break;
      case "lb":
        kind = "symlink";
        isSymlink = true;
        symlinkTargetKind = "broken";
        break;
      default:
        continue;
    }

    entries.push({
      name,
      path: joinEntryPath(normalizedDir, name),
      kind,
      isSymlink,
      symlinkTargetKind,
      symlinkTarget: isSymlink && rawLinkTarget ? rawLinkTarget : null,
      isDirectory,
      isHidden: isHiddenName(name),
      size: parsedSize,
    });
  }

  if (!sawEnd) {
    return {
      path: normalizedDir,
      entries: [],
      totalCount: 0,
      truncated: false,
      error: { code: "output-limit", message: "Directory listing response was incomplete." },
    };
  }

  entries.sort(compareFileEntries);

  const totalCount =
    Number.isFinite(parsedTotal) && parsedTotal >= entries.length ? parsedTotal : entries.length;

  return {
    path: normalizedDir,
    entries,
    totalCount,
    truncated,
    error: null,
  };
}

// ---------------------------------------------------------------------------
// 2. Single Batched Git Status (`rev-parse --show-toplevel` + `status --porcelain=v1 -z`)
// ---------------------------------------------------------------------------

export const GIT_STATUS_SCRIPT = `dir="$1"
top=$(git --no-pager --no-optional-locks --literal-pathspecs -c core.fsmonitor=false -c color.ui=false -c core.quotepath=false -C "$dir" rev-parse --show-toplevel 2>/dev/null) || {
  printf 'OMG_GIT_V1\\000NOT_REPO\\000END\\000'
  exit 0
}
prefix=$(git --no-pager --no-optional-locks --literal-pathspecs -c core.fsmonitor=false -c color.ui=false -c core.quotepath=false -C "$dir" rev-parse --show-prefix 2>/dev/null || true)
printf 'OMG_GIT_V1\\000OK\\000%s\\000%s\\000' "$top" "$prefix"
git --no-pager --no-optional-locks --literal-pathspecs -c core.fsmonitor=false -c color.ui=false -c core.quotepath=false -C "$top" status --porcelain=v1 -z --untracked-files=normal --ignore-submodules=dirty 2>/dev/null || {
  printf '\\000OMG_GIT_ERR\\000'
  exit 0
}
printf 'OMG_GIT_END\\000'`;

const GIT_STATUS_SEVERITY: Record<GitFileStatusKind, number> = {
  conflicted: 7,
  deleted: 6,
  modified: 5,
  renamed: 4,
  copied: 3,
  added: 2,
  untracked: 1,
};

export function gitStatusBadge(kind: GitFileStatusKind): GitStatusBadge {
  switch (kind) {
    case "conflicted":
      return "!";
    case "deleted":
      return "D";
    case "modified":
      return "M";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "added":
      return "A";
    case "untracked":
      return "U";
  }
}

function classifyPorcelainXY(
  x: string,
  y: string,
): {
  kind: GitFileStatusKind;
  staged: boolean;
  unstaged: boolean;
} | null {
  if (x === "!" && y === "!") return null; // ignored
  if (x === "?" && y === "?") {
    return { kind: "untracked", staged: false, unstaged: true };
  }

  const xy = x + y;
  if (
    xy === "DD" ||
    xy === "AU" ||
    xy === "UD" ||
    xy === "UA" ||
    xy === "DU" ||
    xy === "AA" ||
    xy === "UU"
  ) {
    return { kind: "conflicted", staged: true, unstaged: true };
  }

  const staged = x !== " " && x !== "?";
  const unstaged = y !== " " && y !== "?";

  let kind: GitFileStatusKind;
  if (y === "D" || x === "D") kind = "deleted";
  else if (y === "M" || x === "M" || y === "T" || x === "T") kind = "modified";
  else if (x === "R" || y === "R") kind = "renamed";
  else if (x === "C" || y === "C") kind = "copied";
  else if (x === "A" || y === "A") kind = "added";
  else kind = "modified";

  return { kind, staged, unstaged };
}

function resolveLogicalRepoRoot(
  rootPath: string,
  physicalRepoRoot: string,
  prefix: string,
): string {
  const normRoot = normalizePosixPath(rootPath);
  const normPhysical = normalizePosixPath(physicalRepoRoot);
  const cleanPrefix = prefix.replace(/\/+$/, "");

  if (!normRoot) return normPhysical;
  if (!cleanPrefix) return normRoot;

  const suffix = "/" + cleanPrefix;
  if (normRoot.endsWith(suffix)) {
    const candidate = normRoot.slice(0, normRoot.length - suffix.length);
    return candidate || "/";
  }
  return normPhysical;
}

/** Parses batched `GIT_STATUS_SCRIPT` output (`rev-parse --show-toplevel` + `status --porcelain=v1 -z`)
 *  and builds file statuses plus ancestor directory rollup badges. */
export function parseBatchedGitStatus(
  rootPath: string,
  bytes: readonly number[],
): GitStatusSnapshot | null {
  const raw = decodeUtf8(bytes);
  const parts = raw.split("\0");
  if (parts.length < 3 || parts[0] !== "OMG_GIT_V1") return null;

  const status = parts[1]!;
  if (status === "NOT_REPO") return null;
  if (status !== "OK" || parts.length < 5) return null;

  const physicalRepoRoot = normalizePosixPath(parts[2]!.replace(/\n$/, ""));
  const prefix = parts[3]!.replace(/\n$/, "");
  if (!physicalRepoRoot || !physicalRepoRoot.startsWith("/")) return null;

  const repoRoot = resolveLogicalRepoRoot(rootPath, physicalRepoRoot, prefix);
  const files: Record<string, GitFileStatus> = {};
  const directories: Record<
    string,
    {
      status: GitFileStatusKind;
      badge: GitStatusBadge;
      dirtyCount: number;
      hasConflict: boolean;
      hasStaged: boolean;
      hasUnstaged: boolean;
      hasUntracked: boolean;
    }
  > = {};
  const untrackedDirs: string[] = [];

  let sawEnd = false;
  let i = 4;

  while (i < parts.length) {
    const record = parts[i]!;
    if (record === "OMG_GIT_END") {
      sawEnd = true;
      break;
    }
    if (record === "OMG_GIT_ERR") {
      return null;
    }
    if (!record) {
      i += 1;
      continue;
    }
    if (record.length < 4 || record[2] !== " ") {
      i += 1;
      continue;
    }

    const x = record[0]!;
    const y = record[1]!;
    let relPath = record.slice(3);
    i += 1;

    // In porcelain=v1 -z, renames (R) and copies (C) emit a second NUL-delimited field: ORIG_PATH.
    let originalPath: string | undefined;
    if (x === "R" || y === "R" || x === "C" || y === "C") {
      originalPath = parts[i] ?? undefined;
      i += 1;
    }

    const isDirectory = relPath.endsWith("/");
    if (isDirectory) relPath = relPath.slice(0, -1);
    if (!relPath || relPath.startsWith("/")) continue;

    const classified = classifyPorcelainXY(x, y);
    if (!classified) continue;

    const absPath = joinPosixPath(repoRoot, relPath);
    const entryStatus: GitFileStatus = {
      path: absPath,
      repoRelativePath: relPath,
      kind: classified.kind,
      badge: gitStatusBadge(classified.kind),
      indexStatus: x,
      worktreeStatus: y,
      staged: classified.staged,
      unstaged: classified.unstaged,
      originalPath: originalPath ? joinPosixPath(repoRoot, originalPath) : undefined,
      isDirectory: isDirectory || undefined,
    };

    files[absPath] = entryStatus;
    if (isDirectory && classified.kind === "untracked") {
      untrackedDirs.push(absPath);
    }

    // Roll up dirty status onto every ancestor directory up to repoRoot (inclusive).
    let ancestor = parentPosixPath(absPath);
    while (ancestor) {
      const existing = directories[ancestor];
      if (!existing) {
        directories[ancestor] = {
          status: classified.kind,
          badge: gitStatusBadge(classified.kind),
          dirtyCount: 1,
          hasConflict: classified.kind === "conflicted",
          hasStaged: classified.staged,
          hasUnstaged: classified.unstaged,
          hasUntracked: classified.kind === "untracked",
        };
      } else {
        existing.dirtyCount += 1;
        if (GIT_STATUS_SEVERITY[classified.kind] > GIT_STATUS_SEVERITY[existing.status]) {
          existing.status = classified.kind;
          existing.badge = gitStatusBadge(classified.kind);
        }
        if (classified.kind === "conflicted") existing.hasConflict = true;
        if (classified.staged) existing.hasStaged = true;
        if (classified.unstaged) existing.hasUnstaged = true;
        if (classified.kind === "untracked") existing.hasUntracked = true;
      }

      if (ancestor === repoRoot) break;
      const nextAncestor = parentPosixPath(ancestor);
      if (!nextAncestor || nextAncestor === ancestor) break;
      // Stop if we somehow walked above repoRoot.
      if (repoRoot !== "/" && !ancestor.startsWith(repoRoot + "/")) break;
      ancestor = nextAncestor;
    }
  }

  if (!sawEnd) return null;

  return {
    repoRoot,
    physicalRepoRoot,
    files,
    directories,
    untrackedDirs,
  };
}

/** Resolves exact or inherited untracked Git status for an entry absolute path. */
export function resolveEntryGitStatus(
  git: GitStatusSnapshot | null,
  absPath: string,
): GitFileStatus | null {
  if (!git) return null;
  const direct = git.files[absPath];
  if (direct) return direct;
  for (const dir of git.untrackedDirs) {
    if (absPath.startsWith(dir + "/")) {
      const rel = absPath.startsWith(git.repoRoot + "/")
        ? absPath.slice(git.repoRoot.length + 1)
        : baseName(absPath);
      return {
        path: absPath,
        repoRelativePath: rel,
        kind: "untracked",
        badge: "U",
        indexStatus: "?",
        worktreeStatus: "?",
        staged: false,
        unstaged: true,
      };
    }
  }
  return null;
}

/** Resolves rolled-up Git status for a directory path. */
export function resolveDirectoryGitRollup(
  git: GitStatusSnapshot | null,
  dirPath: string,
): GitDirectoryRollup | null {
  if (!git) return null;
  return git.directories[dirPath] ?? null;
}

// ---------------------------------------------------------------------------
// 3. Strictly Bounded Non-Recursive Shallow Locate (Depth <= 2)
// ---------------------------------------------------------------------------

// Never recursively walks a repo: scans depth 1 + at most `max_dirs` immediate
// non-symlink subdirectories (depth 2), skipping common heavy directories.
const SHALLOW_LOCATE_PYTHON = [
  "import os, stat, sys",
  "root = sys.argv[1]",
  "query = sys.argv[2].lower()",
  "show_hidden = sys.argv[3] == \"1\"",
  "max_dirs = int(sys.argv[4])",
  "max_results = int(sys.argv[5])",
  "max_per_dir = 500",
  "max_bytes = 262144",
  "skip_dirs = {\".git\", \"node_modules\", \"target\", \".nsh\", \"dist\", \"build\", \"__pycache__\", \".venv\"}",
  "tokens = [t for t in query.split() if t]",
  "is_path_q = \"/\" in query",
  "out = sys.stdout.buffer",
  "def enc(s): return s.encode(\"utf-8\", \"replace\")",
  "def matches(name, rel):",
  "  ln = name.lower()",
  "  lr = rel.lower()",
  "  if is_path_q: return query in lr",
  "  if query in ln: return True",
  "  if len(tokens) > 1:",
  "    return all((t in ln or t in lr) for t in tokens)",
  "  return False",
  "def classify(e):",
  "  try: is_link = e.is_symlink()",
  "  except OSError: is_link = False",
  "  if is_link:",
  "    try:",
  "      st = os.stat(e.path)",
  "      return \"ld\" if stat.S_ISDIR(st.st_mode) else \"lf\"",
  "    except OSError: return \"lb\"",
  "  try:",
  "    st = e.stat(follow_symlinks=False)",
  "    return \"d\" if stat.S_ISDIR(st.st_mode) else \"f\"",
  "  except OSError: return \"f\"",
  "results = []",
  "subdirs = []",
  "scanned_dirs = 0",
  "truncated = False",
  "used = 64",
  "try:",
  "  with os.scandir(root) as it:",
  "    scanned_dirs += 1",
  "    c = 0",
  "    for e in it:",
  "      c += 1",
  "      if c > max_per_dir * 4:",
  "        truncated = True",
  "        break",
  "      name = e.name",
  "      if not show_hidden and name.startswith(\".\"): continue",
  "      kind = classify(e)",
  "      if kind == \"d\" and name not in skip_dirs:",
  "        subdirs.append((name, e.path))",
  "      if matches(name, name):",
  "        rec = enc(kind) + b\"\\0\" + enc(name) + b\"\\0\"",
  "        if len(results) < max_results and used + len(rec) <= max_bytes:",
  "          results.append(rec)",
  "          used += len(rec)",
  "        else: truncated = True",
  "except OSError as e:",
  "  out.write(b\"OMG_LOCATE_V1\\0ERR\\0\" + enc(str(e)) + b\"\\0END\\0\")",
  "  sys.exit(0)",
  "subdirs.sort(key=lambda x: x[0].lower())",
  "if len(subdirs) > max_dirs:",
  "  subdirs = subdirs[:max_dirs]",
  "  truncated = True",
  "for dname, dpath in subdirs:",
  "  if len(results) >= max_results: break",
  "  try:",
  "    with os.scandir(dpath) as it2:",
  "      scanned_dirs += 1",
  "      c2 = 0",
  "      for e in it2:",
  "        c2 += 1",
  "        if c2 > max_per_dir:",
  "          truncated = True",
  "          break",
  "        name = e.name",
  "        if not show_hidden and name.startswith(\".\"): continue",
  "        rel = dname + \"/\" + name",
  "        if matches(name, rel):",
  "          kind = classify(e)",
  "          rec = enc(kind) + b\"\\0\" + enc(rel) + b\"\\0\"",
  "          if len(results) < max_results and used + len(rec) <= max_bytes:",
  "            results.append(rec)",
  "            used += len(rec)",
  "          else:",
  "            truncated = True",
  "            break",
  "  except OSError:",
  "    continue",
  "meta = (str(scanned_dirs) + \":\" + (\"1\" if truncated else \"0\")).encode(\"ascii\")",
  "out.write(b\"OMG_LOCATE_V1\\0OK\\0\" + meta + b\"\\0\")",
  "for rec in results: out.write(rec)",
  "out.write(b\"END\\0\")",
].join("\n");

export const SHALLOW_LOCATE_SCRIPT = `if command -v python3 >/dev/null 2>&1; then
  exec python3 -c '${SHALLOW_LOCATE_PYTHON}' "$1" "$2" "$3" "$4" "$5"
fi
root="$1"
show_hidden="$3"
max_dirs="\${4:-40}"
max_results="\${5:-100}"
CDPATH='' cd -- "$root" 2>/dev/null || {
  printf 'OMG_LOCATE_V1\\000ERR\\000Cannot access directory\\000END\\000'
  exit 0
}
printf 'OMG_LOCATE_V1\\000OK\\0001:0\\000'
emitted=0
dirs_done=0
for entry in ./* ./.[!.]* ./..?*; do
  if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi
  name=\${entry#./}
  case "$name" in
    .*) [ "$show_hidden" = "1" ] || continue ;;
  esac
  if [ -L "$entry" ]; then
    if [ -d "$entry" ]; then kind=ld
    elif [ -e "$entry" ]; then kind=lf
    else kind=lb
    fi
  elif [ -d "$entry" ]; then kind=d
  else kind=f
  fi
  if [ "$emitted" -lt "$max_results" ]; then
    printf '%s\\000%s\\000' "$kind" "$name"
    emitted=$((emitted + 1))
  fi
  if [ "$kind" = "d" ] && [ "$dirs_done" -lt "$max_dirs" ]; then
    case "$name" in
      .git|node_modules|target|.nsh|dist|build|__pycache__|.venv) continue ;;
    esac
    dirs_done=$((dirs_done + 1))
    for sub in "$entry"/* "$entry"/.[!.]* "$entry"/..?*; do
      if [ ! -e "$sub" ] && [ ! -L "$sub" ]; then continue; fi
      sub_name=\${sub#"$entry"/}
      case "$sub_name" in
        .*) [ "$show_hidden" = "1" ] || continue ;;
      esac
      if [ -L "$sub" ]; then
        if [ -d "$sub" ]; then skind=ld
        elif [ -e "$sub" ]; then skind=lf
        else skind=lb
        fi
      elif [ -d "$sub" ]; then skind=d
      else skind=f
      fi
      if [ "$emitted" -lt "$max_results" ]; then
        printf '%s\\000%s/%s\\000' "$skind" "$name" "$sub_name"
        emitted=$((emitted + 1))
      fi
    done
  fi
done
printf 'END\\000'`;

export function parseShallowLocate(
  rootPath: string,
  query: string,
  bytes: readonly number[],
): ShallowLocateResult {
  const normRoot = normalizePosixPath(rootPath) || "/";
  const raw = decodeUtf8(bytes);
  const parts = raw.split("\0");
  if (parts.length < 4 || parts[0] !== "OMG_LOCATE_V1") {
    return {
      query,
      matches: [],
      scannedDirs: 0,
      truncated: false,
      error: "Unexpected locate response.",
    };
  }
  if (parts[1] === "ERR") {
    return {
      query,
      matches: [],
      scannedDirs: 0,
      truncated: false,
      error: parts[2] || "Locate failed.",
    };
  }
  if (parts[1] !== "OK") {
    return {
      query,
      matches: [],
      scannedDirs: 0,
      truncated: false,
      error: "Invalid locate status.",
    };
  }

  const [dirsStr, truncStr] = (parts[2] ?? "0:0").split(":");
  const scannedDirs = Number(dirsStr) || 0;
  const truncated = truncStr === "1";

  const matches: ShallowLocateMatch[] = [];
  let sawEnd = false;
  let i = 3;
  while (i < parts.length) {
    const typeCode = parts[i]!;
    if (typeCode === "END") {
      sawEnd = true;
      break;
    }
    if (i + 1 >= parts.length) break;
    const relPath = parts[i + 1]!;
    i += 2;
    if (!relPath || relPath.startsWith("/")) continue;

    const name = baseName(relPath);
    const m = matchFilename(query, name, relPath);
    if (!m.matched) continue;

    let kind: FileEntryKind = "file";
    let isDirectory = false;
    let isSymlink = false;
    let symlinkTargetKind: SymlinkTargetKind | null = null;
    if (typeCode === "d") {
      kind = "directory";
      isDirectory = true;
    } else if (typeCode === "ld") {
      kind = "symlink";
      isSymlink = true;
      symlinkTargetKind = "directory";
      isDirectory = true;
    } else if (typeCode === "lf") {
      kind = "symlink";
      isSymlink = true;
      symlinkTargetKind = "file";
    } else if (typeCode === "lb") {
      kind = "symlink";
      isSymlink = true;
      symlinkTargetKind = "broken";
    }

    const depth = relPath.includes("/") ? 2 : 1;
    matches.push({
      name,
      path: joinPosixPath(normRoot, relPath),
      relativePath: relPath,
      kind,
      isDirectory,
      isSymlink,
      symlinkTargetKind,
      depth,
      matchIndices: m.indices,
    });
  }

  if (!sawEnd) {
    return {
      query,
      matches: [],
      scannedDirs,
      truncated: true,
      error: "Locate response was incomplete.",
    };
  }

  matches.sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth;
    return compareFileEntries(a, b);
  });

  return {
    query,
    matches,
    scannedDirs,
    truncated,
    error: null,
  };
}

// ---------------------------------------------------------------------------
// 4. Provider Factory
// ---------------------------------------------------------------------------

export function createFilesProvider(runPaneCommand: PaneCommandRunner): FilesProvider {
  return {
    async listDirectory(
      target: PaneTarget,
      dirPath: string,
      options: ListDirectoryOptions = {},
    ): Promise<DirectoryListingResult | null> {
      const normalized = normalizePosixPath(dirPath) || "/";
      const maxEntries = Math.max(1, Math.min(20_000, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES)));
      const maxBytes = Math.max(4_096, Math.min(850_000, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES)));
      const timeoutMs = clampTimeout(options.timeoutMs);

      let result: CommandResult | null;
      try {
        result = await runPaneCommand(
          target,
          ["/bin/sh", "-c", LIST_DIR_SCRIPT, "omg-files-ls", normalized, String(maxEntries), String(maxBytes)],
          timeoutMs,
        );
      } catch (error) {
        return {
          path: normalized,
          entries: [],
          totalCount: 0,
          truncated: false,
          error: classifyTransportError(error),
        };
      }

      // `null` means the target became stale/changed while the command was in flight.
      if (!result) return null;

      if (result.stdout.length > 0) {
        const parsed = parseDirectoryListing(normalized, result.stdout);
        if (parsed.error?.code !== "parse-error" || result.code === 0) {
          return parsed;
        }
      }

      const stderrText = decodeUtf8(result.stderr).trim();
      return {
        path: normalized,
        entries: [],
        totalCount: 0,
        truncated: false,
        error: {
          code: /permission denied|operation not permitted/i.test(stderrText)
            ? "permission-denied"
            : /no such file/i.test(stderrText)
              ? "not-found"
              : /not a directory/i.test(stderrText)
                ? "not-a-directory"
                : "unknown",
          message: stderrText.slice(0, 300) || `Directory listing failed (exit ${result.code}).`,
        },
      };
    },

    async getGitStatus(
      target: PaneTarget,
      rootPath: string,
      options: GitStatusOptions = {},
    ): Promise<GitStatusSnapshot | null> {
      const normalized = normalizePosixPath(rootPath) || "/";
      const timeoutMs = clampTimeout(options.timeoutMs);

      let result: CommandResult | null;
      try {
        result = await runPaneCommand(
          target,
          ["/bin/sh", "-c", GIT_STATUS_SCRIPT, "omg-files-git", normalized],
          timeoutMs,
        );
      } catch {
        // Gracefully degrade Git indicators on transport/git errors.
        return null;
      }

      if (!result || result.code !== 0) return null;
      return parseBatchedGitStatus(normalized, result.stdout);
    },

    async shallowLocate(
      target: PaneTarget,
      rootPath: string,
      query: string,
      options: ShallowLocateOptions = {},
    ): Promise<ShallowLocateResult | null> {
      const trimmed = query.trim();
      if (!trimmed) {
        return { query: "", matches: [], scannedDirs: 0, truncated: false, error: null };
      }

      const normalized = normalizePosixPath(rootPath) || "/";
      const showHidden = options.showHidden ? "1" : "0";
      const maxDirs = Math.max(1, Math.min(100, Math.floor(options.maxDirs ?? DEFAULT_LOCATE_MAX_DIRS)));
      const maxResults = Math.max(1, Math.min(500, Math.floor(options.maxResults ?? DEFAULT_LOCATE_MAX_RESULTS)));
      const timeoutMs = clampTimeout(options.timeoutMs ?? 6_000);

      let result: CommandResult | null;
      try {
        result = await runPaneCommand(
          target,
          [
            "/bin/sh",
            "-c",
            SHALLOW_LOCATE_SCRIPT,
            "omg-files-locate",
            normalized,
            trimmed,
            showHidden,
            String(maxDirs),
            String(maxResults),
          ],
          timeoutMs,
        );
      } catch (error) {
        return {
          query: trimmed,
          matches: [],
          scannedDirs: 0,
          truncated: false,
          error: classifyTransportError(error).message,
        };
      }

      if (!result) return null;
      return parseShallowLocate(normalized, trimmed, result.stdout);
    },
  };
}
