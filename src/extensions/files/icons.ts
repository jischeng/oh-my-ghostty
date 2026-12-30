// File-type, folder, and toolbar icons for OMG 1.0's Files Inspector.
//
// Uses the same Lucide vector family (`nsh-icon` + `nsh-icon-lucide`) and
// calm monochrome semantic `theme.json` tokens as `src/ui/icon.tsx` so every
// silhouette is immediately scannable across Dark, Light, and Glass themes
// without neon rainbow noise.

import type { Tokens } from "nsh";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Award,
  BookOpen,
  Braces,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudOff,
  Code2,
  Container,
  Copy,
  CopyPlus,
  CornerDownLeft,
  Database,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FileArchive,
  FileAudio,
  FileCode2,
  FileCog,
  FileImage,
  FileJson2,
  FileLock2,
  FileSpreadsheet,
  FileSymlink,
  FileTerminal,
  FileText,
  FileVideo,
  Film,
  FlaskConical,
  Folder,
  FolderCheck,
  FolderCode,
  FolderCog,
  FolderGit2,
  FolderLock,
  FolderOpen,
  FolderSymlink,
  FolderUp,
  GitBranch,
  Image,
  Info,
  KeyRound,
  Laptop,
  Link2,
  Link2Off,
  ListCollapse,
  LoaderCircle,
  LocateFixed,
  Lock,
  Music,
  Package,
  RefreshCw,
  ScrollText,
  Search,
  SlidersHorizontal,
  Sparkles,
  SquareTerminal,
  Table,
  Terminal,
  TriangleAlert,
  Wrench,
  X,
} from "nsh-icon-lucide";
import type { IconTone } from "../../ui";
import type { FileEntry, GitFileStatusKind, SymlinkTargetKind } from "./types";

export const filesGlyphs = {
  // Folders
  folder: Folder,
  folderOpen: FolderOpen,
  folderSymlink: FolderSymlink,
  folderGit: FolderGit2,
  folderCode: FolderCode,
  folderCog: FolderCog,
  folderCheck: FolderCheck,
  folderLock: FolderLock,
  folderUp: FolderUp,

  // Clean Tern-inspired monochrome file silhouettes
  file: File,
  code: Code2,
  fileCode: FileCode2,
  testFile: FlaskConical,
  json: Braces,
  fileJson: FileJson2,
  fileText: FileText,
  scrollText: ScrollText,
  book: BookOpen,
  award: Award,
  sparkles: Sparkles,
  gitBranch: GitBranch,
  package: Package,
  container: Container,
  wrench: Wrench,
  config: SlidersHorizontal,
  fileConfig: FileCog,
  shell: SquareTerminal,
  fileTerminal: FileTerminal,
  image: Image,
  fileImage: FileImage,
  archive: Archive,
  fileArchive: FileArchive,
  fileDatabase: Database,
  key: KeyRound,
  fileLock: FileLock2,
  table: Table,
  fileSpreadsheet: FileSpreadsheet,
  video: Film,
  fileVideo: FileVideo,
  audio: Music,
  fileAudio: FileAudio,
  fileSymlink: FileSymlink,
  fileBroken: Link2Off,

  // Chrome & actions
  chevronRight: ChevronRight,
  chevronDown: ChevronDown,
  arrowUp: ArrowUp,
  arrowDown: ArrowDown,
  eye: Eye,
  eyeOff: EyeOff,
  collapseAll: ListCollapse,
  refresh: RefreshCw,
  search: Search,
  close: X,
  spinner: LoaderCircle,
  cloud: Cloud,
  cloudOff: CloudOff,
  laptop: Laptop,
  link: Link2,
  copy: Copy,
  copyPlus: CopyPlus,
  terminal: Terminal,
  externalLink: ExternalLink,
  warning: TriangleAlert,
  lock: Lock,
  info: Info,
  locate: LocateFixed,
  returnKey: CornerDownLeft,
} as const;

export type FilesGlyphName = keyof typeof filesGlyphs;

// ---------------------------------------------------------------------------
// Entry Icon Resolution (Folders & File Types)
// ---------------------------------------------------------------------------

