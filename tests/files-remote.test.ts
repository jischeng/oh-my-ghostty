// Real remote SSH verification + remote safety & edge-case tests for OMG 1.0's
// Files Inspector extension (`src/extensions/files/*`).
//
// Targets ONLY the isolated `omg-ssh-test` (`omg-ssh-target`) container via
// Protocol 9 `Nex` + `omgd` (`NewSshTab` + `runPaneCommand`).
// NEVER disrupts the shared SSH container network (no ssh-cut). Disconnect,
// reconnecting, transport-error, and stale-generation transitions are simulated
// cleanly via adapter/target state transitions and wrapped command runners.

import { cloudSshSuite } from "./cloud-ssh";
import { afterAll, beforeAll, expect, test } from "nsh/test";
import { exitFixtureShell } from "./ssh-fixture-shell";
import {
  closeTab,
  focusPane,
  newRemoteTab,
  newSession,
  runPaneCommand,
  selectTab,
  splitLocal,
} from "../src/nex/actions";
import {
  currentSession,
  currentSessionId,
  focusedPaneId,
  focusedPaneTarget,
  paneInfo,
  startRex,
  status,
} from "../src/nex/client";
import type { PaneTarget } from "../src/nex/target";
import {
  createFilesController,
  createFilesProvider,
  createMockFilesHostAdapter,
  createNexFilesHostAdapter,
  LIST_DIR_SCRIPT,
  resolveFilesTargetStatus,
  shellQuotePath,
  type CommandResult,
  type TargetStatus,
} from "../src/extensions/files";

const SSH_HOST = "omg-ssh-test";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  check: () => T | null | undefined | false,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val) return val;
    await sleep(40);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function decodeUtf8(bytes: readonly number[]): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(Uint8Array.from(bytes));
}

let sessionId: number | null = null;
let localTabId: number | null = null;
let remoteTabId: number | null = null;
let remoteTarget: PaneTarget | null = null;
let remoteFixtureDir: string | null = null;

async function ensureFocusedRemoteTarget(): Promise<PaneTarget> {
  if (remoteTabId != null) {
    await selectTab(remoteTabId);
  }
  const target = await waitFor(
    () => {
      const t = focusedPaneTarget();
      if (t && typeof t.location === "object" && t.location.Ssh.host === SSH_HOST) {
        return t;
      }
      return null;
    },
    15_000,
    `focused remote SSH target (${SSH_HOST})`,
  );
  return target;
}

