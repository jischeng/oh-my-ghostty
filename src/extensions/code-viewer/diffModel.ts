// Pure data models for OMG 1.0's Code Viewer & Git Diff Viewer:
// language detection, large-file highlight degradation policy, unified patch
// inspection, `PatchLine[]` -> unified diff conversion, and diff search.

import type { DiffDecoration, DiffFileStatus, DiffSide } from "nsh/base";
import {
  DEFAULT_HIGHLIGHT_MAX_BYTES,
  DEFAULT_HIGHLIGHT_MAX_LINE_LENGTH,
  type DiffFileSummary,
  type DiffSearchMatch,
  type DiffSearchOptions,
  type DiffSearchResult,
  type HighlightDecision,
  type HighlightPolicyOptions,
  type PatchLine,
  type PatchSummary,
} from "./types";

// ---------------------------------------------------------------------------
// 1. Language detection aligned with `nsh/base`'s built-in `syntect` table
// ---------------------------------------------------------------------------

const FILENAME_LANGUAGES: Record<string, string> = {
  dockerfile: "Dockerfile",
  containerfile: "Dockerfile",
  makefile: "Makefile",
  gnumakefile: "Makefile",
  "makefile.am": "Makefile",
  "makefile.in": "Makefile",
  justfile: "Makefile",
  ".justfile": "Makefile",
  "cmakelists.txt": "CMake",
  "cargo.toml": "TOML",
  "cargo.lock": "TOML",
  pipfile: "TOML",
  "poetry.lock": "TOML",
  "uv.lock": "TOML",
  "pyproject.toml": "TOML",
  "rust-toolchain.toml": "TOML",
  build: "Python",
  "build.bazel": "Python",
  workspace: "Python",
  "workspace.bazel": "Python",
  "module.bazel": "Python",
  sconstruct: "Python",
  sconscript: "Python",
  gemfile: "Ruby",
  rakefile: "Ruby",
  podfile: "Ruby",
  fastfile: "Ruby",
  vagrantfile: "Ruby",
  brewfile: "Ruby",
  guardfile: "Ruby",
  ".bashrc": "Shell",
  ".bash_profile": "Shell",
  ".bash_aliases": "Shell",
  ".bash_logout": "Shell",
  ".profile": "Shell",
  ".zshrc": "Shell",
  ".zprofile": "Shell",
  ".zshenv": "Shell",
  ".zlogin": "Shell",
  ".zlogout": "Shell",
  ".envrc": "Shell",
  ".env": "Shell",
  pkgbuild: "Shell",
  ".babelrc": "JSON",
  ".eslintrc": "JSON",
  ".prettierrc": "JSON",
  ".swcrc": "JSON",
  "composer.lock": "JSON",
  "pipfile.lock": "JSON",
  "flake.lock": "JSON",
  ".clang-format": "YAML",
  ".clangd": "YAML",
  ".editorconfig": "INI",
  ".gitconfig": "INI",
  ".gitmodules": "INI",
  ".npmrc": "INI",
  ".yarnrc": "INI",
  ".pypirc": "INI",
  ".rprofile": "R",
  "mix.lock": "Elixir",
};

const EXTENSION_LANGUAGES: Record<string, string> = {
  rs: "Rust",
  js: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  jsx: "JSX",
  ts: "TypeScript",
  mts: "TypeScript",
  cts: "TypeScript",
  "d.ts": "TypeScript",
  "d.mts": "TypeScript",
  "d.cts": "TypeScript",
  tsx: "TSX",
  json: "JSON",
  jsonc: "JSON",
  json5: "JSON",
  jsonl: "JSON",
  geojson: "JSON",
  webmanifest: "JSON",
  py: "Python",
  pyw: "Python",
  pyi: "Python",
  py3: "Python",
  bzl: "Python",
  star: "Python",
  go: "Go",
  c: "C",
  h: "C",
  cpp: "C++",
  cc: "C++",
  cxx: "C++",
  "c++": "C++",
  hpp: "C++",
  hh: "C++",
  hxx: "C++",
  "h++": "C++",
  ipp: "C++",
  inl: "C++",
  cu: "C++",
  cuh: "C++",
  cs: "C#",
  csx: "C#",
  java: "Java",
  kt: "Kotlin",
  kts: "Kotlin",
  swift: "Swift",
  m: "Objective-C",
  mm: "Objective-C++",
  rb: "Ruby",
  rake: "Ruby",
  gemspec: "Ruby",
  ru: "Ruby",
  erb: "Ruby",
  php: "PHP",
  phtml: "PHP",
  php3: "PHP",
  php4: "PHP",
  php5: "PHP",
  phps: "PHP",
  lua: "Lua",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  ksh: "Shell",
  ash: "Shell",
  env: "Shell",
  ps1: "PowerShell",
  psm1: "PowerShell",
  psd1: "PowerShell",
  sql: "SQL",
  ddl: "SQL",
  dml: "SQL",
  html: "HTML",
  htm: "HTML",
  xhtml: "HTML",
  shtml: "HTML",
  xml: "XML",
  xsd: "XML",
  xsl: "XML",
  xslt: "XML",
  svg: "XML",
  plist: "XML",
  xaml: "XML",
  csproj: "XML",
  fsproj: "XML",
  vbproj: "XML",
  props: "XML",
  targets: "XML",
  resx: "XML",
  storyboard: "XML",
  xib: "XML",
  rss: "XML",
  atom: "XML",
  xliff: "XML",
  xlf: "XML",
  vue: "Vue",
  svelte: "Svelte",
  css: "CSS",
  scss: "SCSS",
  sass: "Sass",
  less: "Less",
  md: "Markdown",
  markdown: "Markdown",
  mdown: "Markdown",
  mkd: "Markdown",
  mkdn: "Markdown",
  mdx: "Markdown",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  dockerfile: "Dockerfile",
  containerfile: "Dockerfile",
  mk: "Makefile",
  mak: "Makefile",
  make: "Makefile",
  just: "Makefile",
  dart: "Dart",
  scala: "Scala",
  sc: "Scala",
  sbt: "Scala",
  ex: "Elixir",
  exs: "Elixir",
  hs: "Haskell",
  "hs-boot": "Haskell",
  hsig: "Haskell",
  zig: "Zig",
  zon: "Zig",
  graphql: "GraphQL",
  graphqls: "GraphQL",
  gql: "GraphQL",
  diff: "Diff",
  patch: "Diff",
  rej: "Diff",
  pl: "Perl",
  pm: "Perl",
  t: "Perl",
  pod: "Perl",
  r: "R",
  rprofile: "R",
  jl: "Julia",
  erl: "Erlang",
  hrl: "Erlang",
  clj: "Clojure",
  cljs: "Clojure",
  cljc: "Clojure",
  edn: "Clojure",
  ml: "OCaml",
  mli: "OCaml",
  fs: "F#",
  fsi: "F#",
  fsx: "F#",
  nix: "Nix",
  fish: "Fish",
  proto: "Protocol Buffers",
  tf: "Terraform",
  tfvars: "Terraform",
  hcl: "Terraform",
  ini: "INI",
  cfg: "INI",
  conf: "INI",
  properties: "INI",
  inf: "INI",
  cmake: "CMake",
};

