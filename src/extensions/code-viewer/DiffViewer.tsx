// Standalone native Git Diff Viewer for OMG 1.0.
// Built on `nsh/base`'s virtualized Rust `DiffView` (`imara-diff` + git patch parser +
// off-thread `syntect`), `src/ui` controls, `theme.json` semantic tokens, and
// target-bound `loadGitDiff` with zero remote->local fallback.

import { cleanup, Clipboard, computed, effect, keymap, Scroll, signal, Text, untracked, View } from "nsh";
import {
  DiffView,
  type DiffDecoration,
  type DiffFileStatus,
  type DiffLayout,
  type DiffLineRange,
  type DiffStats,
  type DiffViewRef,
} from "nsh/base";
import { Icon, IconButton, middleTruncate, Pressable, Segmented, type IconName } from "../../ui";
import {
  decideHighlight,
  detectLanguage,
  diffSearchDecorations,
  inspectPatch,
  patchLinesToUnified,
  searchDiff,
} from "./diffModel";
import { loadGitDiff, resolveViewerSource } from "./source";
import {
  DEFAULT_HIGHLIGHT_MAX_BYTES,
  DEFAULT_HIGHLIGHT_MAX_LINE_LENGTH,
  DEFAULT_SPLIT_BREAKPOINT,
  type DiffFileSummary,
  type DiffInlineMode,
  type DiffLayoutPreference,
  type DiffSearchMatch,
  type DiffSearchResult,
  type DiffViewerProps,
  type FileLoadError,
  type LoadedGitDiff,
  type PatchSummary,
  type ViewerStatusItem,
} from "./types";
import {
  displayBasename,
  formatByteSize,
  formatCount,
  sanitizeInlineText,
  ViewerBanner,
  ViewerDivider,
  ViewerFindBar,
  ViewerNotice,
  ViewerStatusBar,
  ViewerToolbarToggle,
} from "./ViewerBars";

type BadgeKind = DiffFileStatus | "binary";

interface TextMetrics {
  bytes: number;
  maxLineLength: number;
  lineCount: number;
}

const utf8Encoder = new TextEncoder();
const INLINE_MODES: readonly DiffInlineMode[] = ["wordAlt", "word", "char", "none"];

/** Single-pass O(n) text metrics without allocating split line arrays. */
function measureText(text: string): TextMetrics {
  if (!text) return { bytes: 0, maxLineLength: 0, lineCount: 0 };
  let lineCount = 1;
  let maxLineLength = 0;
  let current = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      if (current > maxLineLength) maxLineLength = current;
      current = 0;
      if (i + 1 < text.length) lineCount++;
    } else if (code !== 13) {
      current++;
    }
  }
  if (current > maxLineLength) maxLineLength = current;
  return {
    bytes: utf8Encoder.encode(text).byteLength,
    maxLineLength,
    lineCount,
  };
}

function byteLength(text: string): number {
  return text ? utf8Encoder.encode(text).byteLength : 0;
}

function diffErrorTitle(err: FileLoadError): string {
  switch (err.code) {
    case "not_found":
      return "Diff target not found";
    case "permission_denied":
      return "Permission denied";
    case "binary":
      return "Binary file";
    case "timeout":
      return "Diff command timed out";
    case "limit_exceeded":
      return "Diff exceeded 1 MiB output limit";
    case "remote_error":
      return "Remote connection unavailable";
    case "aborted":
      return "Active pane changed";
    default:
      return "Unable to load diff";
  }
}

function mapGitStatus(status?: string): DiffFileStatus | undefined {
  if (!status) return undefined;
  const code = status.trim().toUpperCase();
  if (code === "A" || code === "?") return "added";
  if (code === "D") return "deleted";
  if (code.startsWith("R")) return "renamed";
  if (code.startsWith("C")) return "copied";
  if (code === "M" || code === "U") return "modified";
  return undefined;
}

function badgeMeta(kind: BadgeKind): { label: string; short: string; box: string; text: string } {
  switch (kind) {
    case "added":
      return { label: "Added", short: "A", box: "bg-success-tint", text: "text-success" };
    case "deleted":
      return { label: "Deleted", short: "D", box: "bg-destructive-bg", text: "text-destructive" };
    case "renamed":
      return { label: "Renamed", short: "R", box: "bg-button-tinted", text: "text-link" };
    case "copied":
      return { label: "Copied", short: "C", box: "bg-button-tinted", text: "text-link" };
    case "binary":
      return { label: "Binary", short: "B", box: "bg-button", text: "text-fg-secondary" };
    default:
      return { label: "Modified", short: "M", box: "bg-button", text: "text-fg-secondary" };
  }
}

function DiffStatusBadge(props: { kind: BadgeKind; compact?: boolean; testID?: string }) {
  const meta = () => badgeMeta(props.kind);
  return (
    <View
      testID={props.testID}
      class={`${props.compact ? "h-4 px-1.5" : "h-5 px-2"} rounded-full items-center justify-center shrink-0 ${meta().box}`}
    >
      <Text class={`${props.compact ? "text-[10px]" : "text-[11px]"} font-medium ${meta().text}`}>
        {props.compact ? meta().short : meta().label}
      </Text>
    </View>
  );
}

function formatPathPair(path?: string, oldPath?: string): string {
  const next = path ? sanitizeInlineText(path) : "";
  const prev = oldPath ? sanitizeInlineText(oldPath) : "";
  if (prev && next && prev !== next) return `${prev} → ${next}`;
  return next || prev;
}

function formatBasePair(path?: string, oldPath?: string): string {
  const next = path ? sanitizeInlineText(displayBasename(path)) : "";
  const prev = oldPath ? sanitizeInlineText(displayBasename(oldPath)) : "";
  if (prev && next && prev !== next) return `${prev} → ${next}`;
  return next || prev;
}

type ResolvedDiff =
  | {
      kind: "texts";
      identity: string;
      oldText: string;
      newText: string;
      path?: string;
      oldPath?: string;
      language: string | null;
      status?: DiffFileStatus;
      host?: string;
      remote?: boolean;
      note?: string;
      truncated?: boolean;
    }
  | {
      kind: "patch";
      identity: string;
      patch: string;
      summary: PatchSummary;
      path?: string;
      oldPath?: string;
      language: string | null;
      status?: DiffFileStatus;
      binary?: boolean;
      host?: string;
      remote?: boolean;
      note?: string;
      truncated?: boolean;
      oversizedFiles?: DiffFileSummary[];
    }
  | {
      kind: "empty";
      identity: string;
      reason: "no_changes" | "binary" | "nested_repo" | "oversized";
      message: string;
      path?: string;
      oldPath?: string;
      status?: DiffFileStatus;
      host?: string;
      remote?: boolean;
      oversizedFiles?: DiffFileSummary[];
    };

