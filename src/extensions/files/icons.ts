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
  dockerfile: { glyph: "fileConfig", tone: "fg-secondary", category: "docker" },
  "docker-compose.yml": { glyph: "fileConfig", tone: "fg-secondary", category: "docker" },
  "docker-compose.yaml": { glyph: "fileConfig", tone: "fg-secondary", category: "docker" },
  makefile: { glyph: "fileTerminal", tone: "fg-secondary", category: "build" },
  "cmakelists.txt": { glyph: "fileConfig", tone: "fg-secondary", category: "build" },
  "cargo.toml": { glyph: "fileConfig", tone: "fg-secondary", category: "rust" },
  "cargo.lock": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "package.json": { glyph: "fileJson", tone: "fg-secondary", category: "json" },
  "package-lock.json": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "pnpm-lock.yaml": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "yarn.lock": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "bun.lock": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "bun.lockb": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "nsh.json": { glyph: "fileJson", tone: "fg-secondary", category: "config" },
  "nsh.lock": { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  "tsconfig.json": { glyph: "fileConfig", tone: "fg-secondary", category: "typescript" },
  ".gitignore": { glyph: "fileConfig", tone: "fg-muted", category: "git" },
  ".gitattributes": { glyph: "fileConfig", tone: "fg-muted", category: "git" },
  ".gitmodules": { glyph: "fileConfig", tone: "fg-muted", category: "git" },
  ".editorconfig": { glyph: "fileConfig", tone: "fg-muted", category: "config" },
  ".env": { glyph: "fileLock", tone: "fg-muted", category: "env" },
  ".env.local": { glyph: "fileLock", tone: "fg-muted", category: "env" },
  ".env.example": { glyph: "fileConfig", tone: "fg-muted", category: "env" },
  "readme.md": { glyph: "fileText", tone: "fg-secondary", category: "docs" },
  readme: { glyph: "fileText", tone: "fg-secondary", category: "docs" },
  license: { glyph: "fileText", tone: "fg-secondary", category: "docs" },
  "license.md": { glyph: "fileText", tone: "fg-secondary", category: "docs" },
  "license.txt": { glyph: "fileText", tone: "fg-secondary", category: "docs" },
  "changelog.md": { glyph: "fileText", tone: "fg-secondary", category: "docs" },
};