/** Infers a `nsh/base`-compatible syntax language name from a path or filename, or `null` for plain text. */
export function detectLanguage(path?: string | null): string | null {
  if (!path) return null;
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;

  const sep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = sep >= 0 ? trimmed.slice(sep + 1) : trimmed;
  if (!base || base === "." || base === "..") return null;

  const lower = base.toLowerCase();
  const exact = FILENAME_LANGUAGES[lower];
  if (exact) return exact;

  // Match longest extension first (e.g. "types.d.ts" -> "d.ts", "foo.hs-boot" -> "hs-boot").
  let dot = lower.indexOf(".");
  while (dot !== -1) {
    const ext = lower.slice(dot + 1);
    if (ext && dot > 0) {
      const found = EXTENSION_LANGUAGES[ext];
      if (found) return found;
    }
    dot = lower.indexOf(".", dot + 1);
  }

  // Stem-based variants like "Dockerfile.dev", "Makefile.local", ".env.production".
  if (lower.startsWith("dockerfile.") || lower.startsWith("containerfile.")) {
    return "Dockerfile";
  }
  if (
    lower.startsWith("makefile.") ||
    lower.startsWith("gnumakefile.") ||
    lower.startsWith("justfile.")
  ) {
    return "Makefile";
  }
  if (
    lower.startsWith(".env.") ||
    lower.startsWith(".bashrc.") ||
    lower.startsWith(".zshrc.")
  ) {
    return "Shell";
  }

  return null;
}

// ---------------------------------------------------------------------------
// 2. Highlight degradation policy
// ---------------------------------------------------------------------------

