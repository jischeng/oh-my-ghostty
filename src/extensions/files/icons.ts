// File-type, folder, and toolbar icons for OMG 1.0's Files Inspector.
//
// Uses the same Lucide vector family (`nsh-icon` + `nsh-icon-lucide`) and
// semantic `theme.json` tokens as `src/ui/icon.tsx` so every glyph adapts
// cleanly across Dark, Light, and Glass themes without raw hex values.

import type { Tokens } from "nsh";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudOff,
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
  Folder,
  FolderCode,
  FolderCog,
  FolderGit2,
  FolderLock,
  FolderOpen,
  FolderSymlink,
  FolderUp,
  Info,
  Laptop,
  Link2,
  Link2Off,
  ListCollapse,
  LoaderCircle,
  LocateFixed,
  Lock,
  RefreshCw,
  Search,
  Terminal,
  TriangleAlert,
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
  folderLock: FolderLock,
  folderUp: FolderUp,

  // Files
  file: File,
  fileCode: FileCode2,
  fileJson: FileJson2,
  fileText: FileText,
  fileConfig: FileCog,
  fileTerminal: FileTerminal,
  fileImage: FileImage,
  fileArchive: FileArchive,
  fileDatabase: Database,
  fileLock: FileLock2,
  fileSpreadsheet: FileSpreadsheet,
  fileVideo: FileVideo,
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
  dockerfile: { glyph: "fileConfig", tone: "status-working", category: "docker" },
  "docker-compose.yml": { glyph: "fileConfig", tone: "status-working", category: "docker" },
  "docker-compose.yaml": { glyph: "fileConfig", tone: "status-working", category: "docker" },
  makefile: { glyph: "fileTerminal", tone: "chart-4", category: "build" },
  "cmakelists.txt": { glyph: "fileConfig", tone: "chart-4", category: "build" },
  "cargo.toml": { glyph: "fileConfig", tone: "chart-4", category: "rust" },
  "cargo.lock": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "package.json": { glyph: "fileJson", tone: "status-done", category: "json" },
  "package-lock.json": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "pnpm-lock.yaml": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "yarn.lock": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "bun.lock": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "bun.lockb": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "nsh.json": { glyph: "fileJson", tone: "status-working", category: "config" },
  "nsh.lock": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "tsconfig.json": { glyph: "fileConfig", tone: "status-working", category: "typescript" },
  ".gitignore": { glyph: "fileConfig", tone: "chart-4", category: "git" },
  ".gitattributes": { glyph: "fileConfig", tone: "chart-4", category: "git" },
  ".gitmodules": { glyph: "fileConfig", tone: "chart-4", category: "git" },
  ".editorconfig": { glyph: "fileConfig", tone: "fg-secondary", category: "config" },
  ".env": { glyph: "fileLock", tone: "status-blocked", category: "env" },
  ".env.local": { glyph: "fileLock", tone: "status-blocked", category: "env" },
  ".env.example": { glyph: "fileConfig", tone: "status-blocked", category: "env" },
  "readme.md": { glyph: "fileText", tone: "status-working", category: "docs" },
  readme: { glyph: "fileText", tone: "status-working", category: "docs" },
  license: { glyph: "fileText", tone: "fg-secondary", category: "docs" },
  "license.md": { glyph: "fileText", tone: "fg-secondary", category: "docs" },
  "license.txt": { glyph: "fileText", tone: "fg-secondary", category: "docs" },
  "changelog.md": { glyph: "fileText", tone: "fg-secondary", category: "docs" },
};

