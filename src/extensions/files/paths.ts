// Pure POSIX path utilities, natural sorting, shell quoting, relative path
// computation, and filename matching for OMG 1.0's Files Inspector.
//
// Important: Never `.trim()` filenames or path segments — spaces, quotes,
// CJK/Unicode, and even newlines are valid bytes in POSIX filenames.

import type { FileEntry, PathBreadcrumb } from "./types";

// ---------------------------------------------------------------------------
// POSIX Path Normalization & Navigation
// ---------------------------------------------------------------------------

/** Normalizes a POSIX path: collapses repeated `/`, resolves `.` and `..`,
 *  and strips trailing `/` except for root `"/"`. Preserves whitespace, quotes,
 *  CJK, and special characters inside path segments. */
export function normalizePosixPath(input: string): string {
  if (!input) return "";
  const absolute = input.startsWith("/");
  const rawSegments = input.split("/");
  const stack: string[] = [];

  for (const segment of rawSegments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!absolute) {
        stack.push("..");
      }
      continue;
    }
    stack.push(segment);
  }

  if (absolute) {
    return "/" + stack.join("/");
  }
  return stack.length > 0 ? stack.join("/") : ".";
}

/** Joins a directory absolute path with a single verbatim entry filename.
 *  Preserves leading/trailing spaces, quotes, CJK, and newlines in `entryName`. */
export function joinEntryPath(dirPath: string, entryName: string): string {
  if (!entryName || entryName.includes("/") || entryName.includes("\0")) {
    throw new Error(`Invalid directory entry name: ${JSON.stringify(entryName)}`);
  }
  const base = normalizePosixPath(dirPath);
  if (!base || base === "/") return "/" + entryName;
  return `${base}/${entryName}`;
}

/** Joins a base POSIX path with a relative path (may contain multiple segments). */
export function joinPosixPath(basePath: string, relativePath: string): string {
  if (!relativePath) return normalizePosixPath(basePath);
  if (relativePath.startsWith("/")) return normalizePosixPath(relativePath);
  const base = normalizePosixPath(basePath);
  if (!base) return normalizePosixPath(relativePath);
  if (base === "/") return normalizePosixPath("/" + relativePath);
  return normalizePosixPath(`${base}/${relativePath}`);
}

/** Returns the parent directory of an absolute POSIX path, or `null` at `"/"`. */
export function parentPosixPath(input: string): string | null {
  const normalized = normalizePosixPath(input);
  if (!normalized || normalized === "/") return null;
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return "/";
  return normalized.slice(0, idx);
}

/** Returns the final path segment (or `"/"` for root). */
export function baseName(input: string): string {
  const normalized = normalizePosixPath(input);
  if (!normalized) return "";
  if (normalized === "/") return "/";
  const idx = normalized.lastIndexOf("/");
  return idx < 0 ? normalized : normalized.slice(idx + 1);
}

/** Returns true if `candidate` equals `root` or is strictly nested inside `root`. */
export function isPathInside(root: string, candidate: string): boolean {
  const normRoot = normalizePosixPath(root);
  const normCand = normalizePosixPath(candidate);
  if (!normRoot || !normCand) return false;
  if (normRoot === normCand) return true;
  if (normRoot === "/") return normCand.startsWith("/");
  return normCand.startsWith(normRoot + "/");
}

/** Computes a POSIX relative path from `fromRoot` to `targetPath`. */
export function relativePosixPath(fromRoot: string, targetPath: string): string {
  const from = normalizePosixPath(fromRoot);
  const to = normalizePosixPath(targetPath);
  if (!from || !to) return to || ".";
  if (from === to) return ".";

  const fromParts = from === "/" ? [] : from.slice(1).split("/");
  const toParts = to === "/" ? [] : to.slice(1).split("/");

  let common = 0;
  const limit = Math.min(fromParts.length, toParts.length);
  while (common < limit && fromParts[common] === toParts[common]) {
    common++;
  }

  const upCount = fromParts.length - common;
  const segments: string[] = [];
  for (let i = 0; i < upCount; i++) segments.push("..");
  for (let i = common; i < toParts.length; i++) segments.push(toParts[i]!);
  return segments.length > 0 ? segments.join("/") : ".";
}

/** Builds path breadcrumbs from `"/"` down to `absPath`. */
export function buildBreadcrumbs(absPath: string): PathBreadcrumb[] {
  const normalized = normalizePosixPath(absPath);
  if (!normalized || !normalized.startsWith("/")) return [];
  if (normalized === "/") return [{ name: "/", path: "/" }];

  const parts = normalized.slice(1).split("/");
  const result: PathBreadcrumb[] = [{ name: "/", path: "/" }];
  let current = "";
  for (const part of parts) {
    current += "/" + part;
    result.push({ name: part, path: current });
  }
  return result;
}