function formatSizeCompact(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mib = bytes / (1024 * 1024);
    return `${mib >= 10 ? mib.toFixed(0) : mib.toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    const kib = bytes / 1024;
    return `${kib >= 10 ? kib.toFixed(0) : kib.toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

/** Decides whether automatic syntax highlighting should run or degrade to plain text. */
export function decideHighlight(
  bytes: number,
  maxLineLength: number,
  options?: HighlightPolicyOptions,
): HighlightDecision {
  const maxBytes = options?.maxBytes ?? DEFAULT_HIGHLIGHT_MAX_BYTES;
  const maxLine = options?.maxLineLength ?? DEFAULT_HIGHLIGHT_MAX_LINE_LENGTH;

  if (bytes > maxBytes) {
    return {
      enabled: false,
      degraded: true,
      reason: "large_file",
      detail: `Syntax highlighting paused for large content (${formatSizeCompact(bytes)} exceeds ${formatSizeCompact(maxBytes)}). Soft wrap kept off for smooth scrolling.`,
    };
  }

  if (maxLineLength > maxLine) {
    return {
      enabled: false,
      degraded: true,
      reason: "long_line",
      detail: `Syntax highlighting paused due to ultra-long line (${maxLineLength.toLocaleString("en-US")} chars exceeds ${maxLine.toLocaleString("en-US")}). Soft wrap kept off for smooth scrolling.`,
    };
  }

  return { enabled: true, degraded: false };
}

// ---------------------------------------------------------------------------
// 3. Unified / Git patch parsing & inspection (mirrors `nsh-base` `patch.rs`)
// ---------------------------------------------------------------------------

interface ParsedHunkLine {
  kind: "context" | "add" | "remove" | "no_newline";
  text: string;
}

interface ParsedHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: ParsedHunkLine[];
}

interface ParsedFilePatch {
  oldPath?: string;
  newPath?: string;
  hunks: ParsedHunk[];
  binary: boolean;
  isNew: boolean;
  isDeleted: boolean;
  renamed: boolean;
  copied: boolean;
  modeChanged: boolean;
  similarity?: number;
  added: number;
  deleted: number;
}

interface ParsedPatchResult {
  valid: boolean;
  files: ParsedFilePatch[];
  error?: string;
  lineCount: number;
  maxLineLength: number;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
const utf8Encoder = new TextEncoder();

function stripTrailingCR(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** Unquotes a Git C-quoted string (`"..."`) with octal UTF-8 byte escapes, matching `nsh-base/src/diff/patch.rs`. */
function unquoteGitString(text: string): [string, string] | null {
  if (!text.startsWith('"')) return null;
  const bytes: number[] = [];
  let i = 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      return [utf8Decoder.decode(new Uint8Array(bytes)), text.slice(i + 1)];
    }
    if (ch === "\\") {
      if (i + 1 >= text.length) return null;
      const esc = text[i + 1]!;
      i += 2;
      switch (esc) {
        case "a":
          bytes.push(0x07);
          break;
        case "b":
          bytes.push(0x08);
          break;
        case "f":
          bytes.push(0x0c);
          break;
        case "n":
          bytes.push(0x0a);
          break;
        case "r":
          bytes.push(0x0d);
          break;
        case "t":
          bytes.push(0x09);
          break;
        case "v":
          bytes.push(0x0b);
          break;
        default:
          if (esc >= "0" && esc <= "7") {
            let value = esc.charCodeAt(0) - 48;
            for (let k = 0; k < 2 && i < text.length; k++) {
              const d = text[i]!;
              if (d >= "0" && d <= "7") {
                value = value * 8 + (d.charCodeAt(0) - 48);
                i++;
              } else {
                break;
              }
            }
            if (value > 255) return null;
            bytes.push(value);
          } else {
            for (const b of utf8Encoder.encode(esc)) bytes.push(b);
          }
      }
    } else {
      const cp = text.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      for (const b of utf8Encoder.encode(text.slice(i, i + step))) bytes.push(b);
      i += step;
    }
  }
  return null;
}

function unquoteName(name: string): string {
  const res = unquoteGitString(name);
  return res && res[1] === "" ? res[0] : name;
}

function stripPrefix(name: string, prefix?: string): string {
  return prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function parseGitDiffNames(names: string): [string, string] | null {
  if (names.startsWith('"')) {
    const first = unquoteGitString(names);
    if (!first || !first[1].startsWith(" ")) return null;
    const rest = first[1].slice(1);
    const second = rest.startsWith('"') ? unquoteGitString(rest)?.[0] : rest;
    if (second == null) return null;
    return [stripPrefix(first[0], "a/"), stripPrefix(second, "b/")];
  }
  const quotedB = names.indexOf(' "b/');
  if (quotedB >= 0) {
    const second = unquoteGitString(names.slice(quotedB + 1))?.[0];
    if (second == null) return null;
    return [stripPrefix(names.slice(0, quotedB), "a/"), stripPrefix(second, "b/")];
  }
  const half = Math.floor(names.length / 2);
  if (names.length % 2 === 1 && names[half] === " ") {
    const oldRaw = names.slice(0, half);
    const newRaw = names.slice(half + 1);
    if (stripPrefix(oldRaw, "a/") === stripPrefix(newRaw, "b/")) {
      return [stripPrefix(oldRaw, "a/"), stripPrefix(newRaw, "b/")];
    }
  }
  const splitAt = names.indexOf(" b/");
  if (splitAt < 0) return null;
  return [stripPrefix(names.slice(0, splitAt), "a/"), names.slice(splitAt + 3)];
}

function parseHeaderPath(raw: string, prefix?: string): string | undefined {
  const tab = raw.indexOf("\t");
  const name = (tab >= 0 ? raw.slice(0, tab) : raw).trimEnd();
  if (!name || name === "/dev/null") return undefined;
  return stripPrefix(unquoteName(name), prefix);
}

function parseHunkHeader(line: string): ParsedHunk | null {
  if (!line.startsWith("@@ ")) return null;
  const body = line.slice(3);
  const end = body.indexOf(" @@");
  if (end < 0) return null;
  const parts = body.slice(0, end).trim().split(/\s+/);
  if (parts.length !== 2) return null;
  const oldSpec = parts[0]!;
  const newSpec = parts[1]!;
  if (!oldSpec.startsWith("-") || !newSpec.startsWith("+")) return null;

  const parseRange = (spec: string): [number, number] | null => {
    const comma = spec.indexOf(",");
    const startStr = comma >= 0 ? spec.slice(0, comma) : spec;
    const countStr = comma >= 0 ? spec.slice(comma + 1) : "1";
    if (!/^\d+$/.test(startStr) || !/^\d+$/.test(countStr)) return null;
    return [Number(startStr), Number(countStr)];
  };

  const oldRange = parseRange(oldSpec.slice(1));
  const newRange = parseRange(newSpec.slice(1));
  if (!oldRange || !newRange) return null;

  const trailing = body.slice(end + 3);
  return {
    oldStart: oldRange[0],
    oldCount: oldRange[1],
    newStart: newRange[0],
    newCount: newRange[1],
    header: trailing.startsWith(" ") ? trailing.slice(1) : trailing,
    lines: [],
  };
}

function parseBinaryFilesLine(line: string): [string | undefined, string | undefined] | null {
  // Format: "Binary files a/foo and b/foo differ" or "Binary files /dev/null and b/foo differ"
  const m = /^Binary files (.+) and (.+) differ$/.exec(line);
  if (!m) return null;
  const oldRaw = m[1]!;
  const newRaw = m[2]!;
  const oldPath = oldRaw === "/dev/null" ? undefined : stripPrefix(unquoteName(oldRaw), "a/");
  const newPath = newRaw === "/dev/null" ? undefined : stripPrefix(unquoteName(newRaw), "b/");
  return [oldPath, newPath];
}

function applyExtendedHeader(file: ParsedFilePatch, line: string): boolean {
  if (line.startsWith("new file mode ")) {
    file.oldPath = undefined;
    file.isNew = true;
    return true;
  }
  if (line.startsWith("deleted file mode ")) {
    file.newPath = undefined;
    file.isDeleted = true;
    return true;
  }
  if (line.startsWith("old mode ") || line.startsWith("new mode ")) {
    file.modeChanged = true;
    return true;
  }
  if (line.startsWith("rename from ")) {
    file.renamed = true;
    file.oldPath = unquoteName(line.slice("rename from ".length));
    return true;
  }
  if (line.startsWith("rename to ")) {
    file.renamed = true;
    file.newPath = unquoteName(line.slice("rename to ".length));
    return true;
  }
  if (line.startsWith("copy from ")) {
    file.copied = true;
    file.oldPath = unquoteName(line.slice("copy from ".length));
    return true;
  }
  if (line.startsWith("copy to ")) {
    file.copied = true;
    file.newPath = unquoteName(line.slice("copy to ".length));
    return true;
  }
  if (line.startsWith("similarity index ")) {
    const num = Number(line.slice("similarity index ".length).replace(/%$/, ""));
    if (!Number.isNaN(num)) file.similarity = num;
    return true;
  }
  if (line.startsWith("dissimilarity index ") || line.startsWith("index ")) {
    return true;
  }
  if (line.startsWith("Binary files ") || line === "GIT binary patch") {
    file.binary = true;
    const names = parseBinaryFilesLine(line);
    if (names) {
      if (names[0] === undefined) file.isNew = true;
      if (names[1] === undefined) file.isDeleted = true;
      if (!file.oldPath && names[0]) file.oldPath = names[0];
      if (!file.newPath && names[1]) file.newPath = names[1];
    }
    return true;
  }
  return false;
}

function emptyFilePatch(): ParsedFilePatch {
  return {
    hunks: [],
    binary: false,
    isNew: false,
    isDeleted: false,
    renamed: false,
    copied: false,
    modeChanged: false,
    added: 0,
    deleted: 0,
  };
}

function parsePatchInternal(patch: string): ParsedPatchResult {
  if (!patch) {
    return { valid: true, files: [], lineCount: 0, maxLineLength: 0 };
  }

  const lines = patch.split("\n");
  if (patch.endsWith("\n")) lines.pop();

  let maxLineLength = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx]!;
    const len = raw.endsWith("\r") ? raw.length - 1 : raw.length;
    if (len > maxLineLength) maxLineLength = len;
  }
  const lineCount = lines.length;

  const files: ParsedFilePatch[] = [];
  let git = false;
  let i = 0;

  while (i < lines.length) {
    const line = stripTrailingCR(lines[i]!);

    if (line.startsWith("diff --git ")) {
      git = true;
      const file = emptyFilePatch();
      const names = parseGitDiffNames(line.slice("diff --git ".length));
      if (names) {
        file.oldPath = names[0];
        file.newPath = names[1];
      }
      files.push(file);
    } else if (
      git &&
      files.length > 0 &&
      files[files.length - 1]!.hunks.length === 0 &&
      applyExtendedHeader(files[files.length - 1]!, line)
    ) {
      // Consumed by extended header parser.
    } else if (
      line.startsWith("--- ") &&
      i + 1 < lines.length &&
      stripTrailingCR(lines[i + 1]!).startsWith("+++ ")
    ) {
      const last = files[files.length - 1];
      if (!last || last.hunks.length > 0 || !git) {
        git = false;
        files.push(emptyFilePatch());
      }
      const next = stripTrailingCR(lines[i + 1]!);
      const file = files[files.length - 1]!;
      file.oldPath = parseHeaderPath(line.slice(4), git ? "a/" : undefined);
      file.newPath = parseHeaderPath(next.slice(4), git ? "b/" : undefined);
      if (file.oldPath === undefined && file.newPath !== undefined) file.isNew = true;
      if (file.oldPath !== undefined && file.newPath === undefined) file.isDeleted = true;
      i += 1;
    } else if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      // Standalone binary notice without preceding `diff --git`.
      const file = emptyFilePatch();
      file.binary = true;
      const names = parseBinaryFilesLine(line);
      if (names) {
        file.oldPath = names[0];
        file.newPath = names[1];
        if (!names[0] && names[1]) file.isNew = true;
        if (names[0] && !names[1]) file.isDeleted = true;
      }
      files.push(file);
    } else if (line.startsWith("@@ ")) {
      if (files.length === 0) {
        files.push(emptyFilePatch());
      }
      const headerLineNo = i + 1;
      const hunk = parseHunkHeader(line);
      if (!hunk) {
        return {
          valid: false,
          files,
          error: `Line ${headerLineNo}: malformed hunk header.`,
          lineCount,
          maxLineLength,
        };
      }
      const file = files[files.length - 1]!;
      let oldLeft = hunk.oldCount;
      let newLeft = hunk.newCount;

      while (i + 1 < lines.length) {
        const nextRaw = lines[i + 1]!;
        if (oldLeft === 0 && newLeft === 0 && !nextRaw.startsWith("\\")) {
          break;
        }
        const first = nextRaw[0];
        let parsed: ParsedHunkLine;
        let oldConsume = 0;
        let newConsume = 0;

        if (first === "\\") {
          parsed = { kind: "no_newline", text: nextRaw };
        } else if (first === "+") {
          parsed = { kind: "add", text: nextRaw.slice(1) };
          newConsume = 1;
          file.added++;
        } else if (first === "-") {
          parsed = { kind: "remove", text: nextRaw.slice(1) };
          oldConsume = 1;
          file.deleted++;
        } else if (first === " ") {
          parsed = { kind: "context", text: nextRaw.slice(1) };
          oldConsume = 1;
          newConsume = 1;
        } else if (nextRaw === "" || nextRaw === "\r") {
          parsed = { kind: "context", text: nextRaw };
          oldConsume = 1;
          newConsume = 1;
        } else {
          return {
            valid: false,
            files,
            error: `Line ${i + 2}: unexpected content inside hunk.`,
            lineCount,
            maxLineLength,
          };
        }

        if (oldConsume > oldLeft || newConsume > newLeft) {
          return {
            valid: false,
            files,
            error: `Line ${i + 2}: hunk at line ${headerLineNo} exceeds header line counts.`,
            lineCount,
            maxLineLength,
          };
        }
        oldLeft -= oldConsume;
        newLeft -= newConsume;
        hunk.lines.push(parsed);
        i += 1;
      }

      if (oldLeft > 0 || newLeft > 0) {
        return {
          valid: false,
          files,
          error: `Line ${i + 1}: hunk at line ${headerLineNo} ended early.`,
          lineCount,
          maxLineLength,
        };
      }
      file.hunks.push(hunk);
    }

    i += 1;
  }

  return { valid: true, files, lineCount, maxLineLength };
}