export interface ResolvedEntryIcon {
  readonly glyph: FilesGlyphName;
  readonly tone: IconTone;
  readonly category: string;
}

const EXACT_FILE_MAP: Readonly<Record<string, ResolvedEntryIcon>> = {
  dockerfile: { glyph: "container", tone: "fg-secondary", category: "docker" },
  "docker-compose.yml": { glyph: "container", tone: "fg-secondary", category: "docker" },
  "docker-compose.yaml": { glyph: "container", tone: "fg-secondary", category: "docker" },
  makefile: { glyph: "wrench", tone: "fg-secondary", category: "build" },
  justfile: { glyph: "wrench", tone: "fg-secondary", category: "build" },
  "cmakelists.txt": { glyph: "wrench", tone: "fg-secondary", category: "build" },
  "build.rs": { glyph: "wrench", tone: "fg-secondary", category: "rust" },
  "cargo.toml": { glyph: "package", tone: "fg-secondary", category: "rust" },
  "cargo.lock": { glyph: "lock", tone: "fg-muted", category: "lock" },
  "package.json": { glyph: "json", tone: "fg-secondary", category: "json" },
  "package-lock.json": { glyph: "lock", tone: "fg-muted", category: "lock" },
  "pnpm-lock.yaml": { glyph: "lock", tone: "fg-muted", category: "lock" },
  "yarn.lock": { glyph: "lock", tone: "fg-muted", category: "lock" },
  "bun.lock": { glyph: "lock", tone: "fg-muted", category: "lock" },
  "bun.lockb": { glyph: "lock", tone: "fg-muted", category: "lock" },
  "nsh.json": { glyph: "json", tone: "fg-secondary", category: "config" },
  "nsh.lock": { glyph: "lock", tone: "fg-muted", category: "lock" },
  "tsconfig.json": { glyph: "json", tone: "fg-secondary", category: "typescript" },
  ".gitignore": { glyph: "gitBranch", tone: "fg-muted", category: "git" },
  ".gitattributes": { glyph: "gitBranch", tone: "fg-muted", category: "git" },
  ".gitmodules": { glyph: "gitBranch", tone: "fg-muted", category: "git" },
  ".editorconfig": { glyph: "config", tone: "fg-muted", category: "config" },
  ".env": { glyph: "key", tone: "fg-muted", category: "env" },
  ".env.local": { glyph: "key", tone: "fg-muted", category: "env" },
  ".env.example": { glyph: "config", tone: "fg-muted", category: "env" },
  "agents.md": { glyph: "sparkles", tone: "fg-secondary", category: "agent" },
  "claude.md": { glyph: "sparkles", tone: "fg-secondary", category: "agent" },
  "readme.md": { glyph: "info", tone: "fg-secondary", category: "docs" },
  readme: { glyph: "info", tone: "fg-secondary", category: "docs" },
  "contributing.md": { glyph: "book", tone: "fg-secondary", category: "docs" },
  "changelog.md": { glyph: "book", tone: "fg-secondary", category: "docs" },
  "third_party_notices.md": { glyph: "book", tone: "fg-secondary", category: "docs" },
  license: { glyph: "award", tone: "fg-secondary", category: "license" },
  "license.md": { glyph: "award", tone: "fg-secondary", category: "license" },
  "license.txt": { glyph: "award", tone: "fg-secondary", category: "license" },
  copying: { glyph: "award", tone: "fg-secondary", category: "license" },
};