/** Returns true for dotfiles (names starting with `.`). */
export function isHiddenName(name: string): boolean {
  return name.startsWith(".");
}

/** Returns true if text contains ASCII control characters (0x00-0x1f or 0x7f). */
export function containsControlChars(text: string): boolean {
  return /[\x00-\x1f\x7f]/.test(text);
}

/** Formats a filename/path for single-line UI display by escaping control characters
 *  while preserving the raw path elsewhere for commands and copy actions. */
export function sanitizeDisplayName(name: string): string {
  return name.replace(/[\x00-\x1f\x7f]/g, (ch) => {
    switch (ch) {
      case "\n":
        return "\\n";
      case "\r":
        return "\\r";
      case "\t":
        return "\\t";
      default: {
        const hex = ch.charCodeAt(0).toString(16).padStart(2, "0");
        return `\\x${hex}`;
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Shell Quoting for Terminal Path Insertion
// ---------------------------------------------------------------------------

const SAFE_UNQUOTED_POSIX = /^[A-Za-z0-9_./:@%+=,-]+$/;

/** Safely quotes a path for insertion into a POSIX shell (without trailing Enter).
 *  - Plain safe ASCII paths remain unquoted for readability.
 *  - Paths with spaces, quotes, shell metacharacters, or Unicode use POSIX single quotes.
 *  - Paths containing control characters (e.g. `\n`, `\r`, `\t`) use ANSI-C `$'...'`
 *    quoting so zero raw control bytes are ever injected into the terminal PTY.
 *  - Rejects embedded NUL bytes (`\0`). */
export function shellQuotePosix(path: string): string {
  if (path.includes("\0")) {
    throw new Error("Path cannot contain NUL byte");
  }
  if (path.length === 0) return "''";
  if (SAFE_UNQUOTED_POSIX.test(path)) return path;

  if (containsControlChars(path)) {
    let out = "$'";
    for (let i = 0; i < path.length; i++) {
      const ch = path[i]!;
      const code = path.charCodeAt(i);
      if (ch === "\\") out += "\\\\";
      else if (ch === "'") out += "\\'";
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (code < 0x20 || code === 0x7f) {
        out += "\\x" + code.toString(16).padStart(2, "0");
      } else {
        out += ch;
      }
    }
    out += "'";
    return out;
  }

  return "'" + path.replace(/'/g, "'\\''") + "'";
}

/** Alias matching `insertPath` terminology; supports POSIX (and remote SSH targets). */
export function shellQuotePath(path: string): string {
  return shellQuotePosix(path);
}

// ---------------------------------------------------------------------------
// Deterministic Natural Sorting (Folders First, Case-Insensitive)
// ---------------------------------------------------------------------------

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** Compares two non-negative ASCII digit strings numerically without Number overflow. */
function compareDigitRuns(a: string, b: string): number {
  let i = 0;
  while (i < a.length && a.charCodeAt(i) === 48) i++;
  let j = 0;
  while (j < b.length && b.charCodeAt(j) === 48) j++;

  const lenA = a.length - i;
  const lenB = b.length - j;
  if (lenA !== lenB) return lenA < lenB ? -1 : 1;

  for (let k = 0; k < lenA; k++) {
    const ca = a.charCodeAt(i + k);
    const cb = b.charCodeAt(j + k);
    if (ca !== cb) return ca < cb ? -1 : 1;
  }
  return 0;
}

/** Case-insensitive natural comparator with deterministic total-order tie-breaker.
 *  Ensures `file2` < `file10`, `File2` < `file10`, `a2` < `A10`, `文件2` < `文件10`. */
export function compareNatural(a: string, b: string): number {
  if (a === b) return 0;

  let ia = 0;
  let ib = 0;
  const lenA = a.length;
  const lenB = b.length;
  let leadingZeroTie = 0;

  while (ia < lenA && ib < lenB) {
    const da = isAsciiDigit(a.charCodeAt(ia));
    const db = isAsciiDigit(b.charCodeAt(ib));

    if (da && db) {
      let endA = ia + 1;
      while (endA < lenA && isAsciiDigit(a.charCodeAt(endA))) endA++;
      let endB = ib + 1;
      while (endB < lenB && isAsciiDigit(b.charCodeAt(endB))) endB++;

      const segA = a.slice(ia, endA);
      const segB = b.slice(ib, endB);
      const numCmp = compareDigitRuns(segA, segB);
      if (numCmp !== 0) return numCmp;

      if (leadingZeroTie === 0 && segA.length !== segB.length) {
        // More leading zeros sorts before fewer (e.g. "02" before "2") deterministically.
        leadingZeroTie = segA.length > segB.length ? -1 : 1;
      }

      ia = endA;
      ib = endB;
      continue;
    }

    if (da !== db) {
      // Compare single character lowercased so digits vs non-digits keep standard ASCII order.
      const ca = a[ia]!.toLowerCase();
      const cb = b[ib]!.toLowerCase();
      if (ca !== cb) return ca < cb ? -1 : 1;
    }

    let endA = ia + 1;
    while (endA < lenA && !isAsciiDigit(a.charCodeAt(endA))) endA++;
    let endB = ib + 1;
    while (endB < lenB && !isAsciiDigit(b.charCodeAt(endB))) endB++;

    const segA = a.slice(ia, endA).toLowerCase();
    const segB = b.slice(ib, endB).toLowerCase();
    if (segA !== segB) return segA < segB ? -1 : 1;

    ia = endA;
    ib = endB;
  }

  if (ia < lenA) return 1;
  if (ib < lenB) return -1;

  if (leadingZeroTie !== 0) return leadingZeroTie;
  return a < b ? -1 : 1;
}

/** Sorts folders (including symlinks targeting directories) before files,
 *  then applies deterministic natural sorting by filename. */
export function compareFileEntries(
  a: Pick<FileEntry, "name" | "isDirectory">,
  b: Pick<FileEntry, "name" | "isDirectory">,
): number {
  if (a.isDirectory !== b.isDirectory) {
    return a.isDirectory ? -1 : 1;
  }
  return compareNatural(a.name, b.name);
}

// ---------------------------------------------------------------------------
// Filename Search Matching
// ---------------------------------------------------------------------------

export interface FilenameMatchResult {
  readonly matched: boolean;
  /** Matched character indices within `name` (empty if matched only via relative path). */
  readonly indices: readonly number[];
  readonly score: number;
}

/** Matches a search query against an entry's name (and optionally relative path
 *  when the query contains `/`). Supports multi-token space-separated queries
 *  and case-insensitive substring matching, returning highlight indices in `name`. */
export function matchFilename(
  query: string,
  name: string,
  relativePath?: string,
): FilenameMatchResult {
  const trimmed = query.trim();
  if (!trimmed) return { matched: true, indices: [], score: 0 };

  const lowerQuery = trimmed.toLowerCase();
  const lowerName = name.toLowerCase();

  // Path-qualified query (contains `/`): match against relative path.
  if (lowerQuery.includes("/")) {
    const target = (relativePath ?? name).toLowerCase();
    const idx = target.indexOf(lowerQuery);
    if (idx < 0) return { matched: false, indices: [], score: 0 };
    // Map overlap onto the trailing filename segment if applicable.
    const nameOffset = target.length - lowerName.length;
    const indices: number[] = [];
    for (let pos = idx; pos < idx + lowerQuery.length; pos++) {
      if (pos >= nameOffset && pos - nameOffset < lowerName.length) {
        indices.push(pos - nameOffset);
      }
    }
    return { matched: true, indices, score: idx === 0 ? 100 : 60 };
  }

  // Exact direct substring match against filename.
  const directIdx = lowerName.indexOf(lowerQuery);
  if (directIdx >= 0) {
    const indices: number[] = [];
    for (let i = 0; i < lowerQuery.length; i++) indices.push(directIdx + i);
    const score = directIdx === 0 ? (lowerName.length === lowerQuery.length ? 120 : 100) : 75;
    return { matched: true, indices, score };
  }

  // Multi-token AND match (space-separated tokens must all appear in filename or relativePath).
  const tokens = lowerQuery.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const indexSet = new Set<number>();
    const lowerRel = (relativePath ?? name).toLowerCase();
    for (const token of tokens) {
      const namePos = lowerName.indexOf(token);
      if (namePos >= 0) {
        for (let i = 0; i < token.length; i++) indexSet.add(namePos + i);
      } else if (!lowerRel.includes(token)) {
        return { matched: false, indices: [], score: 0 };
      }
    }
    return {
      matched: true,
      indices: [...indexSet].sort((a, b) => a - b),
      score: 50,
    };
  }

  return { matched: false, indices: [], score: 0 };
}