const EXT_MAP: Readonly<Record<string, ResolvedEntryIcon>> = {
  // TypeScript & JavaScript
  ts: { glyph: "fileCode", tone: "status-working", category: "typescript" },
  tsx: { glyph: "fileCode", tone: "status-working", category: "typescript" },
  mts: { glyph: "fileCode", tone: "status-working", category: "typescript" },
  cts: { glyph: "fileCode", tone: "status-working", category: "typescript" },
  js: { glyph: "fileCode", tone: "status-blocked", category: "javascript" },
  jsx: { glyph: "fileCode", tone: "status-blocked", category: "javascript" },
  mjs: { glyph: "fileCode", tone: "status-blocked", category: "javascript" },
  cjs: { glyph: "fileCode", tone: "status-blocked", category: "javascript" },

  // Systems & compiled languages
  rs: { glyph: "fileCode", tone: "chart-4", category: "rust" },
  go: { glyph: "fileCode", tone: "status-working", category: "go" },
  c: { glyph: "fileCode", tone: "status-working", category: "c" },
  h: { glyph: "fileCode", tone: "chart-5", category: "c" },
  cc: { glyph: "fileCode", tone: "status-working", category: "cpp" },
  cpp: { glyph: "fileCode", tone: "status-working", category: "cpp" },
  cxx: { glyph: "fileCode", tone: "status-working", category: "cpp" },
  hpp: { glyph: "fileCode", tone: "chart-5", category: "cpp" },
  zig: { glyph: "fileCode", tone: "status-blocked", category: "zig" },
  swift: { glyph: "fileCode", tone: "chart-4", category: "swift" },
  java: { glyph: "fileCode", tone: "chart-4", category: "java" },
  kt: { glyph: "fileCode", tone: "chart-5", category: "kotlin" },
  cs: { glyph: "fileCode", tone: "status-done", category: "csharp" },

  // Scripting & web
  py: { glyph: "fileCode", tone: "status-blocked", category: "python" },
  rb: { glyph: "fileCode", tone: "chart-4", category: "ruby" },
  php: { glyph: "fileCode", tone: "chart-5", category: "php" },
  lua: { glyph: "fileCode", tone: "status-working", category: "lua" },
  html: { glyph: "fileCode", tone: "chart-4", category: "web" },
  htm: { glyph: "fileCode", tone: "chart-4", category: "web" },
  css: { glyph: "fileCode", tone: "status-working", category: "style" },
  scss: { glyph: "fileCode", tone: "chart-5", category: "style" },
  less: { glyph: "fileCode", tone: "status-working", category: "style" },
  vue: { glyph: "fileCode", tone: "status-done", category: "web" },
  svelte: { glyph: "fileCode", tone: "chart-4", category: "web" },
  proto: { glyph: "fileCode", tone: "chart-5", category: "schema" },
  graphql: { glyph: "fileCode", tone: "chart-5", category: "schema" },
  gql: { glyph: "fileCode", tone: "chart-5", category: "schema" },
  nix: { glyph: "fileConfig", tone: "status-working", category: "config" },

  // Shell
  sh: { glyph: "fileTerminal", tone: "status-done", category: "shell" },
  bash: { glyph: "fileTerminal", tone: "status-done", category: "shell" },
  zsh: { glyph: "fileTerminal", tone: "status-done", category: "shell" },
  fish: { glyph: "fileTerminal", tone: "status-done", category: "shell" },
  ps1: { glyph: "fileTerminal", tone: "status-working", category: "shell" },
  bat: { glyph: "fileTerminal", tone: "status-done", category: "shell" },
  cmd: { glyph: "fileTerminal", tone: "status-done", category: "shell" },

  // Data & configuration
  json: { glyph: "fileJson", tone: "status-blocked", category: "json" },
  jsonc: { glyph: "fileJson", tone: "status-blocked", category: "json" },
  json5: { glyph: "fileJson", tone: "status-blocked", category: "json" },
  yaml: { glyph: "fileConfig", tone: "chart-5", category: "config" },
  yml: { glyph: "fileConfig", tone: "chart-5", category: "config" },
  toml: { glyph: "fileConfig", tone: "chart-4", category: "config" },
  ini: { glyph: "fileConfig", tone: "fg-secondary", category: "config" },
  cfg: { glyph: "fileConfig", tone: "fg-secondary", category: "config" },
  conf: { glyph: "fileConfig", tone: "fg-secondary", category: "config" },
  xml: { glyph: "fileCode", tone: "chart-4", category: "xml" },
  env: { glyph: "fileLock", tone: "status-blocked", category: "env" },

  // Documentation & text
  md: { glyph: "fileText", tone: "status-working", category: "markdown" },
  mdx: { glyph: "fileText", tone: "status-working", category: "markdown" },
  txt: { glyph: "fileText", tone: "fg-secondary", category: "text" },
  rst: { glyph: "fileText", tone: "fg-secondary", category: "text" },
  log: { glyph: "fileText", tone: "fg-muted", category: "log" },

  // Databases & tables
  sql: { glyph: "fileDatabase", tone: "status-working", category: "database" },
  sqlite: { glyph: "fileDatabase", tone: "status-working", category: "database" },
  sqlite3: { glyph: "fileDatabase", tone: "status-working", category: "database" },
  db: { glyph: "fileDatabase", tone: "status-working", category: "database" },
  parquet: { glyph: "fileDatabase", tone: "chart-5", category: "database" },
  csv: { glyph: "fileSpreadsheet", tone: "status-done", category: "table" },
  tsv: { glyph: "fileSpreadsheet", tone: "status-done", category: "table" },
  xlsx: { glyph: "fileSpreadsheet", tone: "status-done", category: "table" },
  xls: { glyph: "fileSpreadsheet", tone: "status-done", category: "table" },

  // Media
  png: { glyph: "fileImage", tone: "chart-5", category: "image" },
  jpg: { glyph: "fileImage", tone: "chart-5", category: "image" },
  jpeg: { glyph: "fileImage", tone: "chart-5", category: "image" },
  gif: { glyph: "fileImage", tone: "chart-5", category: "image" },
  webp: { glyph: "fileImage", tone: "chart-5", category: "image" },
  svg: { glyph: "fileImage", tone: "status-blocked", category: "image" },
  ico: { glyph: "fileImage", tone: "chart-5", category: "image" },
  icns: { glyph: "fileImage", tone: "chart-5", category: "image" },
  avif: { glyph: "fileImage", tone: "chart-5", category: "image" },
  mp4: { glyph: "fileVideo", tone: "chart-5", category: "video" },
  mov: { glyph: "fileVideo", tone: "chart-5", category: "video" },
  webm: { glyph: "fileVideo", tone: "chart-5", category: "video" },
  mkv: { glyph: "fileVideo", tone: "chart-5", category: "video" },
  mp3: { glyph: "fileAudio", tone: "chart-5", category: "audio" },
  wav: { glyph: "fileAudio", tone: "chart-5", category: "audio" },
  flac: { glyph: "fileAudio", tone: "chart-5", category: "audio" },
  ogg: { glyph: "fileAudio", tone: "chart-5", category: "audio" },

  // Archives & security
  zip: { glyph: "fileArchive", tone: "status-blocked", category: "archive" },
  tar: { glyph: "fileArchive", tone: "status-blocked", category: "archive" },
  gz: { glyph: "fileArchive", tone: "status-blocked", category: "archive" },
  tgz: { glyph: "fileArchive", tone: "status-blocked", category: "archive" },
  bz2: { glyph: "fileArchive", tone: "status-blocked", category: "archive" },
  xz: { glyph: "fileArchive", tone: "status-blocked", category: "archive" },
  zst: { glyph: "fileArchive", tone: "status-blocked", category: "archive" },
  "7z": { glyph: "fileArchive", tone: "status-blocked", category: "archive" },
  dmg: { glyph: "fileArchive", tone: "fg-secondary", category: "archive" },
  lock: { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  pem: { glyph: "fileLock", tone: "status-blocked", category: "key" },
  key: { glyph: "fileLock", tone: "status-blocked", category: "key" },
  crt: { glyph: "fileLock", tone: "status-blocked", category: "key" },
  pub: { glyph: "fileLock", tone: "fg-secondary", category: "key" },
};

/** Resolves a folder/file Lucide glyph and semantic token for any tree entry. */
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
      return { glyph: "folderSymlink", tone: "chart-5", category: "symlink-folder" };
    }
    if (lower === ".git") {
      return { glyph: "folderGit", tone: "chart-4", category: "git-folder" };
    }
    if (lower === "src" || lower === "lib" || lower === "crates" || lower === "packages") {
      return {
        glyph: expanded ? "folderOpen" : "folderCode",
        tone: "status-working",
        category: "code-folder",
      };
    }
    if (lower === ".github" || lower === ".vscode" || lower === ".cargo" || lower === "config") {
      return {
        glyph: expanded ? "folderOpen" : "folderCog",
        tone: entry.isHidden ? "fg-muted" : "fg-secondary",
        category: "config-folder",
      };
    }
    return {
      glyph: expanded ? "folderOpen" : "folder",
      tone: entry.isHidden ? "fg-muted" : "status-working",
      category: "folder",
    };
  }

  if (entry.isSymlink) {
    return { glyph: "fileSymlink", tone: "chart-5", category: "symlink-file" };
  }

  const exact = EXACT_FILE_MAP[lower];
  if (exact) return exact;

  if (lower.startsWith(".env.")) {
    return { glyph: "fileLock", tone: "status-blocked", category: "env" };
  }
  if (lower.startsWith("dockerfile.")) {
    return { glyph: "fileConfig", tone: "status-working", category: "docker" };
  }

  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < lower.length - 1) {
    const ext = lower.slice(dotIdx + 1);
    const byExt = EXT_MAP[ext];
    if (byExt) return byExt;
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
