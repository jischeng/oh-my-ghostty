// Frozen shared contracts for OMG 1.0's standalone native Code Viewer & Git Diff Viewer.
// Keeps `source.ts`, `diffModel.ts`, `ViewerBars.tsx`, `CodeViewer.tsx`, and `DiffViewer.tsx`
// decoupled so parallel modules compile cleanly against one shared contract.

import type { JSX } from "nsh";
import type { DiffFileStatus, DiffInline, DiffLayout, DiffSide } from "nsh/base";
import type { PaneTarget } from "../../nex/target";
import type { IconName } from "../../ui";
import type { GitSource } from "../git/model";
import type { Change, Commit, PatchLine, Repository, Run } from "../git/repository";

/** Default bounded read cap per file load (8 MiB, expandable via "Load more"). */
export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

/** Default POSIX chunk size (512 KiB), safely below `ExecPane`'s 1 MiB stdout+stderr cap. */
export const DEFAULT_CHUNK_BYTES = 512 * 1024;

/** Default byte threshold above which syntax highlighting degrades to plain text (toggleable). */
export const DEFAULT_HIGHLIGHT_MAX_BYTES = 4 * 1024 * 1024;

/** Default single-line character length threshold above which syntax highlighting degrades. */
export const DEFAULT_HIGHLIGHT_MAX_LINE_LENGTH = 16_384;

/** Default container width (pt) at or above which `DiffViewer` `layout="auto"` uses split view. */
export const DEFAULT_SPLIT_BREAKPOINT = 840;

/** Default per-side byte ceiling for full-file old/new blob fetches in `DiffViewer` git mode. */
export const DEFAULT_DIFF_FULL_CONTEXT_MAX_BYTES = 2 * 1024 * 1024;

/** Target-scoped execution source compatible with `GitSource`, carrying a stable identity key. */
export interface ViewerSource extends GitSource {
  /** Stable identity encoding host, remote session, cwd, and target/server generations. */
  readonly id: string;
  /** Live pane id when created from a `PaneTarget`. */
  readonly pane?: number;
  /** Opaque pane target generation string. */
  readonly generation?: string;
  /** Monotonic server generation counter. */
  readonly serverGeneration?: number;
}

/** Accepts either a full `ViewerSource` or a `GitSource` (normalized via `normalizeViewerSource`). */
export type ViewerSourceInput = ViewerSource | GitSource;

export type FileLoadErrorCode =
  | "not_found"
  | "is_directory"
  | "not_regular"
  | "permission_denied"
  | "binary"
  | "remote_error"
  | "timeout"
  | "limit_exceeded"
  | "aborted"
  | "unknown";

export interface FileLoadError {
  code: FileLoadErrorCode;
  message: string;
  path?: string;
  /** File size in bytes when known before failure (e.g. binary or oversized files). */
  totalBytes?: number;
}

export interface LoadedFile {
  path: string;
  content: string;
  bytesLoaded: number;
  totalBytes: number;
  truncated: boolean;
  binary: boolean;
  lineCount: number;
  language: string | null;
  maxLineLength: number;
  encoding: "utf-8" | "utf-8-lossy" | "binary";
  remote: boolean;
  host: string;
}

export interface LoadFileOptions {
  maxBytes?: number;
  chunkBytes?: number;
  timeoutMs?: number;
  /** Explicit language override; inferred from `path` when omitted. */
  language?: string;
  /** Optional AbortSignal to cancel in-flight chunk reads early. */
  signal?: AbortSignal;
  /** Returns true when the caller's target/path/mount changed so in-flight work stops early. */
  isStale?: () => boolean;
  /** Emitted after each chunk arrives so the viewer paints the first screen immediately. */
  onProgress?: (partial: LoadedFile) => void;
  /** Previously loaded prefix when expanding a truncated file ("Load more"). */
  existing?: LoadedFile;
}

export type LoadFileResult =
  | { ok: true; file: LoadedFile }
  | { ok: false; stale: true }
  | { ok: false; stale?: false; error: FileLoadError };

export interface DiffFileSummary {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  added: number;
  deleted: number;
  binary: boolean;
  hunks: number;
  /** True when produced from `--numstat` fallback without full patch lines. */
  statOnly?: boolean;
}

export interface PatchSummary {
  valid: boolean;
  empty: boolean;
  binaryOnly: boolean;
  metadataOnly: boolean;
  fileCount: number;
  hunkCount: number;
  added: number;
  deleted: number;
  lineCount: number;
  maxLineLength: number;
  files: DiffFileSummary[];
  /** Human-readable explanation when empty, binary-only, metadata-only, or malformed. */
  note?: string;
}