function fileStatusOf(file: ParsedFilePatch): DiffFileStatus {
  if (!file.oldPath && file.newPath) return "added";
  if (file.oldPath && !file.newPath) return "deleted";
  if (file.isNew && !file.isDeleted) return "added";
  if (file.isDeleted && !file.isNew) return "deleted";
  if (file.renamed) return "renamed";
  if (file.copied) return "copied";
  return "modified";
}

function fileDisplayPath(file: ParsedFilePatch): string {
  return file.newPath ?? file.oldPath ?? "";
}

/** Summarizes a unified/git diff patch, classifying empty, binary-only, rename/metadata-only, and malformed inputs. */
export function inspectPatch(patch: string): PatchSummary {
  if (!patch || !patch.trim()) {
    return {
      valid: true,
      empty: true,
      binaryOnly: false,
      metadataOnly: false,
      fileCount: 0,
      hunkCount: 0,
      added: 0,
      deleted: 0,
      lineCount: 0,
      maxLineLength: 0,
      files: [],
      note: "No changes to display.",
    };
  }

  const parsed = parsePatchInternal(patch);
  const files: DiffFileSummary[] = parsed.files.map((f) => {
    const status = fileStatusOf(f);
    return {
      path: fileDisplayPath(f),
      oldPath: f.renamed || f.copied ? f.oldPath : undefined,
      status,
      added: f.added,
      deleted: f.deleted,
      binary: f.binary,
      hunks: f.hunks.length,
    };
  });

  let hunkCount = 0;
  let added = 0;
  let deleted = 0;
  for (const f of files) {
    hunkCount += f.hunks;
    added += f.added;
    deleted += f.deleted;
  }

  if (!parsed.valid) {
    return {
      valid: false,
      empty: false,
      binaryOnly: false,
      metadataOnly: false,
      fileCount: files.length,
      hunkCount,
      added,
      deleted,
      lineCount: parsed.lineCount,
      maxLineLength: parsed.maxLineLength,
      files,
      note: parsed.error ?? "Malformed unified diff.",
    };
  }

  if (files.length === 0) {
    return {
      valid: false,
      empty: false,
      binaryOnly: false,
      metadataOnly: false,
      fileCount: 0,
      hunkCount: 0,
      added: 0,
      deleted: 0,
      lineCount: parsed.lineCount,
      maxLineLength: parsed.maxLineLength,
      files: [],
      note: "Input does not contain a valid unified diff header or hunk.",
    };
  }

  const binaryOnly = files.every((f) => f.binary);
  const metadataOnly = !binaryOnly && hunkCount === 0;

  let note: string | undefined;
  if (binaryOnly) {
    note =
      files.length === 1
        ? `Binary file changed (${files[0]!.path || "binary"}).`
        : `${files.length} binary files changed.`;
  } else if (metadataOnly) {
    if (files.length === 1) {
      const f = files[0]!;
      if (f.status === "renamed" && f.oldPath) {
        note = `Renamed ${f.oldPath} -> ${f.path} with no content changes.`;
      } else if (f.status === "copied" && f.oldPath) {
        note = `Copied ${f.oldPath} -> ${f.path} with no content changes.`;
      } else if (f.status === "added") {
        note = `Added empty file ${f.path}.`;
      } else if (f.status === "deleted") {
        note = `Deleted empty file ${f.path}.`;
      } else {
        note = `File mode or metadata changed for ${f.path} with no content edits.`;
      }
    } else {
      note = `${files.length} files changed metadata (renames, modes, or empty files) with no line edits.`;
    }
  }

  return {
    valid: true,
    empty: false,
    binaryOnly,
    metadataOnly,
    fileCount: files.length,
    hunkCount,
    added,
    deleted,
    lineCount: parsed.lineCount,
    maxLineLength: parsed.maxLineLength,
    files,
    note,
  };
}

