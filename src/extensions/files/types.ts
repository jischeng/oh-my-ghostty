// Public types and host/controller contracts for OMG 1.0's standalone
// Files Inspector extension.
//
// Architectural boundaries:
// - Strictly read-only v1 (no delete, move, rename, or write operations).
// - All filesystem and Git queries run strictly through `FilesHostAdapter.runPaneCommand`
//   bound to a verified `PaneTarget` (never direct SSH, never local fallback).

import type { Accessor } from "nsh";
import type { CommandResult, PaneTarget } from "../../nex/target";
import type { ConnectionState, PaneEvent, PaneInfo, PaneLocation } from "../../nex/types";

export type { CommandResult, ConnectionState, PaneEvent, PaneInfo, PaneLocation, PaneTarget };

// ---------------------------------------------------------------------------
// Target Availability
// ---------------------------------------------------------------------------

export type TargetAvailabilityKind =
  | "ready"
  | "no-pane"
  | "connecting"
  | "reconnecting"
  | "disconnected"
  | "attention"
  | "session-gone"
  | "unmanaged-remote"
  | "server-disconnected"
  | "protocol-unsupported"
  | "unknown";

export interface TargetStatus {
  readonly kind: TargetAvailabilityKind;
  /** Non-null strictly when `kind === "ready"`. */
  readonly target: PaneTarget | null;
  /** True when the focused pane is a remote SSH target (even while disconnected/reconnecting). */
  readonly isRemote: boolean;
  /** Display label for the host (SSH host alias or "Local", or null when no pane). */
  readonly hostLabel: string | null;
  /** Human-readable explanation when target is unavailable (`null` when ready). */
  readonly message: string | null;
}

// ---------------------------------------------------------------------------
// Filesystem Entries & Directory Cache
// ---------------------------------------------------------------------------

export type FileEntryKind = "directory" | "file" | "symlink";
export type SymlinkTargetKind = "directory" | "file" | "broken";

export interface FileEntry {
  /** Verbatim entry filename (never trimmed; may contain spaces, quotes, CJK, newlines). */
  readonly name: string;
  /** Absolute normalized path on the target host. */
  readonly path: string;
  /** Entry kind: directory, file, or symlink. */
  readonly kind: FileEntryKind;
  /** Convenience flag: true when `kind === "symlink"`. */
  readonly isSymlink: boolean;
  /** For symlinks: resolved target kind (directory, file, or broken/loop). */
  readonly symlinkTargetKind: SymlinkTargetKind | null;
  /** Optional raw symlink target string (e.g. "../other"), when available. */
  readonly symlinkTarget: string | null;
  /** True when expandable as a folder (`directory` or symlink targeting a directory). */
  readonly isDirectory: boolean;
  /** True when filename starts with `.`. */
  readonly isHidden: boolean;
  /** File size in bytes when reported by target host, else null. */
  readonly size: number | null;
}

export type DirectoryErrorCode =
  | "permission-denied"
  | "not-found"
  | "not-a-directory"
  | "timeout"
  | "output-limit"
  | "transport-error"
  | "parse-error"
  | "unknown";

export interface DirectoryError {
  readonly code: DirectoryErrorCode;
  readonly message: string;
}

export interface DirectoryListingResult {
  readonly path: string;
  readonly entries: readonly FileEntry[];
  readonly totalCount: number;
  readonly truncated: boolean;
  readonly error: DirectoryError | null;
}

export interface DirectoryCacheEntry {
  readonly path: string;
  readonly status: "loading" | "loaded" | "error";
  readonly entries: readonly FileEntry[];
  readonly totalCount: number;
  readonly truncated: boolean;
  readonly error: DirectoryError | null;
  readonly loadedAt: number | null;
}

// ---------------------------------------------------------------------------
// Git Status & Directory Rollups
// ---------------------------------------------------------------------------

