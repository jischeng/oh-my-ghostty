// Remote SSH integration & fail-closed safety tests for OMG 1.0's Code Viewer & Git Diff Viewer.
//
// Always runs deterministic SSH safety/error/stale tests (CI-safe everywhere).
// When executed inside OMG Cloud's isolated `omg-dev-ubuntu24` environment (where
// `homedir()` ends with `/omg-dev/home` and `omg-ssh-target` is provisioned) or
// when `OMG_SSH_E2E=1`, also runs full end-to-end tests over real `Nex` + `omgd`
// + OpenSSH against `omg-ssh-test` (creating & cleaning `/tmp/code-viewer-test-*`).

import { homedir } from "os";
import { expect, test } from "nsh/test";
import { Nex } from "nex-native";
import { exitFixtureShell } from "./ssh-fixture-shell";
import {
  createPaneViewerSource,
  loadFileBounded,
  loadGitDiff,
  type ViewerSource,
} from "../src/extensions/code-viewer";
import { repository } from "../src/extensions/git/repository";
import { executeTarget, resolveTarget, type PaneTarget } from "../src/nex/target";
import type { Model, PaneInfo, Status } from "../src/nex/types";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function isLiveSshEnv(): boolean {
  const envFlag = typeof process !== "undefined" ? process.env?.OMG_SSH_E2E : undefined;
  if (envFlag === "0") return false;
  if (envFlag === "1") return true;
  const home = homedir().replace(/\\/g, "/");
  return home.endsWith("/omg-dev/home");
}

function makeRemotePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    id: 42,
    cwd: "/srv/remote-app",
    name: null,
    title: "omgd",
    program: "omgd",
    pid: 9001,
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
      location: { Ssh: { host: "omg-ssh-test", session: "pty-remote-1" } },
      state: "Ready",
      generation: "gen-remote-1",
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Always-on deterministic SSH safety, fail-closed & stale-target tests
// ---------------------------------------------------------------------------

test("remote SSH failures never fall back to local filesystem even if the same path exists locally", async () => {
  // `/etc/hosts` exists on every POSIX machine, yet a failing remote source MUST NOT read it locally.
  const failingCases: { label: string; run: ViewerSource["run"]; expectedCode: string }[] = [
    {
      label: "transport error thrown",
      run: async () => {
        throw new Error("SSH command transport failed");
      },
      expectedCode: "remote_error",
    },
    {
      label: "relay offline exit 253",
      run: async () => ({
        code: 253,
        stdout: [],
        stderr: Array.from(encoder.encode("\x1eOMG-EXEC-UNSUPPORTED\x1f")),
      }),
      expectedCode: "remote_error",
    },
    {
      label: "output limit exit 252",
      run: async () => ({
        code: 252,
        stdout: [],
        stderr: Array.from(encoder.encode("\x1eOMG-EXEC-LIMIT\x1f")),
      }),
      expectedCode: "limit_exceeded",
    },
  ];

  for (const tc of failingCases) {
    let calls = 0;
    const source: ViewerSource = {
      id: `ssh:test:${tc.label}`,
      host: "omg-ssh-test",
      remote: true,
      cwd: "/tmp",
      async run(argv) {
        calls++;
        return tc.run(argv);
      },
    };
    const res = await loadFileBounded(source, "/etc/hosts");
    expect(res.ok).toBe(false);
    if (!res.ok && !res.stale) {
      expect(res.error.code).toBe(tc.expectedCode);
    } else {
      throw new Error(`Expected typed error for ${tc.label}, got ${JSON.stringify(res)}`);
    }
    expect(calls).toBe(1);
  }
});