const EXT_MAP: Readonly<Record<string, ResolvedEntryIcon>> = {
  // TypeScript & JavaScript
  ts: { glyph: "code", tone: "fg-secondary", category: "typescript" },
  tsx: { glyph: "code", tone: "fg-secondary", category: "typescript" },
  mts: { glyph: "code", tone: "fg-secondary", category: "typescript" },
  cts: { glyph: "code", tone: "fg-secondary", category: "typescript" },
  js: { glyph: "code", tone: "fg-secondary", category: "javascript" },
  jsx: { glyph: "code", tone: "fg-secondary", category: "javascript" },
  mjs: { glyph: "code", tone: "fg-secondary", category: "javascript" },
  cjs: { glyph: "code", tone: "fg-secondary", category: "javascript" },

  // Systems & compiled languages
  rs: { glyph: "fileCode", tone: "fg-secondary", category: "rust" },
  go: { glyph: "fileCode", tone: "fg-secondary", category: "go" },
  c: { glyph: "fileCode", tone: "fg-secondary", category: "c" },
  h: { glyph: "fileCode", tone: "fg-secondary", category: "c" },
  cc: { glyph: "fileCode", tone: "fg-secondary", category: "cpp" },
  cpp: { glyph: "fileCode", tone: "fg-secondary", category: "cpp" },
  cxx: { glyph: "fileCode", tone: "fg-secondary", category: "cpp" },
  hpp: { glyph: "fileCode", tone: "fg-secondary", category: "cpp" },
  zig: { glyph: "fileCode", tone: "fg-secondary", category: "zig" },
  swift: { glyph: "fileCode", tone: "fg-secondary", category: "swift" },
  java: { glyph: "fileCode", tone: "fg-secondary", category: "java" },
  kt: { glyph: "fileCode", tone: "fg-secondary", category: "kotlin" },
  cs: { glyph: "fileCode", tone: "fg-secondary", category: "csharp" },

  // Scripting & web
  py: { glyph: "fileCode", tone: "fg-secondary", category: "python" },
  rb: { glyph: "fileCode", tone: "fg-secondary", category: "ruby" },
  php: { glyph: "fileCode", tone: "fg-secondary", category: "php" },
  lua: { glyph: "fileCode", tone: "fg-secondary", category: "lua" },
  html: { glyph: "code", tone: "fg-secondary", category: "web" },
  htm: { glyph: "code", tone: "fg-secondary", category: "web" },
  css: { glyph: "code", tone: "fg-secondary", category: "style" },
  scss: { glyph: "code", tone: "fg-secondary", category: "style" },
  less: { glyph: "code", tone: "fg-secondary", category: "style" },
  vue: { glyph: "code", tone: "fg-secondary", category: "web" },
  svelte: { glyph: "code", tone: "fg-secondary", category: "web" },
  proto: { glyph: "fileCode", tone: "fg-secondary", category: "schema" },
  graphql: { glyph: "fileCode", tone: "fg-secondary", category: "schema" },
  gql: { glyph: "fileCode", tone: "fg-secondary", category: "schema" },
  nix: { glyph: "config", tone: "fg-secondary", category: "config" },

  // Shell
  sh: { glyph: "shell", tone: "fg-secondary", category: "shell" },
  bash: { glyph: "shell", tone: "fg-secondary", category: "shell" },
  zsh: { glyph: "shell", tone: "fg-secondary", category: "shell" },
  fish: { glyph: "shell", tone: "fg-secondary", category: "shell" },
  ps1: { glyph: "shell", tone: "fg-secondary", category: "shell" },
  bat: { glyph: "shell", tone: "fg-secondary", category: "shell" },
  cmd: { glyph: "shell", tone: "fg-secondary", category: "shell" },

  // Data & configuration
  json: { glyph: "json", tone: "fg-secondary", category: "json" },
  jsonc: { glyph: "json", tone: "fg-secondary", category: "json" },
  json5: { glyph: "json", tone: "fg-secondary", category: "json" },
  yaml: { glyph: "config", tone: "fg-secondary", category: "config" },
  yml: { glyph: "config", tone: "fg-secondary", category: "config" },
  toml: { glyph: "config", tone: "fg-secondary", category: "config" },
  ini: { glyph: "config", tone: "fg-secondary", category: "config" },
  cfg: { glyph: "config", tone: "fg-secondary", category: "config" },
  conf: { glyph: "config", tone: "fg-secondary", category: "config" },
  xml: { glyph: "code", tone: "fg-secondary", category: "xml" },
  env: { glyph: "key", tone: "fg-muted", category: "env" },

  // Documentation & text
  md: { glyph: "fileText", tone: "fg-secondary", category: "markdown" },
  mdx: { glyph: "fileText", tone: "fg-secondary", category: "markdown" },
  txt: { glyph: "scrollText", tone: "fg-secondary", category: "text" },
  rst: { glyph: "scrollText", tone: "fg-secondary", category: "text" },
  log: { glyph: "scrollText", tone: "fg-muted", category: "log" },

  // Databases & tables
  sql: { glyph: "fileDatabase", tone: "fg-secondary", category: "database" },
  sqlite: { glyph: "fileDatabase", tone: "fg-secondary", category: "database" },
  sqlite3: { glyph: "fileDatabase", tone: "fg-secondary", category: "database" },
  db: { glyph: "fileDatabase", tone: "fg-secondary", category: "database" },
  parquet: { glyph: "fileDatabase", tone: "fg-secondary", category: "database" },
  csv: { glyph: "table", tone: "fg-secondary", category: "table" },
  tsv: { glyph: "table", tone: "fg-secondary", category: "table" },
  xlsx: { glyph: "table", tone: "fg-secondary", category: "table" },
  xls: { glyph: "table", tone: "fg-secondary", category: "table" },

  // Media
  png: { glyph: "image", tone: "fg-secondary", category: "image" },
  jpg: { glyph: "image", tone: "fg-secondary", category: "image" },
  jpeg: { glyph: "image", tone: "fg-secondary", category: "image" },
  gif: { glyph: "image", tone: "fg-secondary", category: "image" },
  webp: { glyph: "image", tone: "fg-secondary", category: "image" },
  svg: { glyph: "image", tone: "fg-secondary", category: "image" },
  ico: { glyph: "image", tone: "fg-secondary", category: "image" },
  icns: { glyph: "image", tone: "fg-secondary", category: "image" },
  avif: { glyph: "image", tone: "fg-secondary", category: "image" },
  mp4: { glyph: "video", tone: "fg-secondary", category: "video" },
  mov: { glyph: "video", tone: "fg-secondary", category: "video" },
  webm: { glyph: "video", tone: "fg-secondary", category: "video" },
  mkv: { glyph: "video", tone: "fg-secondary", category: "video" },
  mp3: { glyph: "audio", tone: "fg-secondary", category: "audio" },
  wav: { glyph: "audio", tone: "fg-secondary", category: "audio" },
  flac: { glyph: "audio", tone: "fg-secondary", category: "audio" },
  ogg: { glyph: "audio", tone: "fg-secondary", category: "audio" },

  // Archives & security
  zip: { glyph: "archive", tone: "fg-secondary", category: "archive" },
  tar: { glyph: "archive", tone: "fg-secondary", category: "archive" },
  gz: { glyph: "archive", tone: "fg-secondary", category: "archive" },
  tgz: { glyph: "archive", tone: "fg-secondary", category: "archive" },
  bz2: { glyph: "archive", tone: "fg-secondary", category: "archive" },
  xz: { glyph: "archive", tone: "fg-secondary", category: "archive" },
  zst: { glyph: "archive", tone: "fg-secondary", category: "archive" },
  "7z": { glyph: "archive", tone: "fg-secondary", category: "archive" },
  dmg: { glyph: "archive", tone: "fg-secondary", category: "archive" },
  lock: { glyph: "lock", tone: "fg-muted", category: "lock" },
  pem: { glyph: "key", tone: "fg-muted", category: "key" },
  key: { glyph: "key", tone: "fg-muted", category: "key" },
  crt: { glyph: "key", tone: "fg-muted", category: "key" },
  pub: { glyph: "key", tone: "fg-muted", category: "key" },
};