// ---------------------------------------------------------------------------
// 4. `PatchLine[]` -> valid Git unified diff conversion
// ---------------------------------------------------------------------------

function needsGitQuoting(value: string, forceQuoteSpaces: boolean): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code >= 0x7f || value[i] === '"' || value[i] === "\\") {
      return true;
    }
    if (forceQuoteSpaces && value[i] === " ") return true;
  }
  return false;
}

function quoteGitPath(fullPath: string, forceQuoteSpaces: boolean): string {
  if (!needsGitQuoting(fullPath, forceQuoteSpaces)) return fullPath;
  const bytes = utf8Encoder.encode(fullPath);
  let out = '"';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0x22) out += '\\"';
    else if (b === 0x5c) out += "\\\\";
    else if (b === 0x09) out += "\\t";
    else if (b === 0x0a) out += "\\n";
    else if (b === 0x0d) out += "\\r";
    else if (b < 0x20 || b >= 0x7f) {
      out += "\\" + b.toString(8).padStart(3, "0");
    } else {
      out += String.fromCharCode(b);
    }
  }
  out += '"';
  return out;
}

interface HunkDraft {
  oldStart: number;
  newStart: number;
  oldCount: number;
  newCount: number;
  header: string;
  body: string[];
}

function parseHunkMeta(text: string): { oldStart: number; newStart: number; header: string } {
  const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(text);
  if (!m) return { oldStart: 1, newStart: 1, header: "" };
  const tail = m[3] ?? "";
  return {
    oldStart: Number(m[1]),
    newStart: Number(m[2]),
    header: tail.startsWith(" ") ? tail.slice(1) : tail,
  };
}