cloudSshSuite("Files Inspector real remote SSH (omg-ssh-test) & safety invariants", () => {
  beforeAll(async () => {
    await startRex();
    await waitFor(() => status().state === "connected", 15_000, "Nex server connected");
    expect(status().server?.protocol ?? 0).toBeGreaterThanOrEqual(9);

    sessionId = await newSession("files-remote-verify");
    expect(sessionId).not.toBeNull();
    currentSessionId.set(sessionId);

    const localTab = await waitFor(
      () => currentSession()?.tabs[0] ?? null,
      10_000,
      "initial local tab",
    );
    localTabId = localTab.id;

    // Wait for initial local pane to become Ready before opening SSH tab.
    await waitFor(
      () => {
        const t = focusedPaneTarget();
        return t && t.location === "Local" ? t : null;
      },
      10_000,
      "initial local PaneTarget ready",
    );

    // Open a real managed OMG SSH tab to isolated `omg-ssh-test`.
    await newRemoteTab(sessionId!, SSH_HOST);

    const target = await waitFor(
      () => {
        const t = focusedPaneTarget();
        if (t && typeof t.location === "object" && t.location.Ssh.host === SSH_HOST) {
          return t;
        }
        return null;
      },
      20_000,
      `managed SSH pane ready for ${SSH_HOST}`,
    );
    remoteTarget = target;
    remoteTabId = currentSession()?.active_tab ?? null;

    // Create an isolated disposable fixture tree on `omg-ssh-test` (never mutating ~/repos/demo-repo).
    const setupScript = `
set -eu
root=$(mktemp -d /tmp/omg-files-remote-verify.XXXXXX)
mkdir -p "$root/中文目录" "$root/space dir/sub" "$root/locked-dir" "$root/.hidden-dir"
printf 'two\\n' > "$root/file2.txt"
printf 'ten\\n' > "$root/file10.txt"
printf 'secret=1\\n' > "$root/.env"
printf 'hidden child\\n' > "$root/.hidden-dir/secret.txt"
printf 'quotes\\n' > "$root/it's \\"quoted\\" \\$HOME [1].txt"
printf 'newline\\n' > "$root/line1
line2.txt"
printf '中文内容\\n' > "$root/中文目录/说明 文档.md"
printf 'depth2\\n' > "$root/space dir/depth2-locate.ts"
printf 'depth3\\n' > "$root/space dir/sub/depth3-skip.ts"
ln -s "$root/space dir" "$root/sym-dir"
ln -s "$root/file2.txt" "$root/sym-file"
ln -s "$root/does-not-exist" "$root/sym-broken"
ln -s "$root/sym-loop" "$root/sym-loop"

git -C "$root" init -q -b main
git -C "$root" config user.email "verify@example.invalid"
git -C "$root" config user.name "OMG Verifier"
printf 'base\\n' > "$root/old-name.txt"
git -C "$root" add -- "file2.txt" "old-name.txt" "中文目录/说明 文档.md"
git -C "$root" commit -q -m "initial fixture"
printf 'modified\\n' >> "$root/file2.txt"
printf 'changed nested\\n' >> "$root/中文目录/说明 文档.md"
printf 'staged add\\n' > "$root/staged-added.ts"
git -C "$root" add -- "staged-added.ts"
git -C "$root" mv "old-name.txt" "renamed-file.txt"

chmod 000 "$root/locked-dir"
printf '%s' "$root"
`;

    const setupRes = await runPaneCommand(target, ["/bin/sh", "-c", setupScript], 15_000);
    expect(setupRes).not.toBeNull();
    if (setupRes!.code !== 0) {
      throw new Error(`setupScript failed (${setupRes!.code}): ${decodeUtf8(setupRes!.stderr)}`);
    }
    remoteFixtureDir = decodeUtf8(setupRes!.stdout).trim();
    expect(remoteFixtureDir.startsWith("/tmp/omg-files-remote-verify.")).toBe(true);
  }, 45_000);

  afterAll(async () => {
    try {
      if (remoteFixtureDir && remoteTabId != null) {
        await selectTab(remoteTabId);
        const t = await waitFor(
          () => {
            const cur = focusedPaneTarget();
            return cur && typeof cur.location === "object" && cur.location.Ssh.host === SSH_HOST
              ? cur
              : null;
          },
          5_000,
          "cleanup remote target",
        ).catch(() => null);
        if (t) {
          await runPaneCommand(
            t,
            [
              "/bin/sh",
              "-c",
              'chmod 700 "$1/locked-dir" 2>/dev/null || true; rm -rf -- "$1"',
              "cleanup",
              remoteFixtureDir,
            ],
            10_000,
          );
        }
      }
    } finally {
      await exitFixtureShell(remoteTarget, paneInfo, status());
      if (remoteTabId != null && currentSession()?.tabs.some(tab => tab.id === remoteTabId)) {
        await closeTab(remoteTabId).catch(() => {});
      }
    }
  }, 20_000);

  test("lists seeded remote repo ~/repos/demo-repo over real omgd SSH with Git badge M and batched RPCs", async () => {
    const target = await ensureFocusedRemoteTarget();
    let commandCalls = 0;
    const provider = createFilesProvider(async (t, argv, timeoutMs) => {
      commandCalls += 1;
      return runPaneCommand(t, argv, timeoutMs);
    });

    const repoDir = "/home/omgtest/repos/demo-repo";
    const listing = await provider.listDirectory(target, repoDir);
    expect(commandCalls).toBe(1);
    expect(listing).not.toBeNull();
    expect(listing!.error).toBeNull();

    const names = listing!.entries.map((e) => e.name);
    expect(names).toContain("README.md");
    expect(names).toContain("note.txt");

    const git = await provider.getGitStatus(target, repoDir);
    expect(commandCalls).toBe(2);
    expect(git).not.toBeNull();
    expect(git!.repoRoot).toBe(repoDir);
    expect(git!.files[`${repoDir}/note.txt`]?.kind).toBe("modified");
    expect(git!.files[`${repoDir}/note.txt`]?.badge).toBe("M");
  }, 25_000);

  test("handles CJK, spaces, quotes, newlines, symlinks (dir/file/broken/loop), EACCES, Git rollups & depth<=2 locate on real omg-ssh-test", async () => {
    const target = await ensureFocusedRemoteTarget();
    expect(remoteFixtureDir).not.toBeNull();
    const fixture = remoteFixtureDir!;

    const opened: Array<{ target: PaneTarget; path: string }> = [];
    const inserted: Array<{ target: PaneTarget; path: string }> = [];
    const clipboard: string[] = [];
    let rpcCount = 0;

    const nexAdapter = createNexFilesHostAdapter({
      onOpenFile: (t, p) => {
        opened.push({ target: t, path: p });
      },
      onInsertPath: (t, p) => {
        inserted.push({ target: t, path: p });
      },
    });
    const countingAdapter = {
      ...nexAdapter,
      runPaneCommand: async (t: PaneTarget, argv: string[], timeoutMs?: number) => {
        rpcCount += 1;
        return nexAdapter.runPaneCommand(t, argv, timeoutMs);
      },
      writeClipboard: (text: string) => {
        clipboard.push(text);
      },
    };

    const ctrl = createFilesController({
      adapter: countingAdapter,
      autoRefreshOnPaneEvents: false,
    });

    try {
      // Wait for initial home directory load, then navigate into disposable remote fixture.
      await waitFor(() => !ctrl.state().rootLoading && ctrl.state().rootPath != null, 15_000, "initial remote load");
      expect(ctrl.state().targetStatus.isRemote).toBe(true);
      expect(ctrl.state().targetStatus.hostLabel).toBe(SSH_HOST);

      const callsBeforeNav = rpcCount;
      await ctrl.navigateTo(fixture);
      // Exactly 2 batched RPCs: 1 directory listing + 1 Git status (zero per-file RPCs).
      expect(rpcCount - callsBeforeNav).toBe(2);
      expect(ctrl.state().rootError).toBeNull();

      const visibleNames = ctrl.rows().map((r) => r.entry?.name);
      // Hidden entries omitted by default.
      expect(visibleNames).not.toContain(".env");
      expect(visibleNames).not.toContain(".hidden-dir");

      // Folders (including dir symlink) before files; natural ordering file2 before file10.
      const idxSpaceDir = visibleNames.indexOf("space dir");
      const idxSymDir = visibleNames.indexOf("sym-dir");
      const idxCjkDir = visibleNames.indexOf("中文目录");
      const idxFile2 = visibleNames.indexOf("file2.txt");
      const idxFile10 = visibleNames.indexOf("file10.txt");
      expect(idxSpaceDir).toBeGreaterThanOrEqual(0);
      expect(idxSymDir).toBeGreaterThanOrEqual(0);
      expect(idxCjkDir).toBeGreaterThanOrEqual(0);
      expect(idxFile2).toBeGreaterThan(idxCjkDir);
      expect(idxFile10).toBeGreaterThan(idxFile2);

      // Special filenames preserved verbatim.
      const quotedName = `it's "quoted" $HOME [1].txt`;
      const newlineName = "line1\nline2.txt";
      expect(visibleNames).toContain(quotedName);
      expect(visibleNames).toContain(newlineName);

      // Symlink classifications (no infinite loop on sym-loop).
      const symDir = ctrl.getEntry(`${fixture}/sym-dir`)!;
      const symFile = ctrl.getEntry(`${fixture}/sym-file`)!;
      const symBroken = ctrl.getEntry(`${fixture}/sym-broken`)!;
      const symLoop = ctrl.getEntry(`${fixture}/sym-loop`)!;
      expect(symDir.isSymlink && symDir.isDirectory && symDir.symlinkTargetKind === "directory").toBe(true);
      expect(symFile.isSymlink && !symFile.isDirectory && symFile.symlinkTargetKind === "file").toBe(true);
      expect(symBroken.isSymlink && !symBroken.isDirectory && symBroken.symlinkTargetKind === "broken").toBe(true);
      expect(symLoop.isSymlink && !symLoop.isDirectory && symLoop.symlinkTargetKind === "broken").toBe(true);

      // Git statuses + directory rollup on real remote Git repo.
      const rows = ctrl.rows();
      const rowOf = (name: string) => rows.find((r) => r.entry?.name === name);
      expect(rowOf("file2.txt")?.gitStatus?.badge).toBe("M");
      expect(rowOf("staged-added.ts")?.gitStatus?.badge).toBe("A");
      expect(rowOf("renamed-file.txt")?.gitStatus?.badge).toBe("R");
      expect(rowOf("file10.txt")?.gitStatus?.badge).toBe("U");
      expect(rowOf("中文目录")?.gitRollup?.status).toBe("modified");
      expect(rowOf("中文目录")?.gitRollup?.badge).toBe("M");

      // Expand CJK directory (exact 1 RPC) and verify nested CJK file + Git status.
      const callsBeforeExpand = rpcCount;
      await ctrl.expand(`${fixture}/中文目录`);
      expect(rpcCount - callsBeforeExpand).toBe(1);
      const nestedCjkPath = `${fixture}/中文目录/说明 文档.md`;
      const nestedRow = ctrl.rows().find((r) => r.path === nestedCjkPath);
      expect(nestedRow?.entry?.name).toBe("说明 文档.md");
      expect(nestedRow?.gitStatus?.badge).toBe("M");

      // Expand permission-denied directory -> surfaces inline permission-denied error row.
      await ctrl.expand(`${fixture}/locked-dir`);
      const errRow = ctrl.rows().find((r) => r.rowKind === "error" && r.path === `${fixture}/locked-dir`);
      expect(errRow).toBeDefined();
      expect(errRow!.errorCode).toBe("permission-denied");

      // Toggle hidden files -> reveals .env & .hidden-dir without extra RPC.
      const callsBeforeHidden = rpcCount;
      ctrl.toggleShowHidden();
      expect(rpcCount).toBe(callsBeforeHidden);
      expect(ctrl.rows().map((r) => r.entry?.name)).toContain(".env");
      expect(ctrl.rows().map((r) => r.entry?.name)).toContain(".hidden-dir");

      // Bounded shallow locate (depth <= 2) finds depth-2 file and NEVER scans depth-3.
      await ctrl.locateShallow("depth");
      const located = ctrl.state().shallowLocate!;
      expect(located.error).toBeNull();
      expect(located.matches.map((m) => m.relativePath)).toEqual(["space dir/depth2-locate.ts"]);

      // Actions pass target + raw absolute path; copy & shell-quoting work for CJK/quotes/newlines.
      const quotedPath = `${fixture}/${quotedName}`;
      const newlinePath = `${fixture}/${newlineName}`;
      expect((await ctrl.openFile(quotedPath)).ok).toBe(true);
      expect(opened.at(-1)?.path).toBe(quotedPath);
      expect(opened.at(-1)?.target.location).toEqual(target.location);

      expect((await ctrl.copyPath(nestedCjkPath)).ok).toBe(true);
      expect((await ctrl.copyRelativePath(nestedCjkPath)).ok).toBe(true);
      expect((await ctrl.copyName(nestedCjkPath)).ok).toBe(true);
      expect(clipboard).toEqual([nestedCjkPath, "中文目录/说明 文档.md", "说明 文档.md"]);

      const ins = await ctrl.insertPath(newlinePath);
      expect(ins.ok).toBe(true);
      expect(inserted.at(-1)?.path).toBe(newlinePath);
      expect(ins.value).toBe(shellQuotePath(newlinePath));
      expect(ins.value!.includes("\n")).toBe(false);
    } finally {
      ctrl.dispose();
    }
  }, 30_000);

  test("pure POSIX /bin/sh fallback parses special filenames and symlinks on omg-ssh-test without python3", async () => {
    const target = await ensureFocusedRemoteTarget();
    const fixture = remoteFixtureDir!;

    // Force `command -v python3` to miss by shadowing python3 with a shell function returning 127
    // while keeping POSIX builtins (`[`, `printf`, `cd`, globbing).
    const posixProvider = createFilesProvider(async (t, argv, timeoutMs) => {
      if (argv[0] === "/bin/sh" && argv[1] === "-c" && argv[2] === LIST_DIR_SCRIPT) {
        const forcedPosix = `command() { if [ "$1" = "-v" ] && [ "$2" = "python3" ]; then return 1; fi; builtin command "$@"; }\n${LIST_DIR_SCRIPT}`;
        return runPaneCommand(t, ["/bin/sh", "-c", forcedPosix, ...argv.slice(3)], timeoutMs);
      }
      return runPaneCommand(t, argv, timeoutMs);
    });

    const listing = await posixProvider.listDirectory(target, fixture);
    expect(listing).not.toBeNull();
    expect(listing!.error).toBeNull();
    const byName = new Map(listing!.entries.map((e) => [e.name, e]));
    expect(byName.get("中文目录")?.isDirectory).toBe(true);
    expect(byName.get(`it's "quoted" $HOME [1].txt`)?.kind).toBe("file");
    expect(byName.get("line1\nline2.txt")?.kind).toBe("file");
    expect(byName.get("sym-dir")?.symlinkTargetKind).toBe("directory");
    expect(byName.get("sym-file")?.symlinkTargetKind).toBe("file");
    expect(byName.get("sym-broken")?.symlinkTargetKind).toBe("broken");
    expect(byName.get("sym-loop")?.symlinkTargetKind).toBe("broken");

    const denied = await posixProvider.listDirectory(target, `${fixture}/locked-dir`);
    expect(denied?.error?.code).toBe("permission-denied");
  }, 20_000);

  test("switching focus from real SSH pane to a local split cancels in-flight remote requests and isolates host trees", async () => {
    const sshTarget = await ensureFocusedRemoteTarget();
    const sshPaneId = sshTarget.pane;

    // Split with a Local shell beside the remote SSH pane in the same tab.
    await splitLocal(sshPaneId, "Right");
    const localSplitTarget = await waitFor(
      () => {
        const t = focusedPaneTarget();
        return t && t.location === "Local" && t.pane !== sshPaneId ? t : null;
      },
      12_000,
      "local split target ready",
    );

    // Focus back on SSH pane first.
    await focusPane(sshPaneId);
    const activeSsh = await waitFor(
      () => {
        const t = focusedPaneTarget();
        return t && t.pane === sshPaneId && typeof t.location === "object" ? t : null;
      },
      8_000,
      "SSH pane refocused",
    );

    // Launch a slow remote command on SSH pane, then immediately switch focus to the local pane.
    const inflight = runPaneCommand(activeSsh, ["/bin/sh", "-c", "sleep 2; echo STALE_SSH"], 5_000);
    await sleep(60);
    await focusPane(localSplitTarget.pane);
    await waitFor(
      () => {
        const t = focusedPaneTarget();
        return t && t.pane === localSplitTarget.pane && t.location === "Local" ? t : null;
      },
      8_000,
      "switched focus to local split",
    );

    // Protocol 9 executeTarget MUST return null for the stale remote command.
    expect(await inflight).toBeNull();

    // Controller following real Nex adapter switches cleanly between remote and local targets.
    const ctrl = createFilesController({
      adapter: createNexFilesHostAdapter(),
      autoRefreshOnPaneEvents: false,
    });
    try {
      await waitFor(() => !ctrl.state().rootLoading && ctrl.state().target?.location === "Local", 10_000, "local tree loaded");
      expect(ctrl.state().targetStatus.isRemote).toBe(false);

      await focusPane(sshPaneId);
      await waitFor(
        () =>
          !ctrl.state().rootLoading &&
          ctrl.state().targetStatus.isRemote &&
          ctrl.state().targetStatus.hostLabel === SSH_HOST,
        12_000,
        "switched controller to remote SSH tree",
      );
      expect(ctrl.state().rootPath).toBe("/home/omgtest");
    } finally {
      ctrl.dispose();
    }
  }, 30_000);

  test("simulated remote disconnect, transport error, and generation churn NEVER fall back to local files", async () => {
    const sshTarget = await ensureFocusedRemoteTarget();
    const localExistingPath = "/tmp";

    // Build a remote target pointing at `/tmp` (which ALSO exists on the local host!)
    // so any accidental local fallback would immediately leak local `/tmp` entries.
    const remoteAtTmp: PaneTarget = {
      ...sshTarget,
      cwd: localExistingPath,
      generation: "gen-remote-a",
    };

    let mode: "real" | "throw-transport" | "stale-null" = "real";
    let localLeakAttempts = 0;

    const adapter = createMockFilesHostAdapter({
      initialTarget: remoteAtTmp,
      async runPaneCommand(target, argv, timeoutMs): Promise<CommandResult | null> {
        if (target.location === "Local") {
          localLeakAttempts += 1;
          throw new Error("BUG: attempted local execution for remote target");
        }
        if (mode === "throw-transport") {
          throw new Error("SSH channel closed unexpectedly");
        }
        if (mode === "stale-null") {
          return null;
        }
        // Execute against real omg-ssh-test using the active live sshTarget.
        return runPaneCommand(sshTarget, argv, timeoutMs);
      },
    });

    const ctrl = createFilesController({ adapter, autoRefreshOnPaneEvents: false });
    try {
      await waitFor(() => !ctrl.state().rootLoading && ctrl.rows().length > 0, 12_000, "remote /tmp listed");
      expect(ctrl.state().targetStatus.isRemote).toBe(true);
      expect(ctrl.state().rootPath).toBe("/tmp");
      expect(localLeakAttempts).toBe(0);

      // 1) Simulate transport failure while remote target is active -> error state, ZERO local entries.
      mode = "throw-transport";
      await ctrl.navigateTo("/tmp");
      expect(ctrl.state().rootError?.code).toBe("transport-error");
      expect(ctrl.state().rootError?.message).toContain("SSH channel closed");
      expect(ctrl.rows()).toEqual([]);
      expect(localLeakAttempts).toBe(0);

      // 2) Simulate SSH disconnect / reconnecting transition -> tree cleared immediately, no local fallback.
      const disconnectedStatus: TargetStatus = {
        kind: "disconnected",
        target: null,
        isRemote: true,
        hostLabel: SSH_HOST,
        message: `Disconnected from ${SSH_HOST}. Local files are not shown.`,
      };
      adapter.setTargetStatus(disconnectedStatus);
      expect(ctrl.state().target).toBeNull();
      expect(ctrl.state().rootPath).toBeNull();
      expect(ctrl.state().targetStatus.kind).toBe("disconnected");
      expect(ctrl.state().targetStatus.isRemote).toBe(true);
      expect(ctrl.rows()).toEqual([]);

      // 3) Simulate generation change while an earlier request is in-flight -> old reply discarded.
      let releaseOld!: (val: CommandResult | null) => void;
      const slowAdapter = createMockFilesHostAdapter({
        initialTarget: { ...remoteAtTmp, generation: "gen-1" },
        runPaneCommand(target) {
          if (target.generation === "gen-1") {
            return new Promise<CommandResult | null>((resolve) => {
              releaseOld = resolve;
            });
          }
          return Promise.resolve({
            code: 0,
            stdout: Array.from(
              new TextEncoder().encode("OMG_FILES_V1\x00OK\x001:0\x00f:4\x00gen2-only.txt\x00\x00END\x00"),
            ),
            stderr: [],
          });
        },
      });
      const ctrl2 = createFilesController({ adapter: slowAdapter, autoRefreshOnPaneEvents: false });
      try {
        // Bump generation before gen-1 finishes.
        slowAdapter.setTarget({ ...remoteAtTmp, generation: "gen-2" });
        await waitFor(
          () => ctrl2.rows().some((r) => r.entry?.name === "gen2-only.txt"),
          5_000,
          "gen-2 loaded",
        );
        // Release stale gen-1 response with a bogus marker file; it must be dropped.
        releaseOld({
          code: 0,
          stdout: Array.from(
            new TextEncoder().encode("OMG_FILES_V1\x00OK\x001:0\x00f:4\x00stale-gen1.txt\x00\x00END\x00"),
          ),
          stderr: [],
        });
        await sleep(50);
        expect(ctrl2.rows().map((r) => r.entry?.name)).toEqual(["gen2-only.txt"]);
      } finally {
        ctrl2.dispose();
      }

      // 4) Verify resolveFilesTargetStatus classifies real SSH pane's disconnected/attention states properly.
      const liveSshPane = paneInfo(sshTarget.pane);
      expect(liveSshPane).toBeDefined();
      const simAttention = resolveFilesTargetStatus(
        null,
        { ...liveSshPane!, context: { ...liveSshPane!.context, state: "Attention" } },
        status(),
      );
      expect(simAttention.kind).toBe("attention");
      expect(simAttention.isRemote).toBe(true);
      expect(simAttention.hostLabel).toBe(SSH_HOST);
    } finally {
      ctrl.dispose();
    }
  }, 25_000);
});