/** Resolves a folder/file Lucide glyph and calm monochrome tone for any tree entry.
 * Saturated semantic colors are reserved strictly for Git status and broken symlinks. */
export function resolveEntryIcon(
  entry: Pick<FileEntry, "name" | "isDirectory" | "isSymlink" | "symlinkTargetKind" | "isHidden">,
  expanded = false,
): ResolvedEntryIcon {
  const lower = entry.name.toLowerCase();

  if (entry.isSymlink && entry.symlinkTargetKind === "broken") {
    return { glyph: "fileBroken", tone: "destructive", category: "broken-symlink" };
  }

  if (entry.isDirectory) {
    if (entry.isSymlink) {
      return { glyph: "folderSymlink", tone: "fg-secondary", category: "symlink-folder" };
    }
    if (lower === ".git") {
      return { glyph: "folderGit", tone: "fg-muted", category: "git-folder" };
    }
    if (lower === "src" || lower === "lib" || lower === "crates" || lower === "packages" || lower === "ext") {
      return {
        glyph: expanded ? "folderOpen" : "folderCode",
        tone: "fg-secondary",
        category: "code-folder",
      };
    }
    if (lower === "tests" || lower === "test" || lower === "__tests__") {
      return {
        glyph: expanded ? "folderOpen" : "folderCheck",
        tone: "fg-secondary",
        category: "test-folder",
      };
    }
    if (
      lower === ".github" ||
      lower === ".vscode" ||
      lower === ".cargo" ||
      lower === "config" ||
      lower === "docker" ||
      lower === "scripts"
    ) {
      return {
        glyph: expanded ? "folderOpen" : "folderCog",
        tone: entry.isHidden ? "fg-muted" : "fg-secondary",
        category: "config-folder",
      };
    }
    return {
      glyph: expanded ? "folderOpen" : "folder",
      tone: entry.isHidden ? "fg-muted" : "fg-secondary",
      category: "folder",
    };
  }

  if (entry.isSymlink) {
    return { glyph: "fileSymlink", tone: "fg-secondary", category: "symlink-file" };
  }

  const exact = EXACT_FILE_MAP[lower];
  if (exact) return exact;

  if (lower.startsWith("readme.") && lower.endsWith(".md")) {
    return { glyph: "info", tone: "fg-secondary", category: "docs" };
  }
  if (lower.startsWith(".env.")) {
    return { glyph: "key", tone: "fg-muted", category: "env" };
  }
  if (lower.startsWith("dockerfile.")) {
    return { glyph: "container", tone: "fg-secondary", category: "docker" };
  }
  if (/(?:\.test|\.spec|_test)\.[a-z0-9]+$/.test(lower)) {
    return { glyph: "testFile", tone: "fg-secondary", category: "test" };
  }

  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < lower.length - 1) {
    const ext = lower.slice(dotIdx + 1);
    const byExt = EXT_MAP[ext];
    if (byExt) {
      return entry.isHidden && byExt.tone === "fg-secondary"
        ? { ...byExt, tone: "fg-muted" }
        : byExt;
    }
  }

  return {
    glyph: "file",
    tone: entry.isHidden ? "fg-muted" : "fg-secondary",
    category: "file",
  };
}