function buildSectionUnified(
  section: PatchLine[],
  fallbackPath?: string,
  fallbackOldPath?: string,
): string {
  let gitOld: string | undefined;
  let gitNew: string | undefined;
  let renameFrom: string | undefined;
  let renameTo: string | undefined;
  let copyFrom: string | undefined;
  let copyTo: string | undefined;
  let isNew = false;
  let isDeleted = false;
  let isBinary = false;
  let hasNewFileMode = false;
  let hasDeletedFileMode = false;
  let hasRenameHeader = false;
  let hasBinaryLine = false;
  const extendedHeaders: string[] = [];

  const hunks: HunkDraft[] = [];
  let current: HunkDraft | null = null;

  const ensureHunk = (line: PatchLine) => {
    if (current) return current;
    const n = /^\d+$/.test(line.number) ? Number(line.number) : 1;
    current = {
      oldStart: line.kind === "add" ? 0 : n,
      newStart: line.kind === "remove" ? 0 : n,
      oldCount: 0,
      newCount: 0,
      header: "",
      body: [],
    };
    hunks.push(current);
    return current;
  };

  for (const row of section) {
    if (row.kind === "meta") {
      const text = stripTrailingCR(row.text);
      if (text.startsWith("\\")) {
        if (current) current.body.push(text);
        continue;
      }
      if (text.startsWith("diff --git ")) {
        const names = parseGitDiffNames(text.slice("diff --git ".length));
        if (names) {
          gitOld = names[0];
          gitNew = names[1];
        }
        continue;
      }
      if (text.startsWith("--- ") || text.startsWith("+++ ") || text.startsWith("index ")) {
        continue;
      }
      if (text.startsWith("new file mode ")) {
        isNew = true;
        hasNewFileMode = true;
        extendedHeaders.push(text);
        continue;
      }
      if (text.startsWith("deleted file mode ")) {
        isDeleted = true;
        hasDeletedFileMode = true;
        extendedHeaders.push(text);
        continue;
      }
      if (text.startsWith("rename from ")) {
        renameFrom = unquoteName(text.slice("rename from ".length));
        hasRenameHeader = true;
        extendedHeaders.push(text);
        continue;
      }
      if (text.startsWith("rename to ")) {
        renameTo = unquoteName(text.slice("rename to ".length));
        hasRenameHeader = true;
        extendedHeaders.push(text);
        continue;
      }
      if (text.startsWith("copy from ")) {
        copyFrom = unquoteName(text.slice("copy from ".length));
        hasRenameHeader = true;
        extendedHeaders.push(text);
        continue;
      }
      if (text.startsWith("copy to ")) {
        copyTo = unquoteName(text.slice("copy to ".length));
        hasRenameHeader = true;
        extendedHeaders.push(text);
        continue;
      }
      if (text.startsWith("Binary files ") || text === "GIT binary patch") {
        isBinary = true;
        hasBinaryLine = true;
        const names = parseBinaryFilesLine(text);
        if (names) {
          if (!names[0] && names[1]) isNew = true;
          if (names[0] && !names[1]) isDeleted = true;
          if (!gitOld && names[0]) gitOld = names[0];
          if (!gitNew && names[1]) gitNew = names[1];
        }
        extendedHeaders.push(text);
        continue;
      }
      if (
        text.startsWith("old mode ") ||
        text.startsWith("new mode ") ||
        text.startsWith("similarity index ") ||
        text.startsWith("dissimilarity index ")
      ) {
        extendedHeaders.push(text);
      }
      continue;
    }

    if (row.kind === "hunk") {
      const meta = parseHunkMeta(stripTrailingCR(row.text));
      current = {
        oldStart: meta.oldStart,
        newStart: meta.newStart,
        oldCount: 0,
        newCount: 0,
        header: meta.header,
        body: [],
      };
      hunks.push(current);
      continue;
    }

    const hunk = ensureHunk(row);
    if (row.kind === "context") {
      hunk.body.push(row.text.startsWith(" ") ? row.text : ` ${row.text}`);
      hunk.oldCount++;
      hunk.newCount++;
    } else if (row.kind === "add") {
      hunk.body.push(row.text.startsWith("+") ? row.text : `+${row.text}`);
      hunk.newCount++;
    } else if (row.kind === "remove") {
      hunk.body.push(row.text.startsWith("-") ? row.text : `-${row.text}`);
      hunk.oldCount++;
    }
  }

  // Filter out completely empty hunks (e.g. stray hunk header with 0 lines).
  const validHunks = hunks.filter((h) => h.oldCount > 0 || h.newCount > 0);
  if (validHunks.length === 0 && extendedHeaders.length === 0 && !gitOld && !gitNew && !isBinary) {
    return "";
  }

  if (!isNew && !isDeleted && validHunks.length === 1) {
    const only = validHunks[0]!;
    if (only.oldStart === 0 && only.oldCount === 0 && only.newCount > 0) isNew = true;
    else if (only.newStart === 0 && only.newCount === 0 && only.oldCount > 0) isDeleted = true;
  }

  const resolvedNew = renameTo ?? copyTo ?? gitNew ?? fallbackPath ?? fallbackOldPath ?? "file";
  const resolvedOld = renameFrom ?? copyFrom ?? gitOld ?? fallbackOldPath ?? fallbackPath ?? resolvedNew;
  const renamedViaArgs = Boolean(fallbackOldPath && fallbackPath && fallbackOldPath !== fallbackPath);
  const diffNamesDiffer = resolvedOld !== resolvedNew;

  const out: string[] = [];
  out.push(
    `diff --git ${quoteGitPath(`a/${resolvedOld}`, diffNamesDiffer)} ${quoteGitPath(`b/${resolvedNew}`, diffNamesDiffer)}`,
  );

  if (isNew && !hasNewFileMode) out.push("new file mode 100644");
  if (isDeleted && !hasDeletedFileMode) out.push("deleted file mode 100644");
  if (renamedViaArgs && !hasRenameHeader) {
    out.push(`rename from ${quoteGitPath(resolvedOld, false)}`);
    out.push(`rename to ${quoteGitPath(resolvedNew, false)}`);
  }
  for (const h of extendedHeaders) out.push(h);

  if (isBinary) {
    if (!hasBinaryLine) {
      const oldDisp = isNew ? "/dev/null" : quoteGitPath(`a/${resolvedOld}`, false);
      const newDisp = isDeleted ? "/dev/null" : quoteGitPath(`b/${resolvedNew}`, false);
      out.push(`Binary files ${oldDisp} and ${newDisp} differ`);
    }
    return out.join("\n");
  }

  if (validHunks.length > 0) {
    out.push(`--- ${isNew ? "/dev/null" : quoteGitPath(`a/${resolvedOld}`, false)}`);
    out.push(`+++ ${isDeleted ? "/dev/null" : quoteGitPath(`b/${resolvedNew}`, false)}`);
    for (const h of validHunks) {
      const oldStart = h.oldCount === 0 ? h.oldStart : Math.max(1, h.oldStart);
      const newStart = h.newCount === 0 ? h.newStart : Math.max(1, h.newStart);
      const suffix = h.header ? ` ${h.header}` : "";
      out.push(`@@ -${oldStart},${h.oldCount} +${newStart},${h.newCount} @@${suffix}`);
      for (const line of h.body) out.push(line);
    }
  }

  return out.join("\n");
}

