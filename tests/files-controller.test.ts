// Comprehensive unit tests for FilesController and host adapters:
// - Auto-follow focused PaneTarget (pane, host/session, cwd, generation, serverGeneration)
// - Lazy expand/collapse, caching, collapseAll, hidden files toggle, refresh
// - Parent directory navigation, breadcrumbs, return to pane cwd
// - Stale/in-flight request discarding across rapid pane/host/dir/generation switches
// - Remote disconnect/error safety (ZERO local fallback, clear TargetStatus)
// - Loaded-tree search filtering, match cycling, bounded shallow locate, revealPath
// - Keyboard navigation & read-only actions (openFile, copyPath/Relative/Name, insertPath)
// - Full dispose() teardown of timers, listeners, and pending async work

import { describe, expect, test } from "nsh/test";
import { createFilesController } from "../src/extensions/files/controller";
import {
  createMockFilesHostAdapter,
  resolveFilesTargetStatus,
} from "../src/extensions/files/host";
import type {
  DirectoryListingResult,
  FileEntry,
  FilesProvider,
  GitStatusSnapshot,
  PaneInfo,
  PaneTarget,
  ShallowLocateResult,
  TargetStatus,
} from "../src/extensions/files/types";

function makeEntry(
  dir: string,
  name: string,
  kind: FileEntry["kind"] = "file",
  extra: Partial<FileEntry> = {},
): FileEntry {
  const path = dir === "/" ? `/${name}` : `${dir}/${name}`;
  const isSymlink = kind === "symlink";
  const symlinkTargetKind = extra.symlinkTargetKind ?? (isSymlink ? "file" : null);
  const isDirectory =
    extra.isDirectory ?? (kind === "directory" || (isSymlink && symlinkTargetKind === "directory"));
  return {
    name,
    path,
    kind,
    isSymlink,
    symlinkTargetKind,
    symlinkTarget: extra.symlinkTarget ?? null,
    isDirectory,
    isHidden: name.startsWith("."),
    size: isDirectory ? null : (extra.size ?? 128),
  };
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

const LOCAL_A: PaneTarget = {
  pane: 1,
  location: "Local",
  cwd: "/work/repo",
  generation: "local-1",
  serverGeneration: 1,
};

const REMOTE_SSH: PaneTarget = {
  pane: 2,
  location: { Ssh: { host: "omg-ssh-test", session: "pty-ssh-1" } },
  cwd: "/work/repo",
  generation: "ssh-1",
  serverGeneration: 1,
};

function makeFakeTreeProvider(config: {
  trees: Record<string, Record<string, DirectoryListingResult>>;
  gitByKey?: Record<string, GitStatusSnapshot | null>;
  locateByKey?: Record<string, ShallowLocateResult | null>;
}) {
  const listCalls: Array<{ target: PaneTarget; dirPath: string }> = [];
  const gitCalls: Array<{ target: PaneTarget; rootPath: string }> = [];
  const locateCalls: Array<{ target: PaneTarget; rootPath: string; query: string }> = [];

  const targetKey = (t: PaneTarget) =>
    t.location === "Local" ? `local:${t.pane}:${t.generation}` : `ssh:${t.location.Ssh.host}:${t.generation}`;

  const provider: FilesProvider = {
    async listDirectory(target, dirPath) {
      listCalls.push({ target, dirPath });
      const hostTree = config.trees[targetKey(target)] ?? config.trees["default"] ?? {};
      const res = hostTree[dirPath];
      if (res) return res;
      return {
        path: dirPath,
        entries: [],
        totalCount: 0,
        truncated: false,
        error: { code: "not-found", message: `Not found: ${dirPath}` },
      };
    },
    async getGitStatus(target, rootPath) {
      gitCalls.push({ target, rootPath });
      const key = `${targetKey(target)}:${rootPath}`;
      if (config.gitByKey && key in config.gitByKey) return config.gitByKey[key] ?? null;
      return config.gitByKey?.["default"] ?? null;
    },
    async shallowLocate(target, rootPath, query) {
      locateCalls.push({ target, rootPath, query });
      const key = `${targetKey(target)}:${query}`;
      if (config.locateByKey && key in config.locateByKey) return config.locateByKey[key] ?? null;
      return config.locateByKey?.["default"] ?? {
        query,
        matches: [],
        scannedDirs: 1,
        truncated: false,
        error: null,
      };
    },
  };

  return { provider, listCalls, gitCalls, locateCalls };
}

describe("FilesController tree, caching, navigation, and Git rollups", () => {
  test("loads root lazily, caches expanded dirs, toggles dotfiles, collapses all, navigates parent & returns to cwd", async () => {
    const git: GitStatusSnapshot = {
      repoRoot: "/work/repo",
      physicalRepoRoot: "/work/repo",
      files: {
        "/work/repo/src/index.ts": {
          path: "/work/repo/src/index.ts",
          repoRelativePath: "src/index.ts",
          kind: "modified",
          badge: "M",
          indexStatus: " ",
          worktreeStatus: "M",
          staged: false,
          unstaged: true,
        },
      },
      directories: {
        "/work/repo/src": {
          status: "modified",
          badge: "M",
          dirtyCount: 1,
          hasConflict: false,
          hasStaged: false,
          hasUnstaged: true,
          hasUntracked: false,
        },
      },
      untrackedDirs: [],
    };

    const { provider, listCalls, gitCalls } = makeFakeTreeProvider({
      trees: {
        default: {
          "/work": {
            path: "/work",
            entries: [makeEntry("/work", "repo", "directory"), makeEntry("/work", "notes.txt")],
            totalCount: 2,
            truncated: false,
            error: null,
          },
          "/work/repo": {
            path: "/work/repo",
            entries: [
              makeEntry("/work/repo", "src", "directory"),
              makeEntry("/work/repo", ".env", "file"),
              makeEntry("/work/repo", "README.md", "file"),
            ],
            totalCount: 3,
            truncated: false,
            error: null,
          },
          "/work/repo/src": {
            path: "/work/repo/src",
            entries: [makeEntry("/work/repo/src", "index.ts", "file")],
            totalCount: 1,
            truncated: false,
            error: null,
          },
        },
      },
      gitByKey: { default: git },
    });

    const adapter = createMockFilesHostAdapter({ initialTarget: LOCAL_A });
    const ctrl = createFilesController({ adapter, provider, autoRefreshOnPaneEvents: false });

    await flushMicrotasks();

    expect(ctrl.state().rootPath).toBe("/work/repo");
    expect(ctrl.state().rootName).toBe("repo");
    expect(ctrl.state().isNavigatedAway).toBe(false);
    expect(ctrl.state().canNavigateUp).toBe(true);
    // Dotfiles hidden by default.
    expect(ctrl.rows().map((r) => r.entry?.name)).toEqual(["src", "README.md"]);
    expect(ctrl.rows()[0]?.gitRollup?.badge).toBe("M");
    expect(listCalls.length).toBe(1);
    expect(gitCalls.length).toBe(1);

    // Toggle dotfiles on.
    ctrl.toggleShowHidden();
    expect(ctrl.rows().map((r) => r.entry?.name)).toEqual(["src", ".env", "README.md"]);

    // Lazy expand `src` -> 1 RPC call.
    await ctrl.expand("/work/repo/src");
    expect(listCalls.length).toBe(2);
    expect(ctrl.rows().map((r) => [r.depth, r.entry?.name])).toEqual([
      [0, "src"],
      [1, "index.ts"],
      [0, ".env"],
      [0, "README.md"],
    ]);
    expect(ctrl.rows()[1]?.gitStatus?.badge).toBe("M");

    // Collapse & re-expand uses cached listing (NO extra RPC!).
    ctrl.collapse("/work/repo/src");
    expect(ctrl.rows().length).toBe(3);
    await ctrl.expand("/work/repo/src");
    expect(listCalls.length).toBe(2);

    // Collapse all.
    ctrl.collapseAll();
    expect(ctrl.state().expandedPaths).toEqual([]);
    expect(ctrl.rows().length).toBe(3);

    // Navigate up to parent `/work` (selects previous root `repo` automatically).
    await ctrl.navigateToParent();
    expect(ctrl.state().rootPath).toBe("/work");
    expect(ctrl.state().isNavigatedAway).toBe(true);
    expect(ctrl.state().selectedPath).toBe("/work/repo");
    expect(ctrl.state().breadcrumbs.map((b) => b.name)).toEqual(["/", "work"]);

    // Return to pane cwd.
    await ctrl.returnToPaneCwd();
    expect(ctrl.state().rootPath).toBe("/work/repo");
    expect(ctrl.state().isNavigatedAway).toBe(false);

    ctrl.dispose();
  });

  test("refresh reloads root, expanded subdirs, and git status while dropping removed subdirs", async () => {
    let version = 1;
    const provider: FilesProvider = {
      async listDirectory(_target, dirPath) {
        if (dirPath === "/work/repo") {
          return {
            path: dirPath,
            entries:
              version === 1
                ? [makeEntry(dirPath, "sub", "directory"), makeEntry(dirPath, "a.txt")]
                : [makeEntry(dirPath, "a.txt"), makeEntry(dirPath, "b.txt")],
            totalCount: 2,
            truncated: false,
            error: null,
          };
        }
        if (dirPath === "/work/repo/sub") {
          if (version === 1) {
            return {
              path: dirPath,
              entries: [makeEntry(dirPath, "child.ts")],
              totalCount: 1,
              truncated: false,
              error: null,
            };
          }
          return {
            path: dirPath,
            entries: [],
            totalCount: 0,
            truncated: false,
            error: { code: "not-found", message: "Removed" },
          };
        }
        return { path: dirPath, entries: [], totalCount: 0, truncated: false, error: null };
      },
      async getGitStatus() {
        return null;
      },
      async shallowLocate(_t, _r, query) {
        return { query, matches: [], scannedDirs: 0, truncated: false, error: null };
      },
    };

    const adapter = createMockFilesHostAdapter({ initialTarget: LOCAL_A });
    const ctrl = createFilesController({ adapter, provider, autoRefreshOnPaneEvents: false });
    await flushMicrotasks();

    await ctrl.expand("/work/repo/sub");
    expect(ctrl.rows().map((r) => r.entry?.name)).toEqual(["sub", "child.ts", "a.txt"]);

    version = 2;
    await ctrl.refresh();
    expect(ctrl.state().refreshing).toBe(false);
    expect(ctrl.state().expandedPaths).toEqual([]);
    expect(ctrl.rows().map((r) => r.entry?.name)).toEqual(["a.txt", "b.txt"]);

    ctrl.dispose();
  });
});

describe("FilesController remote safety & stale request cancellation", () => {
  test("discards stale in-flight results when switching between local and remote panes with identical cwd", async () => {
    const localDeferred = createDeferred<DirectoryListingResult | null>();
    const remoteDeferred = createDeferred<DirectoryListingResult | null>();

    const provider: FilesProvider = {
      listDirectory(target) {
        if (target.location === "Local") return localDeferred.promise;
        return remoteDeferred.promise;
      },
      async getGitStatus() {
        return null;
      },
      async shallowLocate(_t, _r, query) {
        return { query, matches: [], scannedDirs: 0, truncated: false, error: null };
      },
    };

    const adapter = createMockFilesHostAdapter({ initialTarget: LOCAL_A });
    const ctrl = createFilesController({ adapter, provider, autoRefreshOnPaneEvents: false });

    expect(ctrl.state().rootLoading).toBe(true);
    expect(ctrl.state().targetStatus.isRemote).toBe(false);

    // Switch immediately to remote SSH pane having the EXACT same `/work/repo` cwd.
    adapter.setTarget(REMOTE_SSH);
    expect(ctrl.state().targetStatus.isRemote).toBe(true);
    expect(ctrl.state().targetStatus.hostLabel).toBe("omg-ssh-test");

    // Resolve remote first, then resolve stale local response AFTERWARDS.
    remoteDeferred.resolve({
      path: "/work/repo",
      entries: [makeEntry("/work/repo", "REMOTE_ONLY.txt")],
      totalCount: 1,
      truncated: false,
      error: null,
    });
    await flushMicrotasks();
    expect(ctrl.rows().map((r) => r.entry?.name)).toEqual(["REMOTE_ONLY.txt"]);

    // Late local reply MUST be discarded completely!
    localDeferred.resolve({
      path: "/work/repo",
      entries: [makeEntry("/work/repo", "LOCAL_STALE.txt")],
      totalCount: 1,
      truncated: false,
      error: null,
    });
    await flushMicrotasks();
    expect(ctrl.rows().map((r) => r.entry?.name)).toEqual(["REMOTE_ONLY.txt"]);

    // Generation bump on the same SSH pane also discards older state and reloads.
    const nextGenDeferred = createDeferred<DirectoryListingResult | null>();
    const provider2: FilesProvider = {
      ...provider,
      listDirectory() {
        return nextGenDeferred.promise;
      },
    };
    const ctrl2 = createFilesController({ adapter, provider: provider2, autoRefreshOnPaneEvents: false });
    adapter.setTarget({ ...REMOTE_SSH, generation: "ssh-2" });
    nextGenDeferred.resolve({
      path: "/work/repo",
      entries: [makeEntry("/work/repo", "GEN2_FILE.txt")],
      totalCount: 1,
      truncated: false,
      error: null,
    });
    await flushMicrotasks();
    expect(ctrl2.rows().map((r) => r.entry?.name)).toEqual(["GEN2_FILE.txt"]);

    ctrl.dispose();
    ctrl2.dispose();
  });

  test("remote disconnect/reconnecting immediately clears remote tree and never shows local files", async () => {
    const { provider } = makeFakeTreeProvider({
      trees: {
        default: {
          "/work/repo": {
            path: "/work/repo",
            entries: [makeEntry("/work/repo", "remote-secret.txt")],
            totalCount: 1,
            truncated: false,
            error: null,
          },
        },
      },
    });

    const adapter = createMockFilesHostAdapter({ initialTarget: REMOTE_SSH });
    const ctrl = createFilesController({ adapter, provider, autoRefreshOnPaneEvents: false });
    await flushMicrotasks();
    expect(ctrl.rows().map((r) => r.entry?.name)).toEqual(["remote-secret.txt"]);

    // Transition SSH pane to Reconnecting (target becomes null, isRemote remains true).
    const reconnecting: TargetStatus = {
      kind: "reconnecting",
      target: null,
      isRemote: true,
      hostLabel: "omg-ssh-test",
      message: "Reconnecting to omg-ssh-test… Local files are not shown.",
    };
    adapter.setTargetStatus(reconnecting);

    expect(ctrl.state().target).toBe(null);
    expect(ctrl.state().rootPath).toBe(null);
    expect(ctrl.state().targetStatus.kind).toBe("reconnecting");
    expect(ctrl.state().targetStatus.isRemote).toBe(true);
    expect(ctrl.rows()).toEqual([]);

    ctrl.dispose();
  });

  test("clears searchQuery and shallowLocate across target switches, root navigation, and target loss", async () => {
    const { provider } = makeFakeTreeProvider({
      trees: {
        default: {
          "/work": {
            path: "/work",
            entries: [makeEntry("/work", "repo", "directory"), makeEntry("/work", "other.txt")],
            totalCount: 2,
            truncated: false,
            error: null,
          },
          "/work/repo": {
            path: "/work/repo",
            entries: [makeEntry("/work/repo", "file1.ts"), makeEntry("/work/repo", "readme.md")],
            totalCount: 2,
            truncated: false,
            error: null,
          },
        },
      },
    });

    const adapter = createMockFilesHostAdapter({ initialTarget: LOCAL_A });
    const ctrl = createFilesController({ adapter, provider, autoRefreshOnPaneEvents: false });
    await flushMicrotasks();

    // Active search on Local pane.
    ctrl.setSearchQuery("file");
    expect(ctrl.state().searchQuery).toBe("file");
    expect(ctrl.state().searchMatchCount).toBe(1);

    // Navigating to parent directory resets searchQuery.
    await ctrl.navigateToParent();
    expect(ctrl.state().rootPath).toBe("/work");
    expect(ctrl.state().searchQuery).toBe("");
    expect(ctrl.state().searchMatchCount).toBe(0);
    expect(ctrl.rows().map((r) => r.entry?.name)).toEqual(["repo", "other.txt"]);

    // Returning to pane cwd also resets searchQuery.
    ctrl.setSearchQuery("other");
    expect(ctrl.state().searchQuery).toBe("other");
    await ctrl.returnToPaneCwd();
    expect(ctrl.state().rootPath).toBe("/work/repo");
    expect(ctrl.state().searchQuery).toBe("");

    // Switching from Local pane to SSH pane resets searchQuery & shallowLocate.
    ctrl.setSearchQuery("file");
    await ctrl.locateShallow();
    expect(ctrl.state().searchQuery).toBe("file");
    expect(ctrl.state().shallowLocate).not.toBe(null);

    adapter.setTarget(REMOTE_SSH);
    await flushMicrotasks();
    expect(ctrl.state().searchQuery).toBe("");
    expect(ctrl.state().searchMatchCount).toBe(0);
    expect(ctrl.state().shallowLocate).toBe(null);
    expect(ctrl.rows().map((r) => r.entry?.name)).toEqual(["file1.ts", "readme.md"]);

    // Target disconnect/loss resets searchQuery too.
    ctrl.setSearchQuery("readme");
    expect(ctrl.state().searchQuery).toBe("readme");
    adapter.setTargetStatus({
      kind: "disconnected",
      target: null,
      isRemote: true,
      hostLabel: "omg-ssh-test",
      message: "Disconnected from omg-ssh-test.",
    });
    expect(ctrl.state().searchQuery).toBe("");
    expect(ctrl.state().searchMatchCount).toBe(0);
    expect(ctrl.state().shallowLocate).toBe(null);

    ctrl.dispose();
  });

  test("resolveFilesTargetStatus reports exact remote states and never misclassifies disconnected SSH as Local", () => {
    const sshPane: PaneInfo = {
      id: 7,
      cwd: "/srv/app",
      name: null,
      title: "ssh",
      program: "omgd",
      pid: 99,
      cols: 80,
      rows: 24,
      exited: null,
      activity: "Idle",
      activity_message: null,
      progress: null,
      bell: false,
      owner: null,
      last_output_ms: 0,
      at_prompt: true,
      context: {
        location: { Ssh: { host: "prod-box", session: "pty-7" } },
        state: "Reconnecting",
        generation: "g-7",
      },
    };
    const connectedServer = {
      state: "connected" as const,
      server: { protocol: 9 } as never,
    };

    const reconnecting = resolveFilesTargetStatus(null, sshPane, connectedServer);
    expect(reconnecting.kind).toBe("reconnecting");
    expect(reconnecting.isRemote).toBe(true);
    expect(reconnecting.hostLabel).toBe("prod-box");
    expect(reconnecting.target).toBe(null);

    const disconnected = resolveFilesTargetStatus(
      null,
      { ...sshPane, context: { ...sshPane.context, state: "Disconnected" } },
      connectedServer,
    );
    expect(disconnected.kind).toBe("disconnected");
    expect(disconnected.isRemote).toBe(true);

    const attention = resolveFilesTargetStatus(
      null,
      { ...sshPane, context: { ...sshPane.context, state: "Attention" } },
      connectedServer,
    );
    expect(attention.kind).toBe("attention");
    expect(attention.isRemote).toBe(true);

    const unmanaged = resolveFilesTargetStatus(
      null,
      { ...sshPane, context: { ...sshPane.context, location: "Unknown", state: "Unknown" } },
      connectedServer,
    );
    expect(unmanaged.kind).toBe("unmanaged-remote");
    expect(unmanaged.isRemote).toBe(true);
  });
});

describe("Search filtering, shallow locate, keyboard navigation, actions, and dispose", () => {
  test("filters loaded tree with ancestor preservation, cycles matches, runs shallow locate, and reveals paths", async () => {
    const { provider } = makeFakeTreeProvider({
      trees: {
        default: {
          "/work/repo": {
            path: "/work/repo",
            entries: [
              makeEntry("/work/repo", "docs", "directory"),
              makeEntry("/work/repo", "src", "directory"),
              makeEntry("/work/repo", "README.md"),
            ],
            totalCount: 3,
            truncated: false,
            error: null,
          },
          "/work/repo/src": {
            path: "/work/repo/src",
            entries: [
              makeEntry("/work/repo/src", "controller.ts"),
              makeEntry("/work/repo/src", "paths.ts"),
            ],
            totalCount: 2,
            truncated: false,
            error: null,
          },
          "/work/repo/docs": {
            path: "/work/repo/docs",
            entries: [makeEntry("/work/repo/docs", "guide.md")],
            totalCount: 1,
            truncated: false,
            error: null,
          },
        },
      },
      locateByKey: {
        default: {
          query: "guide",
          matches: [
            {
              name: "guide.md",
              path: "/work/repo/docs/guide.md",
              relativePath: "docs/guide.md",
              kind: "file",
              isDirectory: false,
              isSymlink: false,
              symlinkTargetKind: null,
              depth: 2,
              matchIndices: [0, 1, 2, 3, 4],
            },
          ],
          scannedDirs: 3,
          truncated: false,
          error: null,
        },
      },
    });

    const adapter = createMockFilesHostAdapter({ initialTarget: LOCAL_A });
    const ctrl = createFilesController({ adapter, provider, autoRefreshOnPaneEvents: false });
    await flushMicrotasks();

    await ctrl.expand("/work/repo/src");
    ctrl.setSearchQuery(".ts");
    expect(ctrl.state().searchMatchCount).toBe(2);
    expect(ctrl.rows().map((r) => [r.entry?.name, r.isSearchMatch])).toEqual([
      ["src", false],
      ["controller.ts", true],
      ["paths.ts", true],
    ]);

    expect(ctrl.nextSearchMatch()).toBe("/work/repo/src/controller.ts");
    expect(ctrl.nextSearchMatch()).toBe("/work/repo/src/paths.ts");
    expect(ctrl.prevSearchMatch()).toBe("/work/repo/src/controller.ts");

    // Shallow locate finds unloaded `docs/guide.md`, and revealPath expands `docs` & selects it.
    ctrl.setSearchQuery("guide");
    await ctrl.locateShallow();
    expect(ctrl.state().shallowLocate?.matches.length).toBe(1);

    ctrl.clearSearch();
    const revealed = await ctrl.revealPath("/work/repo/docs/guide.md");
    expect(revealed).toBe(true);
    expect(ctrl.state().selectedPath).toBe("/work/repo/docs/guide.md");
    expect(ctrl.state().expandedPaths).toContain("/work/repo/docs");

    // Keyboard navigation: Left moves to parent `docs`, Left again collapses `docs`, Right re-expands, Right moves into child.
    ctrl.handleLeftArrow();
    expect(ctrl.state().selectedPath).toBe("/work/repo/docs");
    ctrl.handleLeftArrow();
    expect(ctrl.state().expandedPaths).not.toContain("/work/repo/docs");
    await ctrl.handleRightArrow();
    expect(ctrl.state().expandedPaths).toContain("/work/repo/docs");
    await ctrl.handleRightArrow();
    expect(ctrl.state().selectedPath).toBe("/work/repo/docs/guide.md");

    // Read-only actions: openFile, copyPath, copyRelativePath, copyName, insertPath, close.
    const opened = await ctrl.openFile("/work/repo/docs/guide.md");
    expect(opened.ok).toBe(true);
    expect(adapter.openedFiles).toEqual([{ target: LOCAL_A, path: "/work/repo/docs/guide.md" }]);

    await ctrl.copyPath("/work/repo/docs/guide.md");
    await ctrl.copyRelativePath("/work/repo/docs/guide.md");
    await ctrl.copyName("/work/repo/docs/guide.md");
    expect(adapter.clipboardHistory).toEqual([
      "/work/repo/docs/guide.md",
      "docs/guide.md",
      "guide.md",
    ]);

    const inserted = await ctrl.insertPath("/work/repo/docs/guide.md");
    expect(inserted.ok).toBe(true);
    expect(adapter.insertedPaths).toEqual([{ target: LOCAL_A, path: "/work/repo/docs/guide.md" }]);

    ctrl.close();
    expect(adapter.getCloseCount()).toBe(1);

    // Full disposal releases ALL adapter listeners and ignores future updates.
    expect(adapter.getListenerCounts().target).toBe(1);
    ctrl.dispose();
    expect(ctrl.state().disposed).toBe(true);
    expect(adapter.getListenerCounts()).toEqual({ target: 0, paneEvent: 0, windowFocus: 0 });
  });

  test("dispose clears pending debounced auto-refresh timers and invalidates in-flight loads", async () => {
    const slowLoad = createDeferred<DirectoryListingResult | null>();
    let refreshCalls = 0;

    const provider: FilesProvider = {
      listDirectory() {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return Promise.resolve({
            path: "/work/repo",
            entries: [makeEntry("/work/repo", "a.txt")],
            totalCount: 1,
            truncated: false,
            error: null,
          });
        }
        return slowLoad.promise;
      },
      async getGitStatus() {
        return null;
      },
      async shallowLocate(_t, _r, query) {
        return { query, matches: [], scannedDirs: 0, truncated: false, error: null };
      },
    };

    const adapter = createMockFilesHostAdapter({ initialTarget: LOCAL_A });
    const ctrl = createFilesController({
      adapter,
      provider,
      autoRefreshDebounceMs: 30,
      autoRefreshOnPaneEvents: true,
    });
    await flushMicrotasks();
    expect(adapter.getListenerCounts()).toEqual({ target: 1, paneEvent: 1, windowFocus: 1 });

    // Trigger debounced pane event refresh, then dispose immediately before timer fires.
    adapter.emitPaneEvent({ type: "commandFinished", pane: LOCAL_A.pane, code: 0, millis: 12 });
    ctrl.dispose();
    expect(adapter.getListenerCounts()).toEqual({ target: 0, paneEvent: 0, windowFocus: 0 });

    await new Promise((r) => setTimeout(r, 60));
    expect(refreshCalls).toBe(1);
  });
});