export function DiffViewer(props: DiffViewerProps) {
  const rootId = () => props.testID ?? "diff-viewer";

  // Responsive layout & viewer preferences
  const containerWidth = signal(1024);
  const layoutPreference = signal<DiffLayoutPreference>(props.layout ?? "auto");
  const inlineMode = signal<DiffInlineMode>(props.inline ?? "wordAlt");
  const lastNonNoneInline = signal<DiffInlineMode>(
    props.inline && props.inline !== "none" ? props.inline : "wordAlt",
  );
  const ignoreWhitespace = signal(props.ignoreWhitespace ?? false);
  const softWrap = signal(props.softWrap ?? false);
  const expandAll = signal(props.expandAll ?? false);
  const highlightOverride = signal<boolean | null>(null);
  const bannerDismissed = signal(false);

  // Sync controlled preference props if parent changes them
  effect(() => {
    const next = props.layout;
    if (next !== undefined) untracked(() => layoutPreference.set(next));
  });
  effect(() => {
    const next = props.inline;
    if (next !== undefined) {
      untracked(() => {
        inlineMode.set(next);
        if (next !== "none") lastNonNoneInline.set(next);
      });
    }
  });
  effect(() => {
    const next = props.ignoreWhitespace;
    if (next !== undefined) untracked(() => ignoreWhitespace.set(next));
  });
  effect(() => {
    const next = props.softWrap;
    if (next !== undefined) untracked(() => softWrap.set(next));
  });
  effect(() => {
    const next = props.expandAll;
    if (next !== undefined) untracked(() => expandAll.set(next));
  });

  // Async git loading state
  const gitLoaded = signal<LoadedGitDiff | null>(null);
  const gitLoading = signal(false);
  const gitError = signal<FileLoadError | null>(null);
  const gitStale = signal<string | null>(null);
  const reloadNonce = signal(0);
  const selectedFileOverride = signal<string | undefined>(undefined);
  const cachedOversizedFiles = signal<DiffFileSummary[]>([]);

  // Active diff UI state (hunks, find, selection, file jumper, copy feedback)
  const liveStats = signal<DiffStats | null>(null);
  const currentHunkIndex = signal<number | null>(null);
  const activeFilePath = signal<string | null>(null);
  const hasLineSelection = signal(false);
  const copied = signal(false);

  const findOpen = signal(false);
  const findQuery = signal("");
  const findCase = signal(false);
  const findWord = signal(false);
  const findRegex = signal(false);
  const currentMatchIndex = signal<number | null>(null);

  let diffRef: DiffViewRef | undefined;
  let revision = 0;
  let disposed = false;
  let activeAbort: AbortController | null = null;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let lastGitBaseKey = "";
  let lastResolvedIdentity = "";

  cleanup(() => {
    disposed = true;
    ++revision;
    activeAbort?.abort();
    activeAbort = null;
    clearTimeout(copyTimer);
  });

  const gitMeta = computed(() => {
    const inp = props.input;
    if (inp.kind !== "git") return null;
    const src = resolveViewerSource(inp.target, inp.source);
    const isChange = "area" in inp.item;
    const itemKey = "area" in inp.item
      ? `change:${inp.item.id}:${inp.item.area}:${inp.item.status}:${inp.item.path}:${inp.item.from ?? ""}`
      : `commit:${inp.item.id}`;
    return {
      source: src,
      sourceId: src?.id ?? "",
      repo: inp.repo,
      item: inp.item,
      isChange,
      itemKey,
      fullContext: inp.fullContext ?? false,
      propSelectedPath: inp.selectedPath,
    };
  });

  // Live async load for `{ kind: "git" }` with monotonic revision + AbortController guard.
  effect(() => {
    const meta = gitMeta();
    const overridePath = selectedFileOverride();
    const _reload = reloadNonce();
    void _reload;

    untracked(() => {
      activeAbort?.abort();
      activeAbort = null;

      if (!meta) {
        ++revision;
        lastGitBaseKey = "";
        gitLoaded.set(null);
        gitLoading.set(false);
        gitError.set(null);
        gitStale.set(null);
        cachedOversizedFiles.set([]);
        selectedFileOverride.set(undefined);
        return;
      }

      const baseKey = `${meta.sourceId}|${meta.repo.root}|${meta.repo.oid}|${meta.itemKey}|${meta.fullContext ? "1" : "0"}|${meta.propSelectedPath ?? ""}`;
      let effectiveSelected = overridePath ?? meta.propSelectedPath;
      if (baseKey !== lastGitBaseKey) {
        lastGitBaseKey = baseKey;
        cachedOversizedFiles.set([]);
        if (overridePath !== undefined) selectedFileOverride.set(undefined);
        effectiveSelected = meta.propSelectedPath;
      }

      const id = ++revision;
      gitError.set(null);
      gitStale.set(null);

      if (!meta.source) {
        gitLoaded.set(null);
        gitLoading.set(false);
        return;
      }

      const controller = new AbortController();
      activeAbort = controller;
      gitLoaded.set(null);
      gitLoading.set(true);

      void loadGitDiff(meta.source, meta.repo, meta.item, {
        fullContext: meta.fullContext,
        selectedPath: effectiveSelected,
        signal: controller.signal,
        isStale: () => disposed || id !== revision || controller.signal.aborted,
      }).then((res) => {
        if (disposed || id !== revision || controller.signal.aborted) return;
        gitLoading.set(false);
        if (res.ok) {
          gitError.set(null);
          gitStale.set(null);
          gitLoaded.set(res.diff);
          if (res.diff.kind === "empty" && res.diff.oversizedFiles?.length) {
            cachedOversizedFiles.set(res.diff.oversizedFiles);
          } else if (res.diff.kind === "patch" && res.diff.oversizedFiles?.length) {
            cachedOversizedFiles.set(res.diff.oversizedFiles);
          }
        } else if (res.stale) {
          gitLoaded.set(null);
          gitStale.set("The active pane changed or disconnected while loading this diff.");
        } else {
          gitLoaded.set(null);
          gitError.set(res.error);
        }
      });
    });
  });

  // Normalize all 4 `DiffInput` modes into one reactive `ResolvedDiff | null`.
  const resolved = computed<ResolvedDiff | null>(() => {
    const inp = props.input;
    if (inp.kind === "texts") {
      const lang = inp.language ?? detectLanguage(inp.path ?? inp.oldPath ?? props.title);
      return {
        kind: "texts",
        identity: `texts:${inp.path ?? ""}:${inp.oldPath ?? ""}:${inp.oldText.length}:${inp.newText.length}:${inp.status ?? ""}`,
        oldText: inp.oldText,
        newText: inp.newText,
        path: inp.path,
        oldPath: inp.oldPath,
        language: lang,
        status: inp.status,
      };
    }

    if (inp.kind === "patch") {
      const summary = inspectPatch(inp.patch);
      const firstFile = summary.files[0];
      const path = inp.path ?? firstFile?.path;
      const oldPath = inp.oldPath ?? firstFile?.oldPath;
      const status = inp.status ?? (summary.fileCount === 1 ? firstFile?.status : undefined);
      const lang =
        inp.language ??
        (summary.fileCount <= 1 ? detectLanguage(path ?? oldPath ?? props.title) : null);
      return {
        kind: "patch",
        identity: `patch:${path ?? ""}:${inp.patch.length}:${summary.fileCount}:${summary.hunkCount}:${inp.binary ? "b" : "t"}`,
        patch: inp.patch,
        summary,
        path,
        oldPath,
        language: lang,
        status,
        binary: inp.binary || summary.binaryOnly,
      };
    }

    if (inp.kind === "patchLines") {
      const unified = patchLinesToUnified(inp.lines, inp.path, inp.oldPath);
      const summary = inspectPatch(unified);
      const firstFile = summary.files[0];
      const path = inp.path ?? firstFile?.path;
      const oldPath = inp.oldPath ?? firstFile?.oldPath;
      const status = inp.status ?? (summary.fileCount === 1 ? firstFile?.status : undefined);
      const lang =
        inp.language ??
        (summary.fileCount <= 1 ? detectLanguage(path ?? oldPath ?? props.title) : null);
      return {
        kind: "patch",
        identity: `patchLines:${path ?? ""}:${inp.lines.length}:${unified.length}:${status ?? ""}`,
        patch: unified,
        summary,
        path,
        oldPath,
        language: lang,
        status,
        binary: summary.binaryOnly,
      };
    }

    // `kind === "git"`
    const loaded = gitLoaded();
    if (!loaded) return null;
    const item = inp.item;
    const itemStatus = "area" in item ? mapGitStatus(item.status) : undefined;
    const itemPath = "area" in item ? item.path : undefined;
    const itemOldPath = "area" in item ? item.from : undefined;

    if (loaded.kind === "texts") {
      return {
        kind: "texts",
        identity: `git-texts:${loaded.host}:${loaded.path}:${loaded.oldText.length}:${loaded.newText.length}`,
        oldText: loaded.oldText,
        newText: loaded.newText,
        path: loaded.path,
        oldPath: loaded.oldPath ?? itemOldPath,
        language: loaded.language ?? detectLanguage(loaded.path),
        status: loaded.status ?? itemStatus,
        host: loaded.host,
        remote: loaded.remote,
        note: loaded.note,
        truncated: loaded.truncated,
      };
    }

    if (loaded.kind === "patch") {
      const summary = loaded.summary ?? inspectPatch(loaded.patch);
      const firstFile = summary.files[0];
      const path = loaded.path ?? firstFile?.path ?? itemPath;
      const oldPath = loaded.oldPath ?? firstFile?.oldPath ?? itemOldPath;
      const status =
        summary.fileCount === 1 ? (firstFile?.status ?? itemStatus) : itemStatus;
      return {
        kind: "patch",
        identity: `git-patch:${loaded.host}:${path ?? ""}:${loaded.patch.length}:${summary.fileCount}:${summary.hunkCount}`,
        patch: loaded.patch,
        summary,
        path,
        oldPath,
        language:
          loaded.language ??
          (summary.fileCount <= 1 ? detectLanguage(path ?? oldPath ?? props.title) : null),
        status,
        binary: summary.binaryOnly,
        host: loaded.host,
        remote: loaded.remote,
        note: loaded.note,
        truncated: loaded.truncated,
        oversizedFiles: loaded.oversizedFiles,
      };
    }

    return {
      kind: "empty",
      identity: `git-empty:${loaded.host}:${loaded.reason}:${loaded.path ?? ""}:${loaded.oversizedFiles?.length ?? 0}`,
      reason: loaded.reason,
      message: loaded.message,
      path: loaded.path ?? itemPath,
      oldPath: itemOldPath,
      status: itemStatus,
      host: loaded.host,
      remote: loaded.remote,
      oversizedFiles: loaded.oversizedFiles,
    };
  });

  // Reset transient per-diff state when the resolved diff changes.
  effect(() => {
    const res = resolved();
    const id = res?.identity ?? "";
    if (id !== lastResolvedIdentity) {
      lastResolvedIdentity = id;
      untracked(() => {
        liveStats.set(null);
        currentHunkIndex.set(null);
        hasLineSelection.set(false);
        highlightOverride.set(null);
        bannerDismissed.set(false);
        if (res?.kind === "patch" && res.summary.files.length > 0) {
          activeFilePath.set(res.summary.files[0]!.path);
        } else {
          activeFilePath.set(res?.path ?? null);
        }
      });
    }
  });

  // Compute text/patch metrics for large-diff highlight degradation.
  const diffMetrics = computed(() => {
    const res = resolved();
    if (!res || res.kind === "empty") return { bytes: 0, maxLineLength: 0 };
    if (res.kind === "texts") {
      const oldM = measureText(res.oldText);
      const newM = measureText(res.newText);
      return {
        bytes: oldM.bytes + newM.bytes,
        maxLineLength: Math.max(oldM.maxLineLength, newM.maxLineLength),
      };
    }
    return {
      bytes: byteLength(res.patch),
      maxLineLength: res.summary.maxLineLength,
    };
  });

  const highlightDecision = computed(() =>
    decideHighlight(diffMetrics().bytes, diffMetrics().maxLineLength, {
      maxBytes: DEFAULT_HIGHLIGHT_MAX_BYTES,
      maxLineLength: DEFAULT_HIGHLIGHT_MAX_LINE_LENGTH,
    }),
  );

  const highlightingEnabled = computed(() => highlightOverride() ?? highlightDecision().enabled);

  // Synchronous stats computed directly from texts/summary; overridden by DiffView's live onStatsChange.
  const computedStats = computed<DiffStats>(() => {
    const res = resolved();
    if (!res || res.kind === "empty") return { added: 0, deleted: 0, hunks: 0 };
    if (res.kind === "texts") {
      return DiffView.stats(res.oldText, res.newText, { ignoreWhitespace: ignoreWhitespace() });
    }
    return {
      added: res.summary.added,
      deleted: res.summary.deleted,
      hunks: res.summary.hunkCount,
    };
  });

  const effectiveStats = computed<DiffStats>(() => liveStats() ?? computedStats());
  const hunkTotal = computed(() => effectiveStats().hunks);

  // Responsive Split / Unified calculation
  const splitBreakpoint = computed(() => props.splitBreakpoint ?? DEFAULT_SPLIT_BREAKPOINT);
  const isNarrow = computed(() => containerWidth() < splitBreakpoint());
  const effectiveLayout = computed<DiffLayout>(() => {
    const pref = layoutPreference();
    if (pref === "auto") return isNarrow() ? "unified" : "split";
    return pref;
  });
  const autoCollapsedToUnified = computed(
    () => layoutPreference() === "auto" && isNarrow(),
  );
  const isCompactToolbar = computed(() => containerWidth() < 960);
  const isVeryNarrow = computed(() => containerWidth() < 640);

  // Classify non-renderable special states (never show an empty blank canvas!).
  interface SpecialNotice {
    testID: string;
    icon: IconName;
    tone: "neutral" | "warning" | "error";
    badge?: BadgeKind;
    pathLabel?: string;
    title: string;
    detail: string;
    actionLabel?: string;
    onAction?: () => void;
    oversizedFiles?: DiffFileSummary[];
  }

  const specialNotice = computed<SpecialNotice | null>(() => {
    const inp = props.input;
    const meta = gitMeta();

    if (inp.kind === "git") {
      if (!meta?.source) {
        return {
          testID: `${rootId()}-unavailable`,
          icon: "gitBranch",
          tone: "neutral",
          title: "Target unavailable",
          detail: props.unavailable ?? "Waiting for a verified host and repository target.",
        };
      }
      if (gitStale()) {
        return {
          testID: `${rootId()}-stale`,
          icon: "warning",
          tone: "warning",
          title: "Active pane changed",
          detail: gitStale()!,
          actionLabel: "Retry",
          onAction: () => reloadNonce.update((n) => n + 1),
        };
      }
      if (gitError()) {
        const err = gitError()!;
        return {
          testID: `${rootId()}-error`,
          icon: err.code === "binary" ? "file" : "errorCircle",
          tone: err.code === "binary" ? "warning" : "error",
          badge: err.code === "binary" ? "binary" : undefined,
          pathLabel: err.path ? sanitizeInlineText(err.path) : undefined,
          title: diffErrorTitle(err),
          detail:
            err.totalBytes != null
              ? `${err.message} (${formatByteSize(err.totalBytes)})`
              : err.message,
          actionLabel: err.code === "binary" ? undefined : "Retry",
          onAction: err.code === "binary" ? undefined : () => reloadNonce.update((n) => n + 1),
        };
      }
      if (gitLoading() && !gitLoaded()) {
        const loadingTarget =
          "area" in inp.item ? inp.item.path : inp.item.subject || inp.item.id.slice(0, 8);
        return {
          testID: `${rootId()}-loading`,
          icon: "spinner",
          tone: "neutral",
          title: "Loading diff…",
          detail: meta.source.remote
            ? `Fetching diff from ${meta.source.host}: ${sanitizeInlineText(loadingTarget)}`
            : sanitizeInlineText(loadingTarget),
        };
      }
    }

    const res = resolved();
    if (!res) {
      return {
        testID: `${rootId()}-empty`,
        icon: "file",
        tone: "neutral",
        title: "No diff loaded",
        detail: "Select a file or commit to inspect its changes.",
      };
    }

    if (res.kind === "empty") {
      if (res.reason === "oversized") {
        return {
          testID: `${rootId()}-oversized`,
          icon: "warning",
          tone: "warning",
          pathLabel: formatPathPair(res.path, res.oldPath) || undefined,
          title: "Diff exceeds 1 MiB output limit",
          detail:
            res.message ||
            "This commit or change is larger than the 1 MiB command limit. Choose a file below to inspect its diff.",
          oversizedFiles: res.oversizedFiles ?? cachedOversizedFiles(),
        };
      }
      if (res.reason === "binary") {
        return {
          testID: `${rootId()}-binary`,
          icon: "file",
          tone: "warning",
          badge: "binary",
          pathLabel: formatPathPair(res.path, res.oldPath) || undefined,
          title: "Binary file changed",
          detail: res.message || "Binary file contents cannot be shown as a text diff.",
        };
      }
      if (res.reason === "nested_repo") {
        return {
          testID: `${rootId()}-nested`,
          icon: "folder",
          tone: "neutral",
          pathLabel: formatPathPair(res.path, res.oldPath) || undefined,
          title: "Nested Git repository",
          detail: res.message || "Nested repository directories are not expanded as inline patches.",
        };
      }
      const isPureRename = res.status === "renamed" && res.oldPath && res.path && res.oldPath !== res.path;
      return {
        testID: isPureRename ? `${rootId()}-renamed` : `${rootId()}-empty`,
        icon: isPureRename ? "arrowRight" : "file",
        tone: "neutral",
        badge: isPureRename ? "renamed" : res.status,
        pathLabel: formatPathPair(res.path, res.oldPath) || undefined,
        title: isPureRename ? "File renamed with no content changes" : "No differences",
        detail:
          res.message ||
          (isPureRename ? "100% similarity rename (0 hunks changed)." : "No diff hunks to display."),
      };
    }

    if (res.kind === "texts") {
      const stats = computedStats();
      if (stats.hunks === 0 && stats.added === 0 && stats.deleted === 0) {
        if (res.status === "renamed" && res.oldPath && res.path && res.oldPath !== res.path) {
          return {
            testID: `${rootId()}-renamed`,
            icon: "arrowRight",
            tone: "neutral",
            badge: "renamed",
            pathLabel: formatPathPair(res.path, res.oldPath),
            title: "File renamed with no content changes",
            detail: "100% similarity rename — old and new contents are identical (0 hunks).",
          };
        }
        const hiddenByWhitespace = ignoreWhitespace() && res.oldText !== res.newText;
        return {
          testID: `${rootId()}-empty`,
          icon: "file",
          tone: "neutral",
          badge: res.status,
          pathLabel: formatPathPair(res.path, res.oldPath) || undefined,
          title: hiddenByWhitespace ? "Only whitespace differences" : "No differences",
          detail: hiddenByWhitespace
            ? "All line changes are whitespace-only and currently hidden by Ignore Whitespace."
            : res.oldText === "" && res.newText === ""
              ? "Both old and new contents are empty."
              : "Old and new contents are identical.",
          actionLabel: hiddenByWhitespace ? "Show Whitespace Changes" : undefined,
          onAction: hiddenByWhitespace ? () => ignoreWhitespace.set(false) : undefined,
        };
      }
      return null;
    }

    // `res.kind === "patch"`
    const summary = res.summary;
    const firstFile = summary.files[0];
    const pathLabel = formatPathPair(res.path ?? firstFile?.path, res.oldPath ?? firstFile?.oldPath) || undefined;

    if (res.binary || summary.binaryOnly) {
      return {
        testID: `${rootId()}-binary`,
        icon: "file",
        tone: "warning",
        badge: "binary",
        pathLabel,
        title: "Binary file changed",
        detail: summary.note ?? "Binary file contents cannot be displayed as a text diff.",
      };
    }

    if (summary.metadataOnly) {
      const fileStatus = firstFile?.status ?? res.status;
      const isRename = fileStatus === "renamed";
      const isCopy = fileStatus === "copied";
      return {
        testID: isRename ? `${rootId()}-renamed` : `${rootId()}-metadata`,
        icon: isRename || isCopy ? "arrowRight" : "info",
        tone: "neutral",
        badge: fileStatus,
        pathLabel,
        title: isRename
          ? "File renamed with no content changes"
          : isCopy
            ? "File copied with no content changes"
            : fileStatus === "added"
              ? "Empty file added"
              : fileStatus === "deleted"
                ? "Empty file deleted"
                : "Metadata-only change",
        detail:
          summary.note ??
          (isRename
            ? "100% pure rename with 0 diff hunks."
            : "File metadata or mode changed without text diff hunks."),
      };
    }

    if (summary.empty) {
      const isPureRename = res.status === "renamed" && res.oldPath && res.path && res.oldPath !== res.path;
      return {
        testID: isPureRename ? `${rootId()}-renamed` : `${rootId()}-empty`,
        icon: isPureRename ? "arrowRight" : "file",
        tone: "neutral",
        badge: res.status,
        pathLabel,
        title: isPureRename ? "File renamed with no content changes" : "No changes",
        detail:
          summary.note ??
          (isPureRename ? "100% pure rename with 0 diff hunks." : "This diff contains no hunks."),
      };
    }

    if (!summary.valid && summary.hunkCount === 0) {
      return {
        testID: `${rootId()}-invalid`,
        icon: "warning",
        tone: "warning",
        badge: res.status,
        pathLabel,
        title: "Unable to parse diff",
        detail: summary.note ?? "The patch does not contain recognizable unified diff hunks.",
      };
    }

    return null;
  });

  const canRenderDiff = computed(() => {
    const res = resolved();
    return res !== null && (res.kind === "texts" || res.kind === "patch") && specialNotice() === null;
  });

  // Multi-file jumper entries (either from multi-file patch OR from oversized `--numstat` fallback).
  const fileJumperEntries = computed<{ files: DiffFileSummary[]; mode: "scroll" | "load" }>(() => {
    const oversized = cachedOversizedFiles();
    if (props.input.kind === "git" && oversized.length > 0) {
      return { files: oversized, mode: "load" };
    }
    const res = resolved();
    if (res?.kind === "patch" && res.summary.files.length > 1) {
      return { files: res.summary.files, mode: "scroll" };
    }
    return { files: [], mode: "scroll" };
  });

  // Find-in-Diff search & decorations
  const searchResult = computed<DiffSearchResult>(() => {
    const q = findQuery();
    if (!findOpen() || !q || !canRenderDiff()) {
      return { matches: [], truncated: false };
    }
    const res = resolved();
    if (!res || res.kind === "empty") return { matches: [], truncated: false };
    const target =
      res.kind === "texts"
        ? ({ kind: "texts", oldText: res.oldText, newText: res.newText } as const)
        : ({ kind: "patch", patch: res.patch } as const);
    return searchDiff(target, q, {
      caseSensitive: findCase(),
      wholeWord: findWord(),
      regex: findRegex(),
    });
  });

  const revealMatch = (match: DiffSearchMatch) => {
    diffRef?.revealLine(match.side, match.line, {
      path: match.path ?? undefined,
      vertical: "center",
      animated: false,
    });
  };

  // Auto-select first match whenever query/options/content change.
  effect(() => {
    const res = searchResult();
    untracked(() => {
      if (!findOpen() || res.matches.length === 0) {
        currentMatchIndex.set(null);
        return;
      }
      currentMatchIndex.set(0);
      revealMatch(res.matches[0]!);
    });
  });

  const decorations = computed<DiffDecoration[]>(() => {
    if (!findOpen()) return [];
    const res = searchResult();
    if (res.matches.length === 0) return [];
    return diffSearchDecorations(res.matches, currentMatchIndex());
  });

  const openFind = () => {
    if (!canRenderDiff()) return;
    findOpen.set(true);
  };

  const closeFind = () => {
    findOpen.set(false);
    currentMatchIndex.set(null);
  };

  const nextMatch = () => {
    const matches = searchResult().matches;
    if (matches.length === 0) return;
    const prev = currentMatchIndex();
    const next = prev == null ? 0 : (prev + 1) % matches.length;
    currentMatchIndex.set(next);
    revealMatch(matches[next]!);
  };

  const prevMatch = () => {
    const matches = searchResult().matches;
    if (matches.length === 0) return;
    const prev = currentMatchIndex();
    const next = prev == null ? matches.length - 1 : (prev - 1 + matches.length) % matches.length;
    currentMatchIndex.set(next);
    revealMatch(matches[next]!);
  };

  // Hunk navigation
  const goNextHunk = async () => {
    const total = hunkTotal();
    if (!canRenderDiff() || total <= 0 || !diffRef) return;
    try {
      const idx = await diffRef.nextHunk();
      if (!disposed && idx != null) {
        currentHunkIndex.set(idx);
        return;
      }
    } catch {
      // Fallback below
    }
    if (disposed) return;
    const prev = currentHunkIndex();
    const next = prev == null ? 0 : (prev + 1) % total;
    currentHunkIndex.set(next);
    diffRef.goToHunk(next);
  };

  const goPrevHunk = async () => {
    const total = hunkTotal();
    if (!canRenderDiff() || total <= 0 || !diffRef) return;
    try {
      const idx = await diffRef.previousHunk();
      if (!disposed && idx != null) {
        currentHunkIndex.set(idx);
        return;
      }
    } catch {
      // Fallback below
    }
    if (disposed) return;
    const prev = currentHunkIndex();
    const next = prev == null ? total - 1 : (prev - 1 + total) % total;
    currentHunkIndex.set(next);
    diffRef.goToHunk(next);
  };

  const toggleExpandAll = () => {
    const next = !expandAll();
    expandAll.set(next);
    if (next) diffRef?.expandAll();
    else diffRef?.collapseAll();
  };

  const toggleInline = () => {
    const cur = inlineMode();
    if (cur === "none") {
      inlineMode.set(lastNonNoneInline());
    } else {
      lastNonNoneInline.set(cur);
      inlineMode.set("none");
    }
  };

  const cycleInlineMode = () => {
    const cur = inlineMode();
    const idx = INLINE_MODES.indexOf(cur);
    const next = INLINE_MODES[(idx + 1) % INLINE_MODES.length]!;
    inlineMode.set(next);
    if (next !== "none") lastNonNoneInline.set(next);
  };

  const handleCopy = async () => {
    const res = resolved();
    if (!res || res.kind === "empty") return;
    let payload = "";
    if (diffRef) {
      try {
        payload = await diffRef.selectedText();
      } catch {
        payload = "";
      }
    }
    if (!payload) {
      payload = res.kind === "patch" ? res.patch : res.newText || res.oldText;
    }
    if (!payload) return;
    await Clipboard.writeText(payload);
    copied.set(true);
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      if (!disposed) copied.set(false);
    }, 1500);
  };

  const selectFile = (file: DiffFileSummary) => {
    activeFilePath.set(file.path);
    if (fileJumperEntries().mode === "load") {
      selectedFileOverride.set(file.path);
    } else {
      diffRef?.scrollToFile(file.path);
    }
  };

  // Keyboard shortcuts (`overFocused: true` so they fire regardless of focus inside DiffView)
  cleanup(
    keymap.bind(
      {
        "mod+f": () => openFind(),
        "alt+z": () => softWrap.update((v) => !v),
        f7: () => void goNextHunk(),
        "shift+f7": () => void goPrevHunk(),
        "alt+down": () => void goNextHunk(),
        "alt+up": () => void goPrevHunk(),
        f3: () => {
          if (findOpen() && findQuery()) nextMatch();
        },
        "shift+f3": () => {
          if (findOpen() && findQuery()) prevMatch();
        },
      },
      { when: "always", overFocused: true },
    ),
  );

  // Header display computations
  const headerIcon = computed<IconName>(() => {
    if (props.input.kind === "git" && !("area" in props.input.item)) return "gitCommit";
    return "file";
  });

  const headerTitle = computed(() => {
    if (props.title) return sanitizeInlineText(props.title);
    const res = resolved();
    if (res) {
      if (res.kind === "patch" && res.summary.fileCount > 1) {
        if (props.input.kind === "git" && !("area" in props.input.item)) {
          return sanitizeInlineText(props.input.item.subject || props.input.item.id.slice(0, 8));
        }
        return `${res.summary.fileCount} files changed`;
      }
      const pair = formatBasePair(res.path, res.oldPath);
      if (pair) return pair;
    }
    const inp = props.input;
    if (inp.kind === "git") {
      if ("area" in inp.item) return formatBasePair(inp.item.path, inp.item.from) || "Diff Viewer";
      return sanitizeInlineText(inp.item.subject || inp.item.id.slice(0, 8));
    }
    return formatBasePair(inp.path, inp.oldPath) || "Diff Viewer";
  });

  const headerBadge = computed<BadgeKind | null>(() => {
    const res = resolved();
    if (res) {
      if (res.kind === "patch" && (res.binary || res.summary.binaryOnly)) return "binary";
      if (res.kind === "empty" && res.reason === "binary") return "binary";
      if (res.kind === "patch" && res.summary.fileCount > 1) return null;
      if (res.status) return res.status;
    }
    const inp = props.input;
    if (inp.kind === "patch" && inp.binary) return "binary";
    if (inp.kind === "git") {
      if ("area" in inp.item) return mapGitStatus(inp.item.status) ?? null;
      return null;
    }
    return inp.status ?? null;
  });

  const hunkLabel = computed(() => {
    const total = hunkTotal();
    if (total === 0) return "0 hunks";
    const idx = currentHunkIndex();
    if (idx != null) {
      const clamped = Math.max(0, Math.min(idx, total - 1)) + 1;
      return isCompactToolbar() ? `${clamped}/${total}` : `Hunk ${clamped}/${total}`;
    }
    return total === 1 ? "1 hunk" : `${formatCount(total)} hunks`;
  });

  const hostInfo = computed<{ host: string; remote: boolean } | null>(() => {
    const res = resolved();
    if (res?.host) return { host: res.host, remote: !!res.remote };
    const meta = gitMeta();
    if (meta?.source) return { host: meta.source.host, remote: meta.source.remote };
    return null;
  });

  const resolvedLanguage = computed<string | null>(() => {
    const res = resolved();
    if (!res || res.kind === "empty") return null;
    return res.language;
  });

  const resolvedOldText = computed<string | null>(() => {
    const r = resolved();
    return r?.kind === "texts" ? r.oldText : null;
  });
  const resolvedNewText = computed<string | null>(() => {
    const r = resolved();
    return r?.kind === "texts" ? r.newText : null;
  });
  const resolvedPatch = computed<string | null>(() => {
    const r = resolved();
    return r?.kind === "patch" ? r.patch : null;
  });

  const isTextsMode = computed(() => resolved()?.kind === "texts" && canRenderDiff());
  const isMultiFile = computed(() => {
    const res = resolved();
    return res?.kind === "patch" && res.summary.fileCount > 1;
  });

  const fontSize = () => props.fontSize ?? 13;
  const lineHeight = () => Math.round(fontSize() * 1.54);

  const statusLeft = computed<ViewerStatusItem[]>(() => {
    const items: ViewerStatusItem[] = [];
    const host = hostInfo();
    if (host) {
      items.push({
        id: "host",
        icon: host.remote ? "cloud" : "laptop",
        label: host.host,
        tone: host.remote ? "accent" : "muted",
        testID: `${rootId()}-status-host`,
      });
    }
    const layoutText =
      layoutPreference() === "auto"
        ? effectiveLayout() === "unified"
          ? "Unified (Auto)"
          : "Split (Auto)"
        : effectiveLayout() === "unified"
          ? "Unified"
          : "Split";
    items.push({
      id: "layout",
      label: layoutText,
      tone: autoCollapsedToUnified() ? "accent" : "muted",
      onPress: () => layoutPreference.set(effectiveLayout() === "split" ? "unified" : "split"),
      testID: `${rootId()}-status-layout`,
    });
    if (canRenderDiff()) {
      items.push({
        id: "inline",
        label: `Inline: ${inlineMode() === "none" ? "Off" : inlineMode()}`,
        tone: inlineMode() === "none" ? "muted" : "default",
        onPress: cycleInlineMode,
        testID: `${rootId()}-status-inline`,
      });
    }
    if (canRenderDiff() && highlightDecision().degraded && !highlightingEnabled()) {
      items.push({
        id: "degraded",
        icon: "warning",
        label: "Plain text (large diff)",
        tone: "warning",
        onPress: () => highlightOverride.set(true),
        testID: `${rootId()}-status-degraded`,
      });
    }
    return items;
  });

  const statusRight = computed<ViewerStatusItem[]>(() => {
    const items: ViewerStatusItem[] = [];
    const res = resolved();
    if (res?.kind === "patch" && res.summary.fileCount > 1) {
      items.push({
        id: "files",
        label: `${formatCount(res.summary.fileCount)} files`,
        tone: "muted",
        testID: `${rootId()}-status-files`,
      });
    }
    if (canRenderDiff()) {
      const stats = effectiveStats();
      items.push({
        id: "stats",
        label: `+${formatCount(stats.added)} -${formatCount(stats.deleted)}`,
        mono: true,
        tone: "default",
        testID: `${rootId()}-status-stats`,
      });
      items.push({
        id: "hunks",
        label: hunkLabel(),
        mono: true,
        tone: "muted",
        onPress: hunkTotal() > 0 ? () => void goNextHunk() : undefined,
        testID: `${rootId()}-status-hunks`,
      });
      items.push({
        id: "language",
        label: resolvedLanguage() ?? (isMultiFile() ? "Multi-file" : "Plain Text"),
        tone: "muted",
        testID: `${rootId()}-status-language`,
      });
      items.push({
        id: "size",
        label: formatByteSize(diffMetrics().bytes),
        mono: true,
        tone: "muted",
      });
    }
    return items;
  });

  const activeBannerNote = computed<string | null>(() => {
    const res = resolved();
    if (!res || res.kind === "empty") return null;
    if (res.note) return res.note;
    if (res.truncated) return "Diff output was truncated to stay within the 1 MiB command cap.";
    return null;
  });

  return (
    <View
      testID={rootId()}
      class="flex-1 min-h-0 bg-pane overflow-hidden"
      onLayout={(e) => {
        const w = e.bounds.size.width;
        if (w > 0) containerWidth.set(w);
      }}
    >
      {/* Compact DiffViewer toolbar (h-9) */}
      <View
        testID={`${rootId()}-toolbar`}
        class="h-9 px-2.5 flex-row items-center gap-1.5 bg-chrome border-b border-pane-border overflow-hidden"
      >
        <Icon name={headerIcon()} size={14} tone="fg-secondary" />
        <View class="flex-1 min-w-0 flex-row items-center gap-1.5 overflow-hidden">
          <Text
            testID={`${rootId()}-title`}
            class="text-[12px] font-medium text-foreground line-clamp-1"
            style={{ flexShrink: 1 }}
          >
            {headerTitle()}
          </Text>
          {headerBadge() ? (
            <DiffStatusBadge
              kind={headerBadge()!}
              compact={isVeryNarrow()}
              testID={`${rootId()}-status-badge`}
            />
          ) : null}
          {canRenderDiff() ? (
            <View testID={`${rootId()}-stats`} class="flex-row items-center gap-1 shrink-0">
              <Text class="font-mono text-[11px] font-medium text-success">
                {`+${formatCount(effectiveStats().added)}`}
              </Text>
              <Text class="font-mono text-[11px] font-medium text-destructive">
                {`-${formatCount(effectiveStats().deleted)}`}
              </Text>
            </View>
          ) : null}
        </View>

        <View class="flex-row items-center gap-1 shrink-0">
          {canRenderDiff() ? (
            <>
              <Segmented<DiffLayout>
                testID={`${rootId()}-layout-segmented`}
                label="Diff Layout"
                value={effectiveLayout()}
                options={[
                  { value: "split", label: "Split" },
                  { value: "unified", label: "Unified" },
                ]}
                onChange={(next) => layoutPreference.set(next)}
              />

              {autoCollapsedToUnified() && !isVeryNarrow() ? (
                <View
                  testID={`${rootId()}-narrow-badge`}
                  class="h-5 px-2 rounded-full bg-button-tinted border border-ring/30 items-center justify-center shrink-0"
                >
                  <Text class="text-[10px] font-medium text-link">Narrow → Unified</Text>
                </View>
              ) : layoutPreference() !== "auto" && !isVeryNarrow() ? (
                <Pressable
                  testID={`${rootId()}-layout-auto-btn`}
                  label="Restore Auto Layout"
                  onPress={() => layoutPreference.set("auto")}
                  class="h-5 px-1.5 rounded-full bg-button hover:bg-segment-selected items-center justify-center shrink-0"
                >
                  <Text class="text-[10px] text-fg-secondary">Auto</Text>
                </Pressable>
              ) : null}

              {!isVeryNarrow() ? (
                <>
                  <ViewerToolbarToggle
                    testID={`${rootId()}-inline-btn`}
                    icon="sparkles"
                    label={inlineMode() === "none" ? "Enable Inline Diff" : "Disable Inline Diff"}
                    active={inlineMode() !== "none"}
                    onPress={toggleInline}
                  >
                    {!isCompactToolbar() ? (
                      <Text
                        class={`text-[11px] ${
                          inlineMode() !== "none" ? "text-link font-medium" : "text-fg-secondary"
                        }`}
                      >
                        Inline
                      </Text>
                    ) : null}
                  </ViewerToolbarToggle>

                  <ViewerToolbarToggle
                    testID={`${rootId()}-whitespace-btn`}
                    icon="dots"
                    label="Ignore Whitespace"
                    active={ignoreWhitespace()}
                    onPress={() => ignoreWhitespace.update((v) => !v)}
                  />

                  <ViewerToolbarToggle
                    testID={`${rootId()}-wrap-btn`}
                    icon="returnKey"
                    label="Toggle Soft Wrap"
                    active={softWrap()}
                    onPress={() => softWrap.update((v) => !v)}
                  >
                    {!isCompactToolbar() ? (
                      <Text
                        class={`text-[11px] ${
                          softWrap() ? "text-link font-medium" : "text-fg-secondary"
                        }`}
                      >
                        Wrap
                      </Text>
                    ) : null}
                  </ViewerToolbarToggle>

                  {isTextsMode() ? (
                    <ViewerToolbarToggle
                      testID={`${rootId()}-expand-btn`}
                      icon={expandAll() ? "unzoom" : "zoom"}
                      label={expandAll() ? "Collapse Context" : "Expand Context"}
                      active={expandAll()}
                      onPress={toggleExpandAll}
                    >
                      {!isCompactToolbar() ? (
                        <Text
                          class={`text-[11px] ${
                            expandAll() ? "text-link font-medium" : "text-fg-secondary"
                          }`}
                        >
                          {expandAll() ? "Collapse" : "Expand"}
                        </Text>
                      ) : null}
                    </ViewerToolbarToggle>
                  ) : null}
                </>
              ) : null}

              <ViewerDivider />

              <IconButton
                testID={`${rootId()}-prev-hunk-btn`}
                icon="chevronUp"
                label="Previous Hunk"
                dim={hunkTotal() === 0}
                disabled={hunkTotal() === 0}
                onPress={() => void goPrevHunk()}
              />
              <Text
                testID={`${rootId()}-hunk-counter`}
                class="font-mono text-[11px] text-fg-secondary px-0.5 shrink-0"
              >
                {hunkLabel()}
              </Text>
              <IconButton
                testID={`${rootId()}-next-hunk-btn`}
                icon="chevronDown"
                label="Next Hunk"
                dim={hunkTotal() === 0}
                disabled={hunkTotal() === 0}
                onPress={() => void goNextHunk()}
              />

              <ViewerDivider />

              <ViewerToolbarToggle
                testID={`${rootId()}-find-btn`}
                icon="search"
                label="Find in Diff"
                active={findOpen()}
                onPress={() => (findOpen() ? closeFind() : openFind())}
              >
                {!isCompactToolbar() ? (
                  <Text class={`text-[11px] ${findOpen() ? "text-link font-medium" : "text-fg-secondary"}`}>
                    Find
                  </Text>
                ) : null}
              </ViewerToolbarToggle>

              <ViewerToolbarToggle
                testID={`${rootId()}-copy-btn`}
                icon={copied() ? "check" : "copy"}
                label={hasLineSelection() ? "Copy Selected Lines" : "Copy Diff"}
                active={copied()}
                onPress={() => void handleCopy()}
              >
                {!isCompactToolbar() ? (
                  <Text class={`text-[11px] ${copied() ? "text-link font-medium" : "text-fg-secondary"}`}>
                    {copied() ? "Copied" : hasLineSelection() ? "Copy Sel" : "Copy"}
                  </Text>
                ) : null}
              </ViewerToolbarToggle>
            </>
          ) : null}

          {props.input.kind === "git" && gitMeta()?.source ? (
            <IconButton
              testID={`${rootId()}-reload-btn`}
              icon="refresh"
              label="Reload Diff"
              disabled={gitLoading()}
              onPress={() => reloadNonce.update((n) => n + 1)}
            />
          ) : null}

          {props.onClose ? (
            <IconButton
              testID={`${rootId()}-close-btn`}
              icon="close"
              label="Close Diff Viewer"
              onPress={props.onClose}
            />
          ) : null}
        </View>
      </View>

      {/* Multi-file commit / oversized --numstat file jumper bar */}
      {fileJumperEntries().files.length > 0 && specialNotice()?.testID !== `${rootId()}-oversized` ? (
        <View
          testID={`${rootId()}-file-jumper`}
          class="h-8 px-2.5 flex-row items-center gap-1.5 bg-chrome border-b border-pane-border overflow-hidden"
        >
          <Text class="text-[11px] font-medium text-fg-muted shrink-0">
            {`Files (${formatCount(fileJumperEntries().files.length)})`}
          </Text>
          {fileJumperEntries().mode === "load" && selectedFileOverride() ? (
            <Pressable
              testID={`${rootId()}-files-all`}
              label="Show All Oversized Files"
              onPress={() => selectedFileOverride.set(undefined)}
              class="h-5 px-2 rounded-full bg-button hover:bg-segment-selected items-center justify-center shrink-0"
            >
              <Text class="text-[11px] text-fg-secondary">All files</Text>
            </Pressable>
          ) : null}
          <Scroll
            horizontal
            class="flex-1 min-w-0"
            contentClass="flex-row items-center gap-1 pr-2"
          >
            {fileJumperEntries().files.map((file, idx) => {
              const isSelected = () =>
                (fileJumperEntries().mode === "load"
                  ? selectedFileOverride()
                  : activeFilePath()) === file.path;
              const badgeKind: BadgeKind = file.binary ? "binary" : file.status;
              return (
                <Pressable
                  testID={`${rootId()}-file-chip-${idx}`}
                  label={file.path}
                  selected={isSelected()}
                  onPress={() => selectFile(file)}
                  class={`h-6 px-2 flex-row items-center gap-1.5 rounded-[5px] border shrink-0 ${
                    isSelected()
                      ? "bg-button-tinted border-ring/40"
                      : "bg-card border-pane-border hover:bg-tab-hover"
                  }`}
                >
                  <DiffStatusBadge kind={badgeKind} compact />
                  <Text
                    class={`font-mono text-[11px] ${
                      isSelected() ? "text-link font-medium" : "text-foreground"
                    }`}
                  >
                    {middleTruncate(formatBasePair(file.path, file.oldPath) || file.path, 28)}
                  </Text>
                  {!file.binary ? (
                    <Text class="font-mono text-[10px] text-fg-muted">
                      {`+${file.added} -${file.deleted}`}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
          </Scroll>
        </View>
      ) : null}

      {/* Docked Find-in-Diff bar */}
      {findOpen() && canRenderDiff() ? (
        <ViewerFindBar
          testID={`${rootId()}-find-bar`}
          query={findQuery()}
          onQueryChange={(q) => findQuery.set(q)}
          caseSensitive={findCase()}
          onCaseSensitiveChange={(v) => findCase.set(v)}
          wholeWord={findWord()}
          onWholeWordChange={(v) => findWord.set(v)}
          regex={findRegex()}
          onRegexChange={(v) => findRegex.set(v)}
          matchCount={searchResult().matches.length}
          currentMatch={currentMatchIndex()}
          truncated={searchResult().truncated}
          error={searchResult().error ?? null}
          onNext={nextMatch}
          onPrevious={prevMatch}
          onClose={closeFind}
          placeholder="Find in diff…"
        />
      ) : null}

      {/* Non-blocking banners: large-diff highlight degradation & diff notes */}
      {canRenderDiff() && highlightDecision().degraded && !highlightingEnabled() && !bannerDismissed() ? (
        <ViewerBanner
          testID={`${rootId()}-degraded-banner`}
          tone="info"
          text={
            highlightDecision().detail ??
            "Syntax highlighting paused for large diff performance."
          }
          actionLabel="Enable Highlighting"
          onAction={() => highlightOverride.set(true)}
          onDismiss={() => bannerDismissed.set(true)}
        />
      ) : null}

      {canRenderDiff() && activeBannerNote() ? (
        <ViewerBanner
          testID={`${rootId()}-note-banner`}
          tone="warning"
          text={activeBannerNote()!}
        />
      ) : null}

      {/* Main viewport: special notice, oversized file selector, or native DiffView */}
      {specialNotice() ? (
        specialNotice()!.oversizedFiles && specialNotice()!.oversizedFiles!.length > 0 ? (
          <View testID={specialNotice()!.testID} class="flex-1 min-h-0 bg-pane">
            <ViewerBanner
              tone="warning"
              text={`${specialNotice()!.title} — ${specialNotice()!.detail}`}
            />
            <Scroll class="flex-1 min-h-0" contentClass="p-3 gap-1.5">
              <Text class="text-[11px] font-medium text-fg-secondary px-1 pb-1">
                {`Changed files (${formatCount(specialNotice()!.oversizedFiles!.length)}) — select a file to load its diff`}
              </Text>
              {specialNotice()!.oversizedFiles!.map((file, idx) => {
                const badgeKind: BadgeKind = file.binary ? "binary" : file.status;
                return (
                  <Pressable
                    testID={`${rootId()}-oversized-file-${idx}`}
                    label={`Inspect ${file.path}`}
                    onPress={() => selectedFileOverride.set(file.path)}
                    class="min-h-8 px-2.5 py-1.5 flex-row items-center gap-2 rounded-(--radius-row) bg-card border border-pane-border hover:bg-tab-hover active:bg-toolbar-pressed"
                  >
                    <DiffStatusBadge kind={badgeKind} />
                    <Text
                      class="flex-1 font-mono text-[12px] text-foreground line-clamp-1"
                      style={{ flexShrink: 1 }}
                    >
                      {formatPathPair(file.path, file.oldPath)}
                    </Text>
                    {file.binary ? (
                      <Text class="text-[11px] text-fg-muted shrink-0">Binary</Text>
                    ) : (
                      <View class="flex-row items-center gap-1.5 shrink-0">
                        <Text class="font-mono text-[11px] text-success">{`+${formatCount(file.added)}`}</Text>
                        <Text class="font-mono text-[11px] text-destructive">{`-${formatCount(file.deleted)}`}</Text>
                      </View>
                    )}
                    <Icon name="chevronRight" size={12} tone="fg-muted" />
                  </Pressable>
                );
              })}
            </Scroll>
          </View>
        ) : (
          <View class="flex-1 min-h-0 bg-pane">
            {specialNotice()!.badge || specialNotice()!.pathLabel ? (
              <View
                testID={`${rootId()}-notice-bar`}
                class="h-8 px-3 flex-row items-center gap-2 bg-chrome/40 border-b border-separator"
              >
                {specialNotice()!.badge ? (
                  <DiffStatusBadge
                    kind={specialNotice()!.badge!}
                    testID={`${rootId()}-notice-badge`}
                  />
                ) : null}
                {specialNotice()!.pathLabel ? (
                  <Text
                    testID={`${rootId()}-notice-path`}
                    class="flex-1 min-w-0 font-mono text-[12px] text-fg-secondary line-clamp-1"
                  >
                    {middleTruncate(specialNotice()!.pathLabel!, 96)}
                  </Text>
                ) : null}
              </View>
            ) : null}
            <ViewerNotice
              testID={specialNotice()!.testID}
              icon={specialNotice()!.icon}
              tone={specialNotice()!.tone}
              title={specialNotice()!.title}
              detail={specialNotice()!.detail}
              actionLabel={specialNotice()!.actionLabel}
              onAction={specialNotice()!.onAction}
            />
          </View>
        )
      ) : (
        <DiffView
          ref={(r) => {
            diffRef = r;
          }}
          testID={`${rootId()}-diff`}
          class="flex-1 min-h-0 bg-pane"
          oldValue={resolvedOldText()}
          newValue={resolvedNewText()}
          patch={resolvedPatch()}
          language={resolvedLanguage() ?? null}
          layout={effectiveLayout()}
          inline={inlineMode()}
          indicators="bars"
          lineNumbers
          background
          ignoreWhitespace={ignoreWhitespace()}
          softWrap={softWrap()}
          expandAll={expandAll()}
          highlighting={highlightingEnabled()}
          decorations={decorations()}
          fontFamily={props.fontFamily}
          fontSize={fontSize()}
          lineHeight={lineHeight()}
          accessibilityLabel={headerTitle()}
          classes={{
            side: "bg-pane",
            gutter: "bg-pane border-r border-pane-border",
            lineNumber: "text-fg-muted",
            lineNumberAdded: "text-success",
            lineNumberDeleted: "text-destructive",
            content: "bg-pane",
            lineAdded: "bg-success/15",
            lineDeleted: "bg-destructive/15",
            filler: "bg-muted/50",
            wordAdded: "bg-success/35",
            wordDeleted: "bg-destructive/35",
            indicatorAdded: "bg-success text-success",
            indicatorDeleted: "bg-destructive text-destructive",
            separator: "bg-chrome text-fg-secondary border-y border-pane-border",
            fileHeader: "bg-chrome text-foreground border-y border-pane-border",
            lineSelected: "bg-selection-row/20",
          }}
          onStatsChange={(e) => liveStats.set(e.stats)}
          onLineSelectionChange={(e: { range: DiffLineRange | null }) =>
            hasLineSelection.set(e.range !== null)
          }
        />
      )}

      {/* Compact bottom status bar */}
      <ViewerStatusBar
        testID={`${rootId()}-status-bar`}
        left={statusLeft()}
        right={statusRight()}
      />
    </View>
  );
}