export type LoadedGitDiff =
  | {
      kind: "texts";
      oldText: string;
      newText: string;
      path: string;
      oldPath?: string;
      language: string | null;
      status?: DiffFileStatus;
      host: string;
      remote: boolean;
      truncated?: boolean;
      note?: string;
    }
  | {
      kind: "patch";
      patch: string;
      summary: PatchSummary;
      path?: string;
      oldPath?: string;
      language: string | null;
      host: string;
      remote: boolean;
      oversizedFiles?: DiffFileSummary[];
      truncated?: boolean;
      note?: string;
    }
  | {
      kind: "empty";
      reason: "no_changes" | "binary" | "nested_repo" | "oversized";
      message: string;
      path?: string;
      host: string;
      remote: boolean;
      oversizedFiles?: DiffFileSummary[];
    };

export interface LoadGitDiffOptions {
  /** Prefer fetching full old/new file blobs for single-file changes to enable context expansion. */
  fullContext?: boolean;
  /** Restrict a multi-file commit diff to one file path. */
  selectedPath?: string;
  fullContextMaxBytes?: number;
  timeoutMs?: number;
  /** Optional AbortSignal to cancel in-flight git commands early. */
  signal?: AbortSignal;
  isStale?: () => boolean;
}

export type LoadGitDiffResult =
  | { ok: true; diff: LoadedGitDiff }
  | { ok: false; stale: true }
  | { ok: false; stale?: false; error: FileLoadError };

export interface HighlightDecision {
  enabled: boolean;
  degraded: boolean;
  reason?: "large_file" | "long_line";
  detail?: string;
}

export interface HighlightPolicyOptions {
  maxBytes?: number;
  maxLineLength?: number;
}

export interface DiffSearchOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  maxMatches?: number;
}

export interface DiffSearchMatch {
  index: number;
  side: DiffSide;
  /** 0-based line number in the file (matches `DiffView` `DiffDecoration` & `revealLine`). */
  line: number;
  /** 0-based UTF-16 start column within the line. */
  startColumn: number;
  /** 0-based UTF-16 exclusive end column within the line. */
  endColumn: number;
  /** File path within a multi-file patch (required by `DiffView` for patch decorations/reveal). */
  path?: string;
  /** Optional trimmed line preview around the match. */
  preview?: string;
}

export interface DiffSearchResult {
  matches: DiffSearchMatch[];
  truncated: boolean;
  error?: string;
}

export type DiffLayoutPreference = "auto" | DiffLayout;
export type DiffInlineMode = DiffInline;

/** Props for the standalone native read-only Code Viewer. */
export interface CodeViewerProps {
  /** Live pane target (Files Inspector contract). Takes precedence over `source` when provided. */
  target?: PaneTarget | null;
  /** Absolute or target-cwd-relative path on the target host. */
  path?: string;
  /** Custom or test command source (alternative to `target`). */
  source?: ViewerSourceInput | null;
  /** Direct inline text content (skips remote/local file I/O). */
  content?: string;
  /** Optional display title override (defaults to file basename / path). */
  title?: string;
  /** Explicit language name/extension override (auto-detected from `path` when omitted). */
  language?: string;
  /** 1-based line number to jump to once loaded. */
  initialLine?: number;
  /** Initial soft-wrap state (default `false`; ultra-long lines stay unwrapped unless toggled). */
  initialSoftWrap?: boolean;
  /** Initial whitespace mark visibility (default `false`). */
  initialShowWhitespaces?: boolean;
  /** Tab width in columns (default follows language). */
  tabSize?: number;
  /** Monospace font family override (defaults to `theme.json` `font-mono`). */
  fontFamily?: string;
  /** Font size in points (default `13`). */
  fontSize?: number;
  /** Bounded initial byte cap (default `8 MiB`, expandable via "Load more"). */
  maxBytes?: number;
  /** Chunk size per `runPaneCommand` call (default `512 KiB`, safely under `1 MiB`). */
  chunkBytes?: number;
  /** Byte ceiling for automatic syntax highlighting (default `4 MiB`). */
  highlightMaxBytes?: number;
  /** Single-line char length ceiling for automatic syntax highlighting (default `16_384`). */
  highlightMaxLineLength?: number;
  /** Fallback message shown when neither `content` nor a valid `target`/`source` is available. */
  unavailable?: string;
  /** Optional testID root (defaults to `"code-viewer"`). */
  testID?: string;
  /** Close this viewer, including when mounted in the workspace. */
  onClose?: () => void;
}