test("stale remote target discards late in-flight responses when generation or focus changes", async () => {
  const status: Pick<Status, "state" | "generation"> = { state: "connected", generation: 1 };
  const initialPane = makeRemotePane();
  const targetA = resolveTarget(null, initialPane, status)!;
  let currentTarget: PaneTarget | null = targetA;

  let resolveLate!: (value: unknown) => void;
  const source: ViewerSource = {
    ...createPaneViewerSource(targetA),
    run(argv) {
      return executeTarget(
        targetA,
        argv,
        5000,
        () => currentTarget,
        () =>
          new Promise((resolve) => {
            resolveLate = resolve;
          }),
      );
    },
  };

  const pending = loadFileBounded(source, "/srv/remote-app/README.md");

  // Simulate remote pane cd / reconnect updating generation while command is in flight.
  currentTarget = resolveTarget(
    targetA,
    makeRemotePane({
      cwd: "/tmp",
      context: { ...initialPane.context, generation: "gen-remote-2" },
    }),
    status,
  );

  // Late reply arrives from old generation -> MUST be discarded as stale.
  resolveLate({ Executed: { code: 0, stdout: Array.from(encoder.encode("5\0hello")), stderr: [] } });
  const res = await pending;
  expect(res).toEqual({ ok: false, stale: true });
});

// ---------------------------------------------------------------------------
// 2. Real E2E SSH verification against isolated `omg-ssh-test` container
// ---------------------------------------------------------------------------

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val != null) return val;
    await sleep(60);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