export type GitFileStatusKind =
  | "conflicted"
  | "deleted"
  | "modified"
  | "renamed"
  | "copied"
  | "added"
  | "untracked";

/** Short right-aligned indicator following VS Code / Zed conventions. */
export type GitStatusBadge = "M" | "A" | "D" | "U" | "R" | "C" | "!";

export interface GitFileStatus {
  /** Absolute path on the target host (aligned with logical rootPath when applicable). */
  readonly path: string;
  /** Path relative to the Git worktree root. */
  readonly repoRelativePath: string;
  readonly kind: GitFileStatusKind;
  readonly badge: GitStatusBadge;
  readonly indexStatus: string;
  readonly worktreeStatus: string;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly originalPath?: string;
  readonly isDirectory?: boolean;
}

export interface GitDirectoryRollup {
  readonly status: GitFileStatusKind;
  readonly badge: GitStatusBadge;
  readonly dirtyCount: number;
  readonly hasConflict: boolean;
  readonly hasStaged: boolean;
  readonly hasUnstaged: boolean;
  readonly hasUntracked: boolean;
}

export interface GitStatusSnapshot {
  /** Logical repo root aligned with current rootPath when symlinked. */
  readonly repoRoot: string;
  /** Canonical physical worktree root returned by `git rev-parse --show-toplevel`. */
  readonly physicalRepoRoot: string;
  /** Exact statuses keyed by absolute path. */
  readonly files: Readonly<Record<string, GitFileStatus>>;
  /** Rolled-up ancestor directory statuses keyed by absolute directory path. */
  readonly directories: Readonly<Record<string, GitDirectoryRollup>>;
  /** Collapsed untracked directory absolute paths (from `?? dir/`), so children inherit untracked status. */
  readonly untrackedDirs: readonly string[];
}

// ---------------------------------------------------------------------------
// Tree Rows, Breadcrumbs & Bounded Shallow Locate
// ---------------------------------------------------------------------------

export interface PathBreadcrumb {
  readonly name: string;
  readonly path: string;
}

export type FlattenedRowKind = "entry" | "error" | "truncated";

export interface FlattenedFileRow {
  /** Stable key suitable for virtualized lists (`entry:<path>`, `error:<dir>`, `truncated:<dir>`). */
  readonly key: string;
  readonly rowKind: FlattenedRowKind;
  /** Entry absolute path (or parent dir path for inline error/truncated rows). */
  readonly path: string;
  readonly parentPath: string;
  /** Nesting depth (0 = direct child of `rootPath`). */
  readonly depth: number;
  /** Non-null when `rowKind === "entry"`. */
  readonly entry: FileEntry | null;
  /** For directories: whether expanded (or auto-expanded by search filter). */
  readonly isExpanded: boolean;
  /** For directories: whether children are currently loading. */
  readonly isLoading: boolean;
  /** Whether this row is currently selected. */
  readonly isSelected: boolean;
  /** Exact Git status for this entry (or inherited untracked status). */
  readonly gitStatus: GitFileStatus | null;
  /** Rolled-up Git status for directories containing dirty descendants. */
  readonly gitRollup: GitDirectoryRollup | null;
  /** Inline message when `rowKind === "error" | "truncated"`. */
  readonly message: string | null;
  readonly errorCode: DirectoryErrorCode | null;
  /** True when `searchQuery` is active and this entry directly matched. */
  readonly isSearchMatch: boolean;
  /** Matched UTF-16 character indices within `entry.name` for highlight rendering. */
  readonly matchIndices: readonly number[];
}

export interface ShallowLocateMatch {
  readonly name: string;
  readonly path: string;
  readonly relativePath: string;
  readonly kind: FileEntryKind;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
  readonly symlinkTargetKind: SymlinkTargetKind | null;
  readonly depth: number;
  readonly matchIndices: readonly number[];
}