/** Input sources supported by `DiffViewer`. */
export type DiffInput =
  | {
      kind: "texts";
      oldText: string;
      newText: string;
      path?: string;
      oldPath?: string;
      language?: string;
      status?: DiffFileStatus;
    }
  | {
      kind: "patch";
      patch: string;
      path?: string;
      oldPath?: string;
      language?: string;
      status?: DiffFileStatus;
      binary?: boolean;
    }
  | {
      kind: "patchLines";
      lines: PatchLine[];
      path?: string;
      oldPath?: string;
      language?: string;
      status?: DiffFileStatus;
    }
  | {
      kind: "git";
      target?: PaneTarget | null;
      source?: ViewerSourceInput | null;
      repo: Repository;
      item: Change | Commit;
      fullContext?: boolean;
      selectedPath?: string;
    };

/** Props for the standalone native Git Diff Viewer. */
export interface DiffViewerProps {
  input: DiffInput;
  /** Optional display title override. */
  title?: string;
  /** Layout preference: `"auto"` switches split/unified at `splitBreakpoint` (default `"auto"`). */
  layout?: DiffLayoutPreference;
  /** Inline word/char highlight granularity (default `"wordAlt"`). */
  inline?: DiffInlineMode;
  /** Ignore whitespace-only line changes (default `false`). */
  ignoreWhitespace?: boolean;
  /** Soft-wrap long lines (default `false`). */
  softWrap?: boolean;
  /** Expand all unchanged context lines initially (default `false`). */
  expandAll?: boolean;
  /** Container width threshold (pt) for `"auto"` split vs unified layout (default `840`). */
  splitBreakpoint?: number;
  /** Tab width in columns (default `4`). */
  tabSize?: number;
  /** Monospace font family override (defaults to `theme.json` `font-mono`). */
  fontFamily?: string;
  /** Font size in points (default `13`). */
  fontSize?: number;
  /** Fallback message when a `"git"` input has no valid target/source. */
  unavailable?: string;
  /** Optional testID root (defaults to `"diff-viewer"`). */
  testID?: string;
  /** Optional close callback. */
  onClose?: () => void;
}

// ---------------------------------------------------------------------------
// Shared ViewerBars component contracts
// ---------------------------------------------------------------------------

export interface ViewerFindBarProps {
  query: string;
  onQueryChange: (query: string) => void;
  caseSensitive: boolean;
  onCaseSensitiveChange: (next: boolean) => void;
  wholeWord: boolean;
  onWholeWordChange: (next: boolean) => void;
  regex: boolean;
  onRegexChange: (next: boolean) => void;
  /** Total match count (0 when none). */
  matchCount: number;
  /** 0-based active match index, or `null` when none selected. */
  currentMatch: number | null;
  /** True when matches hit the search cap (e.g. 10,000+). */
  truncated?: boolean;
  /** Regex syntax error message if invalid. */
  error?: string | null;
  onNext: () => void;
  onPrevious: () => void;
  onClose: () => void;
  placeholder?: string;
  testID?: string;
}

export interface GoToLineBarProps {
  /** Total lines in the document (1-based display hint). */
  maxLine: number;
  /** Initial value (e.g. current 1-based line). */
  initialValue?: string;
  /** Invoked with 1-based line and optional 1-based column. */
  onSubmit: (line: number, column?: number) => void;
  onClose: () => void;
  testID?: string;
}

export interface ViewerStatusItem {
  id: string;
  label: string;
  mono?: boolean;
  tone?: "default" | "muted" | "accent" | "success" | "warning" | "error";
  icon?: IconName;
  onPress?: () => void;
  testID?: string;
}

export interface ViewerStatusBarProps {
  host?: { host: string; remote: boolean } | null;
  hostTestID?: string;
  left: ViewerStatusItem[];
  right: ViewerStatusItem[];
  testID?: string;
}

export interface ViewerNoticeProps {
  icon?: IconName;
  tone?: "neutral" | "warning" | "error";
  title: string;
  detail?: string;
  /** Optional 0..100 progress bar while loading chunks. */
  progress?: number;
  actionLabel?: string;
  onAction?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
  testID?: string;
}

export interface ViewerBannerProps {
  tone?: "info" | "warning" | "error";
  icon?: IconName;
  text: string;
  actionLabel?: string;
  onAction?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
  onDismiss?: () => void;
  testID?: string;
}

export interface ViewerToolbarButtonProps {
  icon: IconName;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onPress?: () => void;
  testID?: string;
  caption?: string;
  width?: number;
  children?: JSX.Element;
}

// Re-export key git/nex types for consumers importing from `code-viewer`.
export type { Change, Commit, DiffFileStatus, DiffInline, DiffLayout, DiffSide, GitSource, PaneTarget, PatchLine, Repository, Run };