const EXT_MAP: Readonly<Record<string, ResolvedEntryIcon>> = {
  // TypeScript & JavaScript
  ts: { glyph: "fileCode", tone: "fg-secondary", category: "typescript" },
  tsx: { glyph: "fileCode", tone: "fg-secondary", category: "typescript" },
  mts: { glyph: "fileCode", tone: "fg-secondary", category: "typescript" },
  cts: { glyph: "fileCode", tone: "fg-secondary", category: "typescript" },
  js: { glyph: "fileCode", tone: "fg-secondary", category: "javascript" },
  jsx: { glyph: "fileCode", tone: "fg-secondary", category: "javascript" },
  mjs: { glyph: "fileCode", tone: "fg-secondary", category: "javascript" },
  cjs: { glyph: "fileCode", tone: "fg-secondary", category: "javascript" },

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
  html: { glyph: "fileCode", tone: "fg-secondary", category: "web" },
  htm: { glyph: "fileCode", tone: "fg-secondary", category: "web" },
  css: { glyph: "fileCode", tone: "fg-secondary", category: "style" },
  scss: { glyph: "fileCode", tone: "fg-secondary", category: "style" },
  less: { glyph: "fileCode", tone: "fg-secondary", category: "style" },
  vue: { glyph: "fileCode", tone: "fg-secondary", category: "web" },
  svelte: { glyph: "fileCode", tone: "fg-secondary", category: "web" },
  proto: { glyph: "fileCode", tone: "fg-secondary", category: "schema" },
  graphql: { glyph: "fileCode", tone: "fg-secondary", category: "schema" },
  gql: { glyph: "fileCode", tone: "fg-secondary", category: "schema" },
  nix: { glyph: "fileConfig", tone: "fg-secondary", category: "config" },

  // Shell
  sh: { glyph: "fileTerminal", tone: "fg-secondary", category: "shell" },
  bash: { glyph: "fileTerminal", tone: "fg-secondary", category: "shell" },
  zsh: { glyph: "fileTerminal", tone: "fg-secondary", category: "shell" },
  fish: { glyph: "fileTerminal", tone: "fg-secondary", category: "shell" },
  ps1: { glyph: "fileTerminal", tone: "fg-secondary", category: "shell" },
  bat: { glyph: "fileTerminal", tone: "fg-secondary", category: "shell" },
  cmd: { glyph: "fileTerminal", tone: "fg-secondary", category: "shell" },

  // Data & configuration
  json: { glyph: "fileJson", tone: "fg-secondary", category: "json" },
  jsonc: { glyph: "fileJson", tone: "fg-secondary", category: "json" },
  json5: { glyph: "fileJson", tone: "fg-secondary", category: "json" },
  yaml: { glyph: "fileConfig", tone: "fg-secondary", category: "config" },
  yml: { glyph: "fileConfig", tone: "fg-secondary", category: "config" },
  toml: { glyph: "fileConfig", tone: "fg-secondary", category: "config" },
  ini: { glyph: "fileConfig", tone: "fg-secondary", category: "config" },
  cfg: { glyph: "fileConfig", tone: "fg-secondary", category: "config" },
  conf: { glyph: "fileConfig", tone: "fg-secondary", category: "config" },
  xml: { glyph: "fileCode", tone: "fg-secondary", category: "xml" },
  env: { glyph: "fileLock", tone: "fg-muted", category: "env" },

  // Documentation & text
  md: { glyph: "fileText", tone: "fg-secondary", category: "markdown" },
  mdx: { glyph: "fileText", tone: "fg-secondary", category: "markdown" },
  txt: { glyph: "fileText", tone: "fg-secondary", category: "text" },
  rst: { glyph: "fileText", tone: "fg-secondary", category: "text" },
  log: { glyph: "fileText", tone: "fg-muted", category: "log" },

  // Databases & tables
  sql: { glyph: "fileDatabase", tone: "fg-secondary", category: "database" },
  sqlite: { glyph: "fileDatabase", tone: "fg-secondary", category: "database" },
  sqlite3: { glyph: "fileDatabase", tone: "fg-secondary", category: "database" },
  db: { glyph: "fileDatabase", tone: "fg-secondary", category: "database" },
  parquet: { glyph: "fileDatabase", tone: "fg-secondary", category: "database" },
  csv: { glyph: "fileSpreadsheet", tone: "fg-secondary", category: "table" },
  tsv: { glyph: "fileSpreadsheet", tone: "fg-secondary", category: "table" },
  xlsx: { glyph: "fileSpreadsheet", tone: "fg-secondary", category: "table" },
  xls: { glyph: "fileSpreadsheet", tone: "fg-secondary", category: "table" },

  // Media
  png: { glyph: "fileImage", tone: "fg-secondary", category: "image" },
  jpg: { glyph: "fileImage", tone: "fg-secondary", category: "image" },
  jpeg: { glyph: "fileImage", tone: "fg-secondary", category: "image" },
  gif: { glyph: "fileImage", tone: "fg-secondary", category: "image" },
  webp: { glyph: "fileImage", tone: "fg-secondary", category: "image" },
  svg: { glyph: "fileImage", tone: "fg-secondary", category: "image" },
  ico: { glyph: "fileImage", tone: "fg-secondary", category: "image" },
  icns: { glyph: "fileImage", tone: "fg-secondary", category: "image" },
  avif: { glyph: "fileImage", tone: "fg-secondary", category: "image" },
  mp4: { glyph: "fileVideo", tone: "fg-secondary", category: "video" },
  mov: { glyph: "fileVideo", tone: "fg-secondary", category: "video" },
  webm: { glyph: "fileVideo", tone: "fg-secondary", category: "video" },
  mkv: { glyph: "fileVideo", tone: "fg-secondary", category: "video" },
  mp3: { glyph: "fileAudio", tone: "fg-secondary", category: "audio" },
  wav: { glyph: "fileAudio", tone: "fg-secondary", category: "audio" },
  flac: { glyph: "fileAudio", tone: "fg-secondary", category: "audio" },
  ogg: { glyph: "fileAudio", tone: "fg-secondary", category: "audio" },

  // Archives & security
  zip: { glyph: "fileArchive", tone: "fg-secondary", category: "archive" },
  tar: { glyph: "fileArchive", tone: "fg-secondary", category: "archive" },
  gz: { glyph: "fileArchive", tone: "fg-secondary", category: "archive" },
  tgz: { glyph: "fileArchive", tone: "fg-secondary", category: "archive" },
  bz2: { glyph: "fileArchive", tone: "fg-secondary", category: "archive" },
  xz: { glyph: "fileArchive", tone: "fg-secondary", category: "archive" },
  zst: { glyph: "fileArchive", tone: "fg-secondary", category: "archive" },
  "7z": { glyph: "fileArchive", tone: "fg-secondary", category: "archive" },
  dmg: { glyph: "fileArchive", tone: "fg-secondary", category: "archive" },
  lock: { glyph: "fileLock", tone: "fg-muted", category: "lock" },
  pem: { glyph: "fileLock", tone: "fg-muted", category: "key" },
  key: { glyph: "fileLock", tone: "fg-muted", category: "key" },
  crt: { glyph: "fileLock", tone: "fg-muted", category: "key" },
  pub: { glyph: "fileLock", tone: "fg-muted", category: "key" },
};

/** Resolves a folder/file Lucide glyph and calm Rex tone for any tree entry.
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
    if (lower === "src" || lower === "lib" || lower === "crates" || lower === "packages") {
      return {
        glyph: expanded ? "folderOpen" : "folderCode",
        tone: "fg-secondary",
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
      tone: entry.isHidden ? "fg-muted" : "fg-secondary",
      category: "folder",
    };
  }

  if (entry.isSymlink) {
    return { glyph: "fileSymlink", tone: "fg-secondary", category: "symlink-file" };
  }

  const exact = EXACT_FILE_MAP[lower];
  if (exact) return exact;

  if (lower.startsWith(".env.")) {
    return { glyph: "fileLock", tone: "fg-muted", category: "env" };
  }
  if (lower.startsWith("dockerfile.")) {
    return { glyph: "fileConfig", tone: "fg-secondary", category: "docker" };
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