export interface ShallowLocateResult {
  readonly query: string;
  readonly matches: readonly ShallowLocateMatch[];
  readonly scannedDirs: number;
  readonly truncated: boolean;
  readonly error: string | null;
}

export interface ShallowLocateState extends ShallowLocateResult {
  readonly loading: boolean;
}

// ---------------------------------------------------------------------------
// Provider Contract
// ---------------------------------------------------------------------------

export interface ListDirectoryOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
}

export interface GitStatusOptions {
  readonly timeoutMs?: number;
}

export interface ShallowLocateOptions {
  readonly showHidden?: boolean;
  readonly maxDirs?: number;
  readonly maxResults?: number;
  readonly timeoutMs?: number;
}

export interface FilesProvider {
  listDirectory(
    target: PaneTarget,
    dirPath: string,
    options?: ListDirectoryOptions,
  ): Promise<DirectoryListingResult | null>;
  getGitStatus(
    target: PaneTarget,
    rootPath: string,
    options?: GitStatusOptions,
  ): Promise<GitStatusSnapshot | null>;
  shallowLocate(
    target: PaneTarget,
    rootPath: string,
    query: string,
    options?: ShallowLocateOptions,
  ): Promise<ShallowLocateResult | null>;
}

// ---------------------------------------------------------------------------
// Host Adapter & Controller Contracts
// ---------------------------------------------------------------------------

export interface FilesHostAdapter {
  /** Current trusted PaneTarget (null when unavailable/disconnected/unready). */
  getTarget(): PaneTarget | null;

  /** Optional richer target status (distinguishes connecting/reconnecting/disconnected/attention/unmanaged-remote). */
  getTargetStatus?(): TargetStatus;

  /** Subscribe to focused pane / target / connection status changes. */
  onTargetChange?(listener: () => void): () => void;

  /** Execute a read-only command bound to a captured `PaneTarget`.
   *  Returns `null` if the target changed/became stale. Throws on active-target transport error.
   *  NEVER falls back to local execution when remote fails. */
  runPaneCommand(
    target: PaneTarget,
    argv: string[],
    timeoutMs?: number,
  ): Promise<CommandResult | null>;

  /** Write text to the system clipboard. */
  writeClipboard(text: string): Promise<void> | void;

  /** Open a file in the host viewer/editor. `path` is the absolute path on `target`'s host. */
  onOpenFile?(target: PaneTarget, path: string): void | Promise<void>;

  /** Insert a path into the focused terminal. `path` is the absolute path on `target`'s host;
   *  the default Nex adapter safely shell-quotes it before pasting without Enter. */
  onInsertPath?(target: PaneTarget, path: string): void | Promise<void>;

  /** Optional panel close callback. */
  onClose?(): void;

  /** Optional terminal pane event subscription (used for debounced refresh on commandFinished). */
  onPaneEvent?(listener: (event: PaneEvent) => void): () => void;

  /** Optional window focus query (avoids background refreshes while window is unfocused). */
  isWindowFocused?(): boolean;

  /** Optional window focus subscription. */
  onWindowFocusChange?(listener: (focused: boolean) => void): () => void;
}

export interface FilesState {
  readonly targetStatus: TargetStatus;
  readonly target: PaneTarget | null;
  readonly paneCwd: string | null;
  readonly rootPath: string | null;
  readonly rootName: string;
  readonly breadcrumbs: readonly PathBreadcrumb[];
  readonly isNavigatedAway: boolean;
  readonly canNavigateUp: boolean;
  readonly showHidden: boolean;
  readonly searchQuery: string;
  readonly searchMatchCount: number;
  readonly searchMatchPaths: readonly string[];
  readonly activeSearchMatchIndex: number;
  readonly shallowLocate: ShallowLocateState | null;
  readonly selectedPath: string | null;
  readonly expandedPaths: readonly string[];
  readonly rootLoading: boolean;
  readonly refreshing: boolean;
  readonly rootError: DirectoryError | null;
  readonly rootTotalCount: number;
  readonly rootTruncated: boolean;
  readonly rootEmpty: boolean;
  readonly rootCompletelyEmpty: boolean;
  readonly git: GitStatusSnapshot | null;
  readonly gitLoading: boolean;
  readonly actionError: string | null;
  readonly disposed: boolean;
}