/** Converts `src/extensions/git/repository.ts`'s `PatchLine[]` into a clean, valid unified diff for `nsh/base` `DiffView`. */
export function patchLinesToUnified(
  lines: PatchLine[],
  path?: string,
  oldPath?: string,
): string {
  if (!lines || lines.length === 0) return "";

  const sections: PatchLine[][] = [];
  let current: PatchLine[] = [];

  for (const line of lines) {
    if (line.kind === "meta" && stripTrailingCR(line.text).startsWith("diff --git ")) {
      if (current.length > 0) sections.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) sections.push(current);

  const blocks: string[] = [];
  const multi = sections.length > 1;
  for (const section of sections) {
    const block = buildSectionUnified(
      section,
      multi ? undefined : path,
      multi ? undefined : oldPath,
    );
    if (block) blocks.push(block);
  }

  return blocks.length > 0 ? `${blocks.join("\n")}\n` : "";
}

// ---------------------------------------------------------------------------
// 5. Diff search & `DiffDecoration` builder
// ---------------------------------------------------------------------------

const DEFAULT_MAX_SEARCH_MATCHES = 5_000;
const PREVIEW_MAX_CHARS = 120;
const TEXT_SYNC_WINDOW = 64;

function isWordCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code >= 0x80 // non-ASCII word chars (CJK/accented)
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makePreview(line: string, startCol: number, endCol: number): string {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (clean.length <= PREVIEW_MAX_CHARS) return clean.trim();
  const radius = Math.floor(PREVIEW_MAX_CHARS / 2);
  const from = Math.max(0, startCol - radius);
  const to = Math.min(clean.length, Math.max(endCol + radius, from + PREVIEW_MAX_CHARS));
  const snippet = clean.slice(from, to).trim();
  const lead = from > 0 ? "…" : "";
  const tail = to < clean.length ? "…" : "";
  return `${lead}${snippet}${tail}`;
}

type LineMatcher = (line: string, onHit: (start: number, end: number) => boolean) => boolean;

function buildMatcher(
  query: string,
  options?: DiffSearchOptions,
): { matcher?: LineMatcher; error?: string } {
  const caseSensitive = options?.caseSensitive ?? false;
  const wholeWord = options?.wholeWord ?? false;
  const useRegex = options?.regex ?? false;

  if (useRegex) {
    let re: RegExp;
    try {
      const pattern = wholeWord ? `\\b(?:${query})\\b` : query;
      re = new RegExp(pattern, caseSensitive ? "g" : "gi");
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    return {
      matcher(line, onHit) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(line)) !== null) {
          const start = m.index;
          const len = m[0].length;
          if (len === 0) {
            re.lastIndex = start + 1;
            continue;
          }
          if (!onHit(start, start + len)) return false;
        }
        return true;
      },
    };
  }

  if (caseSensitive) {
    const queryLen = query.length;
    return {
      matcher(line, onHit) {
        let pos = 0;
        while (pos <= line.length - queryLen) {
          const found = line.indexOf(query, pos);
          if (found < 0) break;
          const end = found + queryLen;
          if (wholeWord) {
            const leftOk = found === 0 || !isWordCode(line.charCodeAt(found - 1));
            const rightOk = end >= line.length || !isWordCode(line.charCodeAt(end));
            if (!leftOk || !rightOk) {
              pos = found + 1;
              continue;
            }
          }
          if (!onHit(found, end)) return false;
          pos = end;
        }
        return true;
      },
    };
  }

  // Case-insensitive literal search via RegExp preserves exact UTF-16 indices even for Unicode folding.
  const re = new RegExp(escapeRegExp(query), "gi");
  return {
    matcher(line, onHit) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(line)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (wholeWord) {
          const leftOk = start === 0 || !isWordCode(line.charCodeAt(start - 1));
          const rightOk = end >= line.length || !isWordCode(line.charCodeAt(end));
          if (!leftOk || !rightOk) {
            re.lastIndex = start + 1;
            continue;
          }
        }
        if (!onHit(start, end)) return false;
      }
      return true;
    },
  };
}

function splitTextLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.endsWith("\r")) lines[i] = line.slice(0, -1);
  }
  return lines;
}