/** Resolves a display icon for a shallow locate match. */
export function resolveShallowMatchIcon(match: {
  name: string;
  isDirectory: boolean;
  isSymlink: boolean;
  symlinkTargetKind: SymlinkTargetKind | null;
}): ResolvedEntryIcon {
  return resolveEntryIcon(
    {
      name: match.name,
      isDirectory: match.isDirectory,
      isSymlink: match.isSymlink,
      symlinkTargetKind: match.symlinkTargetKind,
      isHidden: match.name.startsWith("."),
    },
    false,
  );
}

// ---------------------------------------------------------------------------
// Semantic Git Status Styling (Theme Tokens Only)
// ---------------------------------------------------------------------------

export interface GitStatusPresentation {
  readonly badgeClass: string;
  readonly dotToken: keyof Tokens;
  readonly label: string;
}

export function gitStatusPresentation(kind: GitFileStatusKind): GitStatusPresentation {
  switch (kind) {
    case "conflicted":
      return { badgeClass: "text-destructive", dotToken: "destructive", label: "Conflicted" };
    case "deleted":
      return { badgeClass: "text-destructive", dotToken: "destructive", label: "Deleted" };
    case "modified":
      return { badgeClass: "text-status-blocked", dotToken: "status-blocked", label: "Modified" };
    case "added":
      return { badgeClass: "text-status-done", dotToken: "status-done", label: "Added" };
    case "untracked":
      return { badgeClass: "text-status-done", dotToken: "status-done", label: "Untracked" };
    case "renamed":
      return { badgeClass: "text-status-working", dotToken: "status-working", label: "Renamed" };
    case "copied":
      return { badgeClass: "text-status-working", dotToken: "status-working", label: "Copied" };
  }
}
