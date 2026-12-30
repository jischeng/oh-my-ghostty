// Reactive, UI-independent controller for OMG 1.0's Files Inspector extension.
//
// Responsibilities:
// - Auto-follows focused pane's trusted `PaneTarget` (pane, host/session, cwd, generation).
// - Manages lazy per-directory loading, caching, expand/collapse, parent navigation,
//   return to pane cwd, dotfiles toggle, refresh, and collapse all.
// - Runs single batched Git status with directory rollup badges (graceful degradation).
// - Provides synchronous loaded-tree search filtering + optional bounded shallow locate.
// - Strictly discards stale/in-flight responses on target, root, refresh, or dir epoch change.
// - Read-only v1 (open, copy full/relative/name, insert path — no delete/move/rename).
// - Full `dispose()` releasing all timers, listeners, and invalidating pending async work.

import { computed, signal, untracked } from "nsh";
import { targetStatusFromTarget } from "./host";
import {
  baseName,
  buildBreadcrumbs,
  isPathInside,
  matchFilename,
  normalizePosixPath,
  parentPosixPath,
  relativePosixPath,
  shellQuotePath,
} from "./paths";
import {
  createFilesProvider,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_MAX_ENTRIES,
  resolveDirectoryGitRollup,
  resolveEntryGitStatus,
} from "./provider";
import type {
  ActionResult,
  DirectoryCacheEntry,
  DirectoryError,
  FileEntry,
  FilesCachedSnapshot,
  FilesController,
  FilesControllerOptions,
  FilesProvider,
  FilesState,
  FlattenedFileRow,
  GitStatusSnapshot,
  PaneTarget,
  ShallowLocateState,
  TargetStatus,
} from "./types";

const MAX_CONCURRENT_DIR_LOADS = 4;
const DEFAULT_AUTO_REFRESH_DEBOUNCE_MS = 300;
const MAX_CACHED_DIRS = 64;

export function filesTargetKey(target: PaneTarget): string {
  const loc =
    target.location === "Local"
      ? "local"
      : `ssh:${target.location.Ssh.host}:${target.location.Ssh.session}`;
  return `${target.serverGeneration}:${target.pane}:${target.generation}:${loc}:${target.cwd}`;
}

function sameLocation(a: PaneTarget["location"], b: PaneTarget["location"]): boolean {
  if (a === b) return true;
  if (typeof a === "object" && typeof b === "object") {
    return a.Ssh.host === b.Ssh.host && a.Ssh.session === b.Ssh.session;
  }
  return false;
}

function sameTargetIdentity(a: PaneTarget | null, b: PaneTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.pane === b.pane &&
    a.cwd === b.cwd &&
    a.generation === b.generation &&
    a.serverGeneration === b.serverGeneration &&
    sameLocation(a.location, b.location)
  );
}