/** Searches across either two texts (`oldText`/`newText`) or a unified `patch`, capped at `maxMatches`. */
export function searchDiff(
  target:
    | { kind: "texts"; oldText: string; newText: string }
    | { kind: "patch"; patch: string },
  query: string,
  options?: DiffSearchOptions,
): DiffSearchResult {
  if (!query) return { matches: [], truncated: false };

  const maxMatches = Math.max(1, options?.maxMatches ?? DEFAULT_MAX_SEARCH_MATCHES);
  const compiled = buildMatcher(query, options);
  if (compiled.error || !compiled.matcher) {
    return { matches: [], truncated: false, error: compiled.error ?? "Invalid search pattern." };
  }
  const matcher = compiled.matcher;
  const matches: DiffSearchMatch[] = [];
  let truncated = false;

  const scanLine = (side: DiffSide, lineNo: number, text: string, path?: string): boolean => {
    const clean = text.endsWith("\r") ? text.slice(0, -1) : text;
    return matcher(clean, (startColumn, endColumn) => {
      if (matches.length >= maxMatches) {
        truncated = true;
        return false;
      }
      const match: DiffSearchMatch = {
        index: matches.length,
        side,
        line: lineNo,
        startColumn,
        endColumn,
        preview: makePreview(clean, startColumn, endColumn),
      };
      if (path !== undefined) match.path = path;
      matches.push(match);
      return true;
    });
  };

  if (target.kind === "patch") {
    const parsed = parsePatchInternal(target.patch);
    for (const file of parsed.files) {
      if (file.binary) continue;
      const path = fileDisplayPath(file);
      for (const hunk of file.hunks) {
        let oldLine = hunk.oldCount === 0 ? hunk.oldStart : Math.max(0, hunk.oldStart - 1);
        let newLine = hunk.newCount === 0 ? hunk.newStart : Math.max(0, hunk.newStart - 1);
        for (const row of hunk.lines) {
          if (row.kind === "no_newline") continue;
          if (row.kind === "context") {
            // In `nsh/base` DiffView unified mode, context lines render `new`-side decorations.
            if (!scanLine("new", newLine, row.text, path)) {
              return { matches, truncated };
            }
            oldLine++;
            newLine++;
          } else if (row.kind === "remove") {
            if (!scanLine("old", oldLine, row.text, path)) {
              return { matches, truncated };
            }
            oldLine++;
          } else {
            if (!scanLine("new", newLine, row.text, path)) {
              return { matches, truncated };
            }
            newLine++;
          }
        }
      }
    }
    return { matches, truncated };
  }

  // `texts` mode: sync unchanged lines in O(N) so unchanged lines emit once on `"new"`
  // (matching `DiffView` unified decorations) while deleted/modified lines search `"old"` & `"new"`.
  const oldLines = splitTextLines(target.oldText);
  const newLines = splitTextLines(target.newText);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    if (!scanLine("new", prefix, newLines[prefix]!)) {
      return { matches, truncated };
    }
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldEnd = oldLines.length - suffix;
  const newEnd = newLines.length - suffix;
  let oi = prefix;
  let ni = prefix;

  while (oi < oldEnd && ni < newEnd) {
    if (oldLines[oi] === newLines[ni]) {
      if (!scanLine("new", ni, newLines[ni]!)) return { matches, truncated };
      oi++;
      ni++;
      continue;
    }

    // Bounded lookahead resync keeps middle unchanged sections deduplicated in O(N) time.
    let bestOld = -1;
    let bestNew = -1;
    let bestCost = TEXT_SYNC_WINDOW + 1;
    const maxOldStep = Math.min(TEXT_SYNC_WINDOW, oldEnd - oi);
    const maxNewStep = Math.min(TEXT_SYNC_WINDOW, newEnd - ni);

    for (let dNew = 1; dNew < maxNewStep && dNew < bestCost; dNew++) {
      if (oldLines[oi] === newLines[ni + dNew]) {
        bestOld = 0;
        bestNew = dNew;
        bestCost = dNew;
        break;
      }
    }
    for (let dOld = 1; dOld < maxOldStep && dOld < bestCost; dOld++) {
      if (oldLines[oi + dOld] === newLines[ni]) {
        bestOld = dOld;
        bestNew = 0;
        bestCost = dOld;
        break;
      }
    }

    if (bestOld >= 0 && bestNew >= 0) {
      for (let k = 0; k < bestOld; k++) {
        if (!scanLine("old", oi + k, oldLines[oi + k]!)) return { matches, truncated };
      }
      for (let k = 0; k < bestNew; k++) {
        if (!scanLine("new", ni + k, newLines[ni + k]!)) return { matches, truncated };
      }
      oi += bestOld;
      ni += bestNew;
    } else {
      if (!scanLine("old", oi, oldLines[oi]!)) return { matches, truncated };
      if (!scanLine("new", ni, newLines[ni]!)) return { matches, truncated };
      oi++;
      ni++;
    }
  }

  while (oi < oldEnd) {
    if (!scanLine("old", oi, oldLines[oi]!)) return { matches, truncated };
    oi++;
  }
  while (ni < newEnd) {
    if (!scanLine("new", ni, newLines[ni]!)) return { matches, truncated };
    ni++;
  }

  for (let i = newEnd; i < newLines.length; i++) {
    if (!scanLine("new", i, newLines[i]!)) return { matches, truncated };
  }

  return { matches, truncated };
}

/** Converts `DiffSearchMatch[]` into `nsh/base` `DiffDecoration[]` using OMG `theme.json` find-match tokens. */
export function diffSearchDecorations(
  matches: DiffSearchMatch[],
  currentIndex: number | null,
): DiffDecoration[] {
  return matches.map((match, i) => {
    const isCurrent = currentIndex !== null && i === currentIndex;
    const decoration: DiffDecoration = {
      side: match.side,
      range: {
        start: { line: match.line, column: match.startColumn },
        end: { line: match.line, column: match.endColumn },
      },
      class: isCurrent ? "bg-find-match text-find-match-foreground" : "bg-find-match/30",
    };
    if (match.path !== undefined) {
      decoration.path = match.path;
    }
    return decoration;
  });
}