test("real omg-ssh-test E2E: bounded chunked CJK read, special paths, binary/errors, git diff, and stale discard", async () => {
  if (!isLiveSshEnv()) {
    // CI / non-Cloud hosts have no isolated `omg-ssh-target` container; deterministic tests above cover protocol safety.
    return;
  }

  const modelAccessor = (await Nex.model()) as () => Model | null;
  const statusAccessor = (await Nex.status()) as () => Status | null;
  await Nex.connect();

  await waitFor(
    () => (statusAccessor()?.state === "connected" ? true : null),
    10_000,
    "Nex embedded server connected",
  );

  const created = (await Nex.request({
    CreateSession: { name: "ssh-code-viewer-e2e", cwd: "/tmp", command: ["/bin/sh"] },
  })) as { Session: [number, number, number] };
  const sessionId = created.Session[0];

  const remoteDir = `/tmp/code-viewer-test-${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  let remotePaneId: number | null = null;
  let fixture: PaneTarget | null = null;

  const execRaw = async (target: PaneTarget, argv: string[], timeoutMs = 10_000) => {
    const reply = (await Nex.request({
      ExecPane: {
        pane: target.pane,
        generation: target.generation,
        argv,
        timeout_ms: timeoutMs,
      },
    })) as { Executed: { code: number; stdout: number[]; stderr: number[] } };
    return reply.Executed;
  };

  try {
    const sshTab = (await Nex.request({
      NewSshTab: { session: sessionId, after: null, host: "omg-ssh-test" },
    })) as { Tab: [number, number] };
    remotePaneId = sshTab.Tab[1];

    const readyPane = await waitFor(
      () => {
        const m = modelAccessor();
        const p = m?.panes.find((x) => x.id === remotePaneId);
        return p && p.context.state === "Ready" && p.cwd ? p : null;
      },
      20_000,
      "omg-ssh-test pane Ready",
    );

    const status = statusAccessor()!;
    const target = resolveTarget(null, readyPane, status)!;
    expect(target.location).not.toBe("Local");
    fixture = target;

    // Build a ViewerSource wired directly to real `Nex.request({ ExecPane })`
    // guarded by the live target's generation.
    let activeTarget: PaneTarget | null = target;
    const liveSource: ViewerSource = {
      id: `live:ssh:omg-ssh-test:${target.pane}:${target.generation}`,
      host: "omg-ssh-test",
      remote: true,
      cwd: target.cwd,
      run(argv) {
        return executeTarget(target, argv, 10_000, () => activeTarget, (op) => Nex.request(op));
      },
    };

    // 1. Read real seeded repo files on omg-ssh-test (`~/repos/demo-repo`)
    const readmeRes = await loadFileBounded(liveSource, "/home/omgtest/repos/demo-repo/README.md");
    expect(readmeRes.ok).toBe(true);
    if (readmeRes.ok) {
      expect(readmeRes.file.remote).toBe(true);
      expect(readmeRes.file.host).toBe("omg-ssh-test");
      expect(readmeRes.file.content).toContain("Remote Demo Repo");
      expect(readmeRes.file.truncated).toBe(false);
    }

    const noteRes = await loadFileBounded(liveSource, "/home/omgtest/repos/demo-repo/note.txt");
    expect(noteRes.ok).toBe(true);
    if (noteRes.ok) {
      expect(noteRes.file.content).toContain("hello from remote");
      expect(noteRes.file.content).toContain("uncommitted remote change");
    }

    // 2. Seed disposable test fixtures in `/tmp/code-viewer-test-*` on omg-ssh-test
    const specialName = "dir with spaces/a'b=c $HOME 中文.ts";
    const seedScript = `
import os, pathlib
root = pathlib.Path(${JSON.stringify(remoteDir)})
(root / "dir with spaces").mkdir(parents=True, exist_ok=True)
(root / ${JSON.stringify(specialName)}).write_text("export const msg = '你好 SSH 🚀';\\n", encoding="utf-8")

# >1 MiB multi-chunk file with a 3-byte CJK character straddling byte 524288 (512 KiB)
chunk_boundary = 512 * 1024
prefix = b"a" * (chunk_boundary - 1)
bridge = "中🚀文".encode("utf-8") # 3 + 4 + 3 bytes starting at 524287 (splits across 524288!)
suffix = (b"\\nline_after_boundary=ok\\n") * 26000
(root / "big-cjk.txt").write_bytes(prefix + bridge + suffix)

# Binary PNG-like file with NUL bytes
(root / "sample.bin").write_bytes(b"\\x89PNG\\r\\n\\x1a\\n\\x00\\x00\\x00\\rIHDR\\x00\\x01\\x02\\x03")

# Unreadable permission-denied file
unreadable = root / "secret.txt"
unreadable.write_text("top-secret\\n", encoding="utf-8")
os.chmod(unreadable, 0o000)
`;
    const seeded = await execRaw(target, ["python3", "-c", seedScript]);
    expect(seeded.code).toBe(0);

    // 2a. Special path (spaces, single quote, '=', '$HOME', Unicode)
    const specialRes = await loadFileBounded(liveSource, `${remoteDir}/${specialName}`);
    expect(specialRes.ok).toBe(true);
    if (specialRes.ok) {
      expect(specialRes.file.content).toBe("export const msg = '你好 SSH 🚀';\n");
      expect(specialRes.file.language?.toLowerCase()).toBe("typescript");
    }

    // 2b. >1 MiB multi-chunk read with CJK/Emoji straddling exact 512 KiB chunk boundary
    const bigRes = await loadFileBounded(liveSource, `${remoteDir}/big-cjk.txt`, {
      chunkBytes: 512 * 1024,
      maxBytes: 2 * 1024 * 1024,
    });
    expect(bigRes.ok).toBe(true);
    if (bigRes.ok) {
      expect(bigRes.file.totalBytes).toBeGreaterThan(1024 * 1024);
      expect(bigRes.file.bytesLoaded).toBe(bigRes.file.totalBytes);
      expect(bigRes.file.truncated).toBe(false);
      expect(bigRes.file.encoding).toBe("utf-8");
      expect(bigRes.file.content).not.toContain("\uFFFD");
      expect(bigRes.file.content).toContain("aaa中🚀文\nline_after_boundary=ok");
    }

    // 2c. Binary file detection (without `file` command — missing on omg-ssh-target!)
    const binRes = await loadFileBounded(liveSource, `${remoteDir}/sample.bin`);
    expect(binRes.ok).toBe(false);
    if (!binRes.ok && !binRes.stale) {
      expect(binRes.error.code).toBe("binary");
    }

    // 2d. Missing file
    const missingRes = await loadFileBounded(liveSource, `${remoteDir}/does-not-exist.ts`);
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok && !missingRes.stale) {
      expect(missingRes.error.code).toBe("not_found");
    }

    // 2e. Permission denied (chmod 000)
    const permRes = await loadFileBounded(liveSource, `${remoteDir}/secret.txt`);
    expect(permRes.ok).toBe(false);
    if (!permRes.ok && !permRes.stale) {
      expect(permRes.error.code).toBe("permission_denied");
    }

    // 3. Real `loadGitDiff` on seeded remote repo `/home/omgtest/repos/demo-repo`
    const repoSource: ViewerSource = {
      id: `live:ssh:omg-ssh-test:demo-repo:${target.generation}`,
      host: "omg-ssh-test",
      remote: true,
      cwd: "/home/omgtest/repos/demo-repo",
      run(argv) {
        const wrapped =
          argv[0] === "git"
            ? ["git", "-C", "/home/omgtest/repos/demo-repo", ...argv.slice(1)]
            : argv;
        return executeTarget(target, wrapped, 10_000, () => activeTarget, (op) => Nex.request(op));
      },
    };
    const repo = await repository(repoSource.run).status();
    expect(repo.branch).toBe("main");
    const noteChange = repo.changes.find((c) => c.path === "note.txt")!;
    expect(noteChange).toBeDefined();

    const diffRes = await loadGitDiff(repoSource, repo, noteChange);
    expect(diffRes.ok).toBe(true);
    if (diffRes.ok) {
      if (diffRes.diff.kind === "patch") {
        expect(diffRes.diff.patch).toContain("+uncommitted remote change");
      } else if (diffRes.diff.kind === "texts") {
        expect(diffRes.diff.newText).toContain("uncommitted remote change");
      } else {
        throw new Error(`Unexpected empty diff for modified note.txt: ${JSON.stringify(diffRes.diff)}`);
      }
    }

    // Verify real remote same-path repo reports `omg-ssh-target`, not local host
    const hostTxt = await loadFileBounded(liveSource, "/tmp/omg-same-path-test/host.txt");
    expect(hostTxt.ok).toBe(true);
    if (hostTxt.ok) {
      expect(hostTxt.file.content.trim()).toBe("remote-host-marker=omg-ssh-target");
    }

    // 4. Stale/late response discard when pane changes cwd/generation mid-flight
    const oldGeneration = target.generation;
    Nex.sendText(remotePaneId, "cd /tmp\r");
    const movedPane = await waitFor(
      () => {
        const m = modelAccessor();
        const p = m?.panes.find((x) => x.id === remotePaneId);
        return p && p.context.generation !== oldGeneration ? p : null;
      },
      10_000,
      "remote pane generation change after cd /tmp",
    );
    expect(movedPane.context.generation).not.toBe(oldGeneration);
    // Server itself rejects the old generation even if called directly!
    await expect(
      Nex.request({
        ExecPane: {
          pane: target.pane,
          generation: oldGeneration,
          argv: ["pwd"],
          timeout_ms: 5000,
        },
      }),
    ).rejects.toThrow();

    // Update activeTarget to null -> client-side executeTarget also returns stale immediately
    activeTarget = null;
    const staleRes = await loadFileBounded(liveSource, "/home/omgtest/repos/demo-repo/note.txt");
    expect(staleRes).toEqual({ ok: false, stale: true });
    expect(decoder.decode(encoder.encode("ok"))).toBe("ok");
  } finally {
    // Always clean up `/tmp/code-viewer-test-*` on omg-ssh-test and close the disposable session.
    try {
      const m = modelAccessor();
      const p = remotePaneId != null ? m?.panes.find((x) => x.id === remotePaneId) : undefined;
      if (p && p.context.state === "Ready") {
        await Nex.request({
          ExecPane: {
            pane: p.id,
            generation: p.context.generation,
            argv: [
              "sh",
              "-c",
              'chmod -R u+rwx "$1" 2>/dev/null || true; rm -rf -- "$1"',
              "_",
              remoteDir,
            ],
            timeout_ms: 5000,
          },
        });
      }
    } catch {
      // Ignore cleanup errors if pane already closed.
    }
    await exitFixtureShell(fixture, id => modelAccessor()?.panes.find(p => p.id === id), statusAccessor());
    try {
      await Nex.request({ CloseSession: { session: sessionId } });
    } catch {
      // Ignore close errors on teardown.
    }
  }
}, 90_000);