function sameTargetStatus(a: TargetStatus, b: TargetStatus): boolean {
  return (
    a.kind === b.kind &&
    a.isRemote === b.isRemote &&
    a.hostLabel === b.hostLabel &&
    a.message === b.message &&
    sameTargetIdentity(a.target, b.target)
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createFilesController(options: FilesControllerOptions): FilesController {
  const { adapter } = options;
  const provider: FilesProvider =
    options.provider ??
    createFilesProvider((target, argv, timeoutMs) =>
      adapter.runPaneCommand(target, argv, timeoutMs),
    );
  const maxEntriesPerDir = options.maxEntriesPerDir ?? DEFAULT_MAX_ENTRIES;
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const autoRefreshDebounceMs = options.autoRefreshDebounceMs ?? DEFAULT_AUTO_REFRESH_DEBOUNCE_MS;
  const autoRefreshOnPaneEvents = options.autoRefreshOnPaneEvents !== false;

  // Mutable internal state owned by this controller; every change bumps `treeVersion`
  // or publishes a new immutable `FilesState` snapshot.
  let disposed = false;
  let targetEpoch = 0;
  let rootEpoch = 0;
  let refreshEpoch = 0;
  let locateEpoch = 0;

  let activeTarget: PaneTarget | null = null;
  let activeStatus: TargetStatus = {
    kind: "no-pane",
    target: null,
    isRemote: false,
    hostLabel: null,
    message: "No active terminal target.",
  };

  let rootPath: string | null = null;
  let showHidden = options.initialShowHidden ?? false;
  let searchQuery = "";
  let activeSearchMatchIndex = -1;
  let shallowLocate: ShallowLocateState | null = null;
  let selectedPath: string | null = null;
  let rootLoading = false;
  let refreshing = false;
  let rootError: DirectoryError | null = null;
  let gitSnapshot: GitStatusSnapshot | null = null;
  let gitLoading = false;
  let actionError: string | null = null;

  const expandedSet = new Set<string>();
  const dirCache = new Map<string, DirectoryCacheEntry>();
  const dirRequestEpochs = new Map<string, number>();
  const entryIndex = new Map<string, FileEntry>();

  let autoRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let lastWindowFocused = adapter.isWindowFocused?.() ?? true;

  const listeners = new Set<(state: FilesState) => void>();
  const treeVersion = signal(0);

  // Seed synchronously from a target-bound pure-data snapshot when available
  // so switching Inspector tabs renders the exact tree on Frame 1 with zero flash.
  let hydratedFromCache = false;
  const seedStatus = adapter.getTargetStatus
    ? adapter.getTargetStatus()
    : targetStatusFromTarget(adapter.getTarget());
  const seedTarget = seedStatus.kind === "ready" ? seedStatus.target : null;
  const cache = options.initialCache;
  if (cache && seedTarget && filesTargetKey(seedTarget) === cache.targetKey) {
    activeStatus = seedStatus;
    activeTarget = seedTarget;
    rootPath = cache.rootPath;
    showHidden = cache.showHidden;
    searchQuery = cache.searchQuery;
    selectedPath = cache.selectedPath;
    gitSnapshot = cache.git;
    for (const p of cache.expandedPaths) expandedSet.add(p);
    for (const [k, entry] of cache.dirCache) {
      if (entry.status === "loaded") {
        dirCache.set(k, entry);
        for (const item of entry.entries) entryIndex.set(item.path, item);
      }
    }
    hydratedFromCache = dirCache.get(cache.rootPath)?.status === "loaded";
  }

  function computeTreeProjection(): {
    rows: FlattenedFileRow[];
    searchMatchPaths: string[];
  } {
    if (!rootPath || !activeTarget) {
      return { rows: [], searchMatchPaths: [] };
    }

    const rootEntry = dirCache.get(rootPath);
    if (!rootEntry || rootEntry.status !== "loaded") {
      return { rows: [], searchMatchPaths: [] };
    }

    const query = searchQuery.trim();
    const out: FlattenedFileRow[] = [];
    const searchMatchPaths: string[] = [];

    if (!query) {
      const visited = new Set<string>();

      const walkNormal = (dirPath: string, depth: number) => {
        if (visited.has(dirPath)) return;
        visited.add(dirPath);

        const cached = dirCache.get(dirPath);
        if (!cached) return;

        if (cached.status === "error" && depth > 0) {
          out.push({
            key: `error:${dirPath}`,
            rowKind: "error",
            path: dirPath,
            parentPath: dirPath,
            depth,
            entry: null,
            isExpanded: false,
            isLoading: false,
            isSelected: false,
            gitStatus: null,
            gitRollup: null,
            message: cached.error?.message ?? "Failed to read directory.",
            errorCode: cached.error?.code ?? "unknown",
            isSearchMatch: false,
            matchIndices: [],
          });
          return;
        }

        if (cached.status !== "loaded") return;

        for (const entry of cached.entries) {
          if (!showHidden && entry.isHidden) continue;

          const isExpanded = entry.isDirectory && expandedSet.has(entry.path);
          const childCache = entry.isDirectory ? dirCache.get(entry.path) : undefined;
          const isLoading = isExpanded && childCache?.status === "loading";

          out.push({
            key: `entry:${entry.path}`,
            rowKind: "entry",
            path: entry.path,
            parentPath: dirPath,
            depth,
            entry,
            isExpanded,
            isLoading,
            isSelected: selectedPath === entry.path,
            gitStatus: resolveEntryGitStatus(gitSnapshot, entry.path),
            gitRollup: entry.isDirectory
              ? resolveDirectoryGitRollup(gitSnapshot, entry.path)
              : null,
            message: null,
            errorCode: null,
            isSearchMatch: false,
            matchIndices: [],
          });

          if (isExpanded) {
            walkNormal(entry.path, depth + 1);
          }
        }

        if (cached.truncated) {
          out.push({
            key: `truncated:${dirPath}`,
            rowKind: "truncated",
            path: dirPath,
            parentPath: dirPath,
            depth,
            entry: null,
            isExpanded: false,
            isLoading: false,
            isSelected: false,
            gitStatus: null,
            gitRollup: null,
            message: `Showing ${cached.entries.length.toLocaleString()} of ${cached.totalCount.toLocaleString()} entries`,
            errorCode: null,
            isSearchMatch: false,
            matchIndices: [],
          });
        }
      };

      walkNormal(rootPath, 0);
      return { rows: out, searchMatchPaths };
    }

    // Filtered mode: synchronously filter across all loaded directories under `rootPath`.
    const visited = new Set<string>();

    const walkFiltered = (dirPath: string, depth: number): FlattenedFileRow[] => {
      if (visited.has(dirPath)) return [];
      visited.add(dirPath);

      const cached = dirCache.get(dirPath);
      if (!cached || cached.status !== "loaded") return [];

      const localRows: FlattenedFileRow[] = [];

      for (const entry of cached.entries) {
        if (!showHidden && entry.isHidden) continue;
        const relPath = relativePosixPath(rootPath!, entry.path);
        const match = matchFilename(query, entry.name, relPath);
        const descendantRows = entry.isDirectory ? walkFiltered(entry.path, depth + 1) : [];

        if (!match.matched && descendantRows.length === 0) continue;

        if (match.matched) {
          searchMatchPaths.push(entry.path);
        }

        localRows.push({
          key: `entry:${entry.path}`,
          rowKind: "entry",
          path: entry.path,
          parentPath: dirPath,
          depth,
          entry,
          isExpanded: entry.isDirectory && descendantRows.length > 0,
          isLoading: false,
          isSelected: selectedPath === entry.path,
          gitStatus: resolveEntryGitStatus(gitSnapshot, entry.path),
          gitRollup: entry.isDirectory
            ? resolveDirectoryGitRollup(gitSnapshot, entry.path)
            : null,
          message: null,
          errorCode: null,
          isSearchMatch: match.matched,
          matchIndices: match.indices,
        });

        for (const childRow of descendantRows) {
          localRows.push(childRow);
        }
      }

      return localRows;
    };

    const filteredRows = walkFiltered(rootPath, 0);
    return { rows: filteredRows, searchMatchPaths };
  }

  function buildStateSnapshot(searchMatchPaths: readonly string[]): FilesState {
    const rootEntry = rootPath ? dirCache.get(rootPath) : undefined;
    const loadedRootEntries = rootEntry?.status === "loaded" ? rootEntry.entries : [];
    const visibleRootCount = showHidden
      ? loadedRootEntries.length
      : loadedRootEntries.filter((e) => !e.isHidden).length;

    const normPaneCwd = activeTarget ? normalizePosixPath(activeTarget.cwd) || "/" : null;
    const isNavigatedAway = Boolean(rootPath && normPaneCwd && rootPath !== normPaneCwd);

    let clampedMatchIndex = activeSearchMatchIndex;
    if (searchMatchPaths.length === 0) {
      clampedMatchIndex = -1;
    } else if (clampedMatchIndex >= searchMatchPaths.length) {
      clampedMatchIndex = 0;
    }

    return {
      targetStatus: activeStatus,
      target: activeTarget,
      paneCwd: normPaneCwd,
      rootPath,
      rootName: rootPath ? baseName(rootPath) || "/" : "",
      breadcrumbs: rootPath ? buildBreadcrumbs(rootPath) : [],
      isNavigatedAway,
      canNavigateUp: Boolean(rootPath && parentPosixPath(rootPath) !== null),
      showHidden,
      searchQuery,
      searchMatchCount: searchMatchPaths.length,
      searchMatchPaths,
      activeSearchMatchIndex: clampedMatchIndex,
      shallowLocate,
      selectedPath,
      expandedPaths: [...expandedSet],
      rootLoading,
      refreshing,
      rootError,
      rootTotalCount: rootEntry?.status === "loaded" ? rootEntry.totalCount : 0,
      rootTruncated: rootEntry?.status === "loaded" ? rootEntry.truncated : false,
      rootEmpty: Boolean(
        rootEntry && rootEntry.status === "loaded" && !rootError && visibleRootCount === 0,
      ),
      rootCompletelyEmpty: Boolean(
        rootEntry && rootEntry.status === "loaded" && !rootError && loadedRootEntries.length === 0,
      ),
      git: gitSnapshot,
      gitLoading,
      actionError,
      disposed,
    };
  }

  const initialProjection = computeTreeProjection();
  const stateSignal = signal<FilesState>(buildStateSnapshot(initialProjection.searchMatchPaths));

  // Cached projection recalculated on every publish so `rows()` and `state()` stay in lockstep.
  let cachedRows: readonly FlattenedFileRow[] = initialProjection.rows;
  const rowsComputed = computed<readonly FlattenedFileRow[]>(() => {
    treeVersion();
    return cachedRows;
  });

  function publish() {
    const projection = computeTreeProjection();
    cachedRows = projection.rows;
    const nextState = buildStateSnapshot(projection.searchMatchPaths);
    activeSearchMatchIndex = nextState.activeSearchMatchIndex;

    stateSignal.set(nextState);
    treeVersion.set(untracked(treeVersion) + 1);

    for (const listener of [...listeners]) {
      try {
        listener(nextState);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  function clearAutoRefreshTimer() {
    if (autoRefreshTimer !== null) {
      clearTimeout(autoRefreshTimer);
      autoRefreshTimer = null;
    }
  }

  function rebuildEntryIndex() {
    entryIndex.clear();
    for (const entry of dirCache.values()) {
      if (entry.status !== "loaded") continue;
      for (const item of entry.entries) {
        entryIndex.set(item.path, item);
      }
    }
  }

  function updateEntryIndexForDir(dirPath: string, entries: readonly FileEntry[]) {
    // Remove stale entries belonging to this directory, then insert fresh ones.
    for (const [p] of entryIndex) {
      if (parentPosixPath(p) === dirPath) {
        entryIndex.delete(p);
      }
    }
    for (const item of entries) {
      entryIndex.set(item.path, item);
    }
  }

  function readAdapterTargetStatus(): TargetStatus {
    if (adapter.getTargetStatus) {
      return adapter.getTargetStatus();
    }
    return targetStatusFromTarget(adapter.getTarget());
  }

  function isSessionStale(capturedTargetEpoch: number, capturedRootEpoch: number): boolean {
    return disposed || targetEpoch !== capturedTargetEpoch || rootEpoch !== capturedRootEpoch;
  }

  function nextDirEpoch(dirPath: string): number {
    const next = (dirRequestEpochs.get(dirPath) ?? 0) + 1;
    dirRequestEpochs.set(dirPath, next);
    return next;
  }

  function clearTreeStateForTargetLoss() {
    rootPath = null;
    expandedSet.clear();
    dirCache.clear();
    dirRequestEpochs.clear();
    entryIndex.clear();
    selectedPath = null;
    rootLoading = false;
    refreshing = false;
    rootError = null;
    gitSnapshot = null;
    gitLoading = false;
    searchQuery = "";
    shallowLocate = null;
    activeSearchMatchIndex = -1;
    actionError = null;
  }

  async function loadGitStatusForRoot(
    target: PaneTarget,
    targetRoot: string,
    capturedTargetEpoch: number,
    capturedRootEpoch: number,
    capturedRefreshEpoch: number,
  ): Promise<void> {
    gitLoading = true;
    publish();

    const snapshot = await provider.getGitStatus(target, targetRoot, {
      timeoutMs: commandTimeoutMs,
    });

    if (
      isSessionStale(capturedTargetEpoch, capturedRootEpoch) ||
      refreshEpoch !== capturedRefreshEpoch
    ) {
      return;
    }

    gitSnapshot = snapshot;
    gitLoading = false;
    publish();
  }

  async function loadDirectory(
    target: PaneTarget,
    dirPath: string,
    capturedTargetEpoch: number,
    capturedRootEpoch: number,
    opts: { keepExistingOnLoad?: boolean; selectAfterLoad?: string | null } = {},
  ): Promise<DirectoryCacheEntry | null> {
    const normalized = normalizePosixPath(dirPath) || "/";
    const isRoot = normalized === rootPath;
    const reqEpoch = nextDirEpoch(normalized);
    const prevCache = dirCache.get(normalized);

    if (!opts.keepExistingOnLoad || !prevCache || prevCache.status !== "loaded") {
      dirCache.set(normalized, {
        path: normalized,
        status: "loading",
        entries: prevCache?.entries ?? [],
        totalCount: prevCache?.totalCount ?? 0,
        truncated: prevCache?.truncated ?? false,
        error: null,
        loadedAt: prevCache?.loadedAt ?? null,
      });
      if (isRoot) {
        rootLoading = true;
        rootError = null;
      }
      publish();
    }

    const result = await provider.listDirectory(target, normalized, {
      maxEntries: maxEntriesPerDir,
      timeoutMs: commandTimeoutMs,
    });

    if (
      isSessionStale(capturedTargetEpoch, capturedRootEpoch) ||
      dirRequestEpochs.get(normalized) !== reqEpoch
    ) {
      return null;
    }

    // `null` indicates target changed mid-flight at the host/runtime layer.
    // Discard silently and reconcile target — NEVER fall back to local!
    if (result === null) {
      if (isRoot) rootLoading = false;
      const currentCache = dirCache.get(normalized);
      if (currentCache?.status === "loading") {
        dirCache.delete(normalized);
      }
      publish();
      queueMicrotask(() => {
        if (!disposed) syncTarget();
      });
      return null;
    }

    if (result.error) {
      const errCache: DirectoryCacheEntry = {
        path: normalized,
        status: "error",
        entries: [],
        totalCount: 0,
        truncated: false,
        error: result.error,
        loadedAt: null,
      };
      dirCache.set(normalized, errCache);
      if (isRoot) {
        rootLoading = false;
        rootError = result.error;
      }
      publish();
      return errCache;
    }

    const loadedCache: DirectoryCacheEntry = {
      path: normalized,
      status: "loaded",
      entries: result.entries,
      totalCount: result.totalCount,
      truncated: result.truncated,
      error: null,
      loadedAt: Date.now(),
    };
    dirCache.set(normalized, loadedCache);
    updateEntryIndexForDir(normalized, result.entries);

    if (isRoot) {
      rootLoading = false;
      rootError = null;
      if (opts.selectAfterLoad) {
        const candidate = entryIndex.get(opts.selectAfterLoad);
        if (candidate && (showHidden || !candidate.isHidden)) {
          selectedPath = opts.selectAfterLoad;
        }
      }
    }

    publish();
    return loadedCache;
  }

  async function loadRootAndGit(
    target: PaneTarget,
    nextRoot: string,
    opts: { selectAfterLoad?: string | null } = {},
  ): Promise<void> {
    const normalizedRoot = normalizePosixPath(nextRoot) || "/";
    clearAutoRefreshTimer();
    rootEpoch += 1;
    refreshEpoch += 1;
    locateEpoch += 1;

    const capturedTargetEpoch = targetEpoch;
    const capturedRootEpoch = rootEpoch;
    const capturedRefreshEpoch = refreshEpoch;

    rootPath = normalizedRoot;
    expandedSet.clear();
    dirCache.clear();
    dirRequestEpochs.clear();
    entryIndex.clear();
    selectedPath = null;
    rootError = null;
    rootLoading = true;
    refreshing = false;
    gitSnapshot = null;
    searchQuery = "";
    shallowLocate = null;
    activeSearchMatchIndex = -1;
    actionError = null;
    publish();

    await Promise.all([
      loadDirectory(target, normalizedRoot, capturedTargetEpoch, capturedRootEpoch, {
        selectAfterLoad: opts.selectAfterLoad,
      }),
      loadGitStatusForRoot(
        target,
        normalizedRoot,
        capturedTargetEpoch,
        capturedRootEpoch,
        capturedRefreshEpoch,
      ),
    ]);
  }

  function syncTarget(): void {
    if (disposed) return;

    const nextStatus = readAdapterTargetStatus();
    const nextTarget = nextStatus.kind === "ready" ? nextStatus.target : null;

    if (sameTargetStatus(activeStatus, nextStatus)) {
      if (nextTarget && activeTarget !== nextTarget) {
        activeTarget = nextTarget;
        activeStatus = nextStatus;
      }
      return;
    }

    const targetChanged = !sameTargetIdentity(activeTarget, nextTarget);
    activeStatus = nextStatus;

    if (!nextTarget) {
      clearAutoRefreshTimer();
      targetEpoch += 1;
      rootEpoch += 1;
      refreshEpoch += 1;
      locateEpoch += 1;
      activeTarget = null;
      clearTreeStateForTargetLoss();
      publish();
      return;
    }

    if (targetChanged) {
      clearAutoRefreshTimer();
      targetEpoch += 1;
      activeTarget = nextTarget;
      const nextCwd = normalizePosixPath(nextTarget.cwd) || "/";
      void loadRootAndGit(nextTarget, nextCwd);
      return;
    }

    activeTarget = nextTarget;
    publish();
  }

  function scheduleAutoRefresh(): void {
    if (disposed || !autoRefreshOnPaneEvents || autoRefreshDebounceMs <= 0) return;
    if (!activeTarget || !rootPath || refreshing || rootLoading) return;
    if (adapter.isWindowFocused && !adapter.isWindowFocused()) return;

    clearAutoRefreshTimer();
    autoRefreshTimer = setTimeout(() => {
      autoRefreshTimer = null;
      if (disposed || !activeTarget || !rootPath) return;
      if (adapter.isWindowFocused && !adapter.isWindowFocused()) return;
      void refresh();
    }, autoRefreshDebounceMs);
  }

  async function expand(dirPath: string): Promise<void> {
    if (disposed || !activeTarget || !rootPath) return;
    const normalized = normalizePosixPath(dirPath);
    if (!normalized || !isPathInside(rootPath, normalized)) return;

    const wasExpanded = expandedSet.has(normalized);
    expandedSet.add(normalized);

    const existing = dirCache.get(normalized);
    if (existing && existing.status === "loaded") {
      if (!wasExpanded) publish();
      return;
    }
    if (existing && existing.status === "loading") {
      if (!wasExpanded) publish();
      return;
    }

    publish();
    await loadDirectory(activeTarget, normalized, targetEpoch, rootEpoch);
  }

  function collapse(dirPath: string): void {
    if (disposed) return;
    const normalized = normalizePosixPath(dirPath);
    if (!expandedSet.has(normalized)) return;

    expandedSet.delete(normalized);
    // Keep selection sensible if a hidden descendant was selected.
    if (selectedPath && selectedPath !== normalized && isPathInside(normalized, selectedPath)) {
      selectedPath = normalized;
    }
    publish();
  }

  async function toggleExpand(dirPath: string): Promise<void> {
    if (disposed) return;
    const normalized = normalizePosixPath(dirPath);
    if (expandedSet.has(normalized)) {
      collapse(normalized);
    } else {
      await expand(normalized);
    }
  }

  function collapseAll(): void {
    if (disposed || expandedSet.size === 0) return;
    expandedSet.clear();
    if (selectedPath && rootPath && parentPosixPath(selectedPath) !== rootPath) {
      selectedPath = null;
    }
    publish();
  }

  async function navigateTo(dirPath: string): Promise<void> {
    if (disposed || !activeTarget) return;
    const normalized = normalizePosixPath(dirPath);
    if (!normalized || !normalized.startsWith("/")) return;
    await loadRootAndGit(activeTarget, normalized);
  }

  async function navigateToParent(): Promise<void> {
    if (disposed || !activeTarget || !rootPath) return;
    const parent = parentPosixPath(rootPath);
    if (!parent) return;
    const previousRoot = rootPath;
    await loadRootAndGit(activeTarget, parent, { selectAfterLoad: previousRoot });
  }

  async function returnToPaneCwd(): Promise<void> {
    if (disposed || !activeTarget) return;
    const cwd = normalizePosixPath(activeTarget.cwd) || "/";
    if (rootPath === cwd) return;
    await loadRootAndGit(activeTarget, cwd);
  }

  async function refresh(): Promise<void> {
    if (disposed || !activeTarget || !rootPath) return;
    clearAutoRefreshTimer();

    const target = activeTarget;
    const currentRoot = rootPath;
    refreshEpoch += 1;
    const capturedTargetEpoch = targetEpoch;
    const capturedRootEpoch = rootEpoch;
    const capturedRefreshEpoch = refreshEpoch;

    refreshing = true;
    actionError = null;
    publish();

    try {
      const rootPromise = loadDirectory(target, currentRoot, capturedTargetEpoch, capturedRootEpoch, {
        keepExistingOnLoad: true,
      });
      const gitPromise = loadGitStatusForRoot(
        target,
        currentRoot,
        capturedTargetEpoch,
        capturedRootEpoch,
        capturedRefreshEpoch,
      );

      await Promise.all([rootPromise, gitPromise]);

      if (
        isSessionStale(capturedTargetEpoch, capturedRootEpoch) ||
        refreshEpoch !== capturedRefreshEpoch
      ) {
        return;
      }

      // Reload expanded subdirectories with bounded concurrency to stay well below
      // the server's 16 concurrent ExecPane command limit.
      const dirsToReload = [...expandedSet]
        .filter((p) => p !== currentRoot && isPathInside(currentRoot, p))
        .sort((a, b) => a.length - b.length);

      let cursor = 0;
      const runWorker = async () => {
        while (cursor < dirsToReload.length) {
          if (
            isSessionStale(capturedTargetEpoch, capturedRootEpoch) ||
            refreshEpoch !== capturedRefreshEpoch
          ) {
            return;
          }
          const dir = dirsToReload[cursor++]!;
          const res = await loadDirectory(target, dir, capturedTargetEpoch, capturedRootEpoch, {
            keepExistingOnLoad: true,
          });
          if (
            isSessionStale(capturedTargetEpoch, capturedRootEpoch) ||
            refreshEpoch !== capturedRefreshEpoch
          ) {
            return;
          }
          if (res?.error?.code === "not-found" || res?.error?.code === "not-a-directory") {
            expandedSet.delete(dir);
            dirCache.delete(dir);
          }
        }
      };

      const workerCount = Math.min(MAX_CONCURRENT_DIR_LOADS, dirsToReload.length);
      if (workerCount > 0) {
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      }

      if (
        isSessionStale(capturedTargetEpoch, capturedRootEpoch) ||
        refreshEpoch !== capturedRefreshEpoch
      ) {
        return;
      }

      rebuildEntryIndex();
      if (selectedPath && !entryIndex.has(selectedPath)) {
        selectedPath = null;
      }
    } finally {
      if (
        !isSessionStale(capturedTargetEpoch, capturedRootEpoch) &&
        refreshEpoch === capturedRefreshEpoch
      ) {
        refreshing = false;
        publish();
      }
    }
  }

  function setShowHidden(show: boolean): void {
    if (disposed || showHidden === show) return;
    showHidden = show;
    publish();
  }

  function toggleShowHidden(): void {
    setShowHidden(!showHidden);
  }

  // -------------------------------------------------------------------------
  // Selection & Keyboard Navigation
  // -------------------------------------------------------------------------

  function selectableRows(): FlattenedFileRow[] {
    return cachedRows.filter((r) => r.rowKind === "entry");
  }

  function select(path: string | null): void {
    if (disposed) return;
    const normalized = path ? normalizePosixPath(path) : null;
    if (selectedPath === normalized) return;
    selectedPath = normalized;
    if (normalized && searchQuery.trim()) {
      const idx = stateSignal().searchMatchPaths.indexOf(normalized);
      if (idx >= 0) activeSearchMatchIndex = idx;
    }
    publish();
  }

  function selectNext(): string | null {
    if (disposed) return null;
    const items = selectableRows();
    if (items.length === 0) return null;
    const idx = selectedPath ? items.findIndex((r) => r.path === selectedPath) : -1;
    const next = items[idx < 0 ? 0 : Math.min(items.length - 1, idx + 1)]!;
    select(next.path);
    return next.path;
  }

  function selectPrev(): string | null {
    if (disposed) return null;
    const items = selectableRows();
    if (items.length === 0) return null;
    const idx = selectedPath ? items.findIndex((r) => r.path === selectedPath) : -1;
    const prev = items[idx < 0 ? items.length - 1 : Math.max(0, idx - 1)]!;
    select(prev.path);
    return prev.path;
  }

  function selectFirst(): string | null {
    if (disposed) return null;
    const items = selectableRows();
    if (items.length === 0) return null;
    select(items[0]!.path);
    return items[0]!.path;
  }

  function selectLast(): string | null {
    if (disposed) return null;
    const items = selectableRows();
    if (items.length === 0) return null;
    const last = items[items.length - 1]!;
    select(last.path);
    return last.path;
  }

  async function handleRightArrow(): Promise<void> {
    if (disposed || !selectedPath) return;
    const items = selectableRows();
    const idx = items.findIndex((r) => r.path === selectedPath);
    if (idx < 0) return;
    const row = items[idx]!;
    if (!row.entry?.isDirectory) return;

    if (!row.isExpanded) {
      await expand(row.path);
      return;
    }

    const next = items[idx + 1];
    if (next && next.depth > row.depth) {
      select(next.path);
    }
  }

  function handleLeftArrow(): void {
    if (disposed || !selectedPath) return;
    const items = selectableRows();
    const row = items.find((r) => r.path === selectedPath);
    if (!row) return;

    if (row.entry?.isDirectory && row.isExpanded) {
      collapse(row.path);
      return;
    }

    if (row.depth > 0 && row.parentPath) {
      select(row.parentPath);
    }
  }

  async function activate(path?: string): Promise<void> {
    if (disposed) return;
    const targetPath = path ? normalizePosixPath(path) : selectedPath;
    if (!targetPath) return;

    select(targetPath);
    const entry = entryIndex.get(targetPath);
    if (!entry) return;

    if (entry.isDirectory) {
      await toggleExpand(entry.path);
    } else {
      await openFile(entry.path);
    }
  }

  // -------------------------------------------------------------------------
  // Search & Bounded Shallow Locate
  // -------------------------------------------------------------------------

  function setSearchQuery(query: string): void {
    if (disposed || searchQuery === query) return;
    searchQuery = query;
    activeSearchMatchIndex = -1;
    if (!query.trim()) {
      locateEpoch += 1;
      shallowLocate = null;
    }
    publish();
  }

  function clearSearch(): void {
    if (disposed) return;
    if (!searchQuery && !shallowLocate) return;
    searchQuery = "";
    activeSearchMatchIndex = -1;
    locateEpoch += 1;
    shallowLocate = null;
    publish();
  }

  function nextSearchMatch(): string | null {
    if (disposed) return null;
    const matches = stateSignal().searchMatchPaths;
    if (matches.length === 0) return null;
    activeSearchMatchIndex =
      activeSearchMatchIndex < 0 ? 0 : (activeSearchMatchIndex + 1) % matches.length;
    const target = matches[activeSearchMatchIndex]!;
    selectedPath = target;
    publish();
    return target;
  }

  function prevSearchMatch(): string | null {
    if (disposed) return null;
    const matches = stateSignal().searchMatchPaths;
    if (matches.length === 0) return null;
    activeSearchMatchIndex =
      activeSearchMatchIndex < 0
        ? matches.length - 1
        : (activeSearchMatchIndex - 1 + matches.length) % matches.length;
    const target = matches[activeSearchMatchIndex]!;
    selectedPath = target;
    publish();
    return target;
  }

  async function locateShallow(queryOverride?: string): Promise<void> {
    if (disposed || !activeTarget || !rootPath) return;
    const query = (queryOverride ?? searchQuery).trim();
    if (!query) {
      clearShallowLocate();
      return;
    }

    const target = activeTarget;
    const currentRoot = rootPath;
    locateEpoch += 1;
    const capturedTargetEpoch = targetEpoch;
    const capturedRootEpoch = rootEpoch;
    const capturedLocateEpoch = locateEpoch;

    shallowLocate = {
      query,
      loading: true,
      matches: shallowLocate?.query === query ? shallowLocate.matches : [],
      scannedDirs: 0,
      truncated: false,
      error: null,
    };
    publish();

    const result = await provider.shallowLocate(target, currentRoot, query, {
      showHidden,
      timeoutMs: Math.min(commandTimeoutMs, 6_000),
    });

    if (
      isSessionStale(capturedTargetEpoch, capturedRootEpoch) ||
      locateEpoch !== capturedLocateEpoch
    ) {
      return;
    }

    if (result === null) {
      shallowLocate = null;
      publish();
      queueMicrotask(() => {
        if (!disposed) syncTarget();
      });
      return;
    }

    shallowLocate = { ...result, loading: false };
    publish();
  }

  function clearShallowLocate(): void {
    if (disposed || !shallowLocate) return;
    locateEpoch += 1;
    shallowLocate = null;
    publish();
  }

  async function revealPath(absPath: string): Promise<boolean> {
    if (disposed || !activeTarget || !rootPath) return false;
    const normalized = normalizePosixPath(absPath);
    if (!isPathInside(rootPath, normalized) || normalized === rootPath) return false;

    const capturedTargetEpoch = targetEpoch;
    const capturedRootEpoch = rootEpoch;

    // Collect ancestor directories between rootPath (exclusive) and normalized (exclusive).
    const ancestors: string[] = [];
    let cur = parentPosixPath(normalized);
    while (cur && cur !== rootPath && isPathInside(rootPath, cur)) {
      ancestors.unshift(cur);
      cur = parentPosixPath(cur);
    }

    for (const dir of ancestors) {
      if (isSessionStale(capturedTargetEpoch, capturedRootEpoch)) return false;
      await expand(dir);
    }

    if (isSessionStale(capturedTargetEpoch, capturedRootEpoch)) return false;
    if (!entryIndex.has(normalized)) return false;
    select(normalized);
    return true;
  }

  // -------------------------------------------------------------------------
  // Read-Only Actions (Open, Copy, Insert Path, Close)
  // -------------------------------------------------------------------------

  async function openFile(absPath: string): Promise<ActionResult> {
    if (disposed || !activeTarget) {
      return { ok: false, error: "No active terminal target." };
    }
    const normalized = normalizePosixPath(absPath);
    const handler = options.onOpenFile ?? adapter.onOpenFile;
    if (!handler) {
      return { ok: false, error: "No file opener configured." };
    }
    try {
      await handler(activeTarget, normalized);
      if (!disposed && actionError) {
        actionError = null;
        publish();
      }
      return { ok: true, value: normalized };
    } catch (err) {
      const msg = errorMessage(err);
      if (!disposed) {
        actionError = msg;
        publish();
      }
      return { ok: false, error: msg };
    }
  }

  async function writeClipboardWithResult(text: string): Promise<ActionResult> {
    if (disposed) return { ok: false, error: "Controller disposed." };
    try {
      await adapter.writeClipboard(text);
      if (!disposed && actionError) {
        actionError = null;
        publish();
      }
      return { ok: true, value: text };
    } catch (err) {
      const msg = errorMessage(err);
      if (!disposed) {
        actionError = msg;
        publish();
      }
      return { ok: false, error: msg };
    }
  }

  function copyPath(absPath: string): Promise<ActionResult> {
    const normalized = normalizePosixPath(absPath);
    return writeClipboardWithResult(normalized);
  }

  function copyRelativePath(absPath: string): Promise<ActionResult> {
    const normalized = normalizePosixPath(absPath);
    const base = rootPath ?? activeTarget?.cwd ?? "/";
    const rel = relativePosixPath(base, normalized);
    return writeClipboardWithResult(rel);
  }

  function copyName(absPath: string): Promise<ActionResult> {
    const name = baseName(absPath);
    return writeClipboardWithResult(name);
  }

  async function insertPath(absPath: string): Promise<ActionResult> {
    if (disposed || !activeTarget) {
      return { ok: false, error: "No active terminal target." };
    }
    const normalized = normalizePosixPath(absPath);
    const handler = options.onInsertPath ?? adapter.onInsertPath;
    if (!handler) {
      return { ok: false, error: "No path insertion handler configured." };
    }
    try {
      // Validate safe shell-quoting before handing to host (rejects NUL bytes).
      const quoted = shellQuotePath(normalized);
      await handler(activeTarget, normalized);
      if (!disposed && actionError) {
        actionError = null;
        publish();
      }
      return { ok: true, value: quoted };
    } catch (err) {
      const msg = errorMessage(err);
      if (!disposed) {
        actionError = msg;
        publish();
      }
      return { ok: false, error: msg };
    }
  }

  function close(): void {
    if (disposed) return;
    const handler = options.onClose ?? adapter.onClose;
    handler?.();
  }

  // -------------------------------------------------------------------------
  // Host Subscriptions & Lifecycle
  // -------------------------------------------------------------------------

  const unsubscribers: Array<() => void> = [];

  if (adapter.onTargetChange) {
    unsubscribers.push(adapter.onTargetChange(() => syncTarget()));
  }

  if (autoRefreshOnPaneEvents && adapter.onPaneEvent) {
    unsubscribers.push(
      adapter.onPaneEvent((event) => {
        if (disposed || !activeTarget) return;
        if (event.pane === activeTarget.pane && event.type === "commandFinished") {
          scheduleAutoRefresh();
        }
      }),
    );
  }

  if (autoRefreshOnPaneEvents && adapter.onWindowFocusChange) {
    unsubscribers.push(
      adapter.onWindowFocusChange((focused) => {
        const gainedFocus = focused && !lastWindowFocused;
        lastWindowFocused = focused;
        if (gainedFocus) scheduleAutoRefresh();
      }),
    );
  }

  // Perform initial target sync immediately upon creation (or silent refresh if seeded from cache).
  if (hydratedFromCache) {
    void refresh();
  } else {
    syncTarget();
  }

  function exportCache(): FilesCachedSnapshot | null {
    if (disposed || !activeTarget || !rootPath || rootError) return null;
    const rootEntry = dirCache.get(rootPath);
    if (!rootEntry || rootEntry.status !== "loaded") return null;
    const loadedDirs: Array<[string, DirectoryCacheEntry]> = [];
    for (const [k, v] of dirCache.entries()) {
      if (v.status === "loaded") {
        loadedDirs.push([k, v]);
        if (loadedDirs.length >= MAX_CACHED_DIRS) break;
      }
    }
    return {
      targetKey: filesTargetKey(activeTarget),
      rootPath,
      showHidden,
      searchQuery,
      selectedPath,
      expandedPaths: [...expandedSet],
      dirCache: loadedDirs,
      git: gitSnapshot,
      scrollY: 0,
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearAutoRefreshTimer();
    targetEpoch += 1;
    rootEpoch += 1;
    refreshEpoch += 1;
    locateEpoch += 1;

    for (const unsub of unsubscribers.splice(0)) {
      try {
        unsub();
      } catch {
        // Ignore teardown errors.
      }
    }

    clearTreeStateForTargetLoss();
    activeTarget = null;
    publish();
    listeners.clear();
  }

  return {
    state: stateSignal,
    rows: rowsComputed,
    subscribe(listener: (state: FilesState) => void): () => void {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    syncTarget,
    exportCache,

    toggleExpand,
    expand,
    collapse,
    collapseAll,
    navigateToParent,
    navigateTo,
    returnToPaneCwd,
    refresh,
    setShowHidden,
    toggleShowHidden,

    select,
    selectNext,
    selectPrev,
    selectFirst,
    selectLast,
    handleRightArrow,
    handleLeftArrow,
    activate,

    setSearchQuery,
    clearSearch,
    nextSearchMatch,
    prevSearchMatch,
    locateShallow,
    clearShallowLocate,
    revealPath,

    openFile,
    copyPath,
    copyRelativePath,
    copyName,
    insertPath,
    close,

    getDirectoryCache(dirPath: string): DirectoryCacheEntry | null {
      return dirCache.get(normalizePosixPath(dirPath)) ?? null;
    },
    getEntry(absPath: string): FileEntry | null {
      return entryIndex.get(normalizePosixPath(absPath)) ?? null;
    },

    dispose,
  };
}