export interface FilesCachedSnapshot {
  readonly targetKey: string;
  readonly rootPath: string;
  readonly showHidden: boolean;
  readonly searchQuery: string;
  readonly selectedPath: string | null;
  readonly expandedPaths: readonly string[];
  readonly dirCache: readonly (readonly [string, DirectoryCacheEntry])[];
  readonly git: GitStatusSnapshot | null;
  readonly scrollY: number;
}

export interface FilesControllerOptions {
  readonly adapter: FilesHostAdapter;
  readonly onOpenFile?: (target: PaneTarget, path: string) => void | Promise<void>;
  readonly onInsertPath?: (target: PaneTarget, path: string) => void | Promise<void>;
  readonly onClose?: () => void;
  readonly initialShowHidden?: boolean;
  readonly initialCache?: FilesCachedSnapshot | null;
  readonly maxEntriesPerDir?: number;
  readonly commandTimeoutMs?: number;
  readonly autoRefreshDebounceMs?: number;
  readonly autoRefreshOnPaneEvents?: boolean;
  readonly provider?: FilesProvider;
}

export interface ActionResult {
  readonly ok: boolean;
  readonly value?: string;
  readonly error?: string;
}

export interface FilesController {
  /** Reactive NSH accessor for `FilesState`. */
  readonly state: Accessor<FilesState>;
  /** Reactive NSH computed accessor for flattened visible tree rows. */
  readonly rows: Accessor<readonly FlattenedFileRow[]>;
  /** Imperative state listener (returns unsubscribe function). */
  subscribe(listener: (state: FilesState) => void): () => void;
  /** Manually re-read target from adapter (safe/idempotent when unchanged). */
  syncTarget(): void;
  /** Export a pure-data snapshot for zero-flash tab switching (no listeners/timers). */
  exportCache?(): FilesCachedSnapshot | null;

  // Tree & navigation
  toggleExpand(dirPath: string): Promise<void>;
  expand(dirPath: string): Promise<void>;
  collapse(dirPath: string): void;
  collapseAll(): void;
  navigateToParent(): Promise<void>;
  navigateTo(dirPath: string): Promise<void>;
  returnToPaneCwd(): Promise<void>;
  refresh(): Promise<void>;
  setShowHidden(show: boolean): void;
  toggleShowHidden(): void;

  // Selection & keyboard navigation
  select(path: string | null): void;
  selectNext(): string | null;
  selectPrev(): string | null;
  selectFirst(): string | null;
  selectLast(): string | null;
  handleRightArrow(): Promise<void>;
  handleLeftArrow(): void;
  activate(path?: string): Promise<void>;

  // Search & bounded shallow locate
  setSearchQuery(query: string): void;
  clearSearch(): void;
  nextSearchMatch(): string | null;
  prevSearchMatch(): string | null;
  locateShallow(query?: string): Promise<void>;
  clearShallowLocate(): void;
  revealPath(absPath: string): Promise<boolean>;

  // Read-only file actions
  openFile(absPath: string): Promise<ActionResult>;
  copyPath(absPath: string): Promise<ActionResult>;
  copyRelativePath(absPath: string): Promise<ActionResult>;
  copyName(absPath: string): Promise<ActionResult>;
  insertPath(absPath: string): Promise<ActionResult>;
  close(): void;

  // Inspection helpers
  getDirectoryCache(dirPath: string): DirectoryCacheEntry | null;
  getEntry(absPath: string): FileEntry | null;

  /** Cleans up all timers, listeners, and invalidates every pending async task. */
  dispose(): void;
}
