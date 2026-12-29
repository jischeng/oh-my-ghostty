// Thorough unit tests for `src/extensions/code-viewer/source.ts`:
// target-scoped ViewerSource identity, bounded POSIX chunked file reads,
// special paths, binary/FIFO/permission errors, UTF-8 multibyte boundary splitting,
// Load More continuation, zero remote->local fallback, stale/abort guards, and loadGitDiff.

import { expect, test } from "nsh/test";
import type { Change, Commit, Repository } from "../src/extensions/git/repository";
import type { PaneTarget } from "../src/nex/target";
import {
  createPaneViewerSource,
  loadFileBounded,
  loadGitDiff,
  normalizeViewerSource,
  resolveViewerSource,
} from "../src/extensions/code-viewer/source";
import {
  DEFAULT_CHUNK_BYTES,
  type LoadedFile,
  type ViewerSource,
} from "../src/extensions/code-viewer/types";

const enc = new TextEncoder();

function toBytes(text: string): number[] {
  return Array.from(enc.encode(text));
}

type FakeEntry =
  | { kind: "file"; bytes: Uint8Array; readable?: boolean }
  | { kind: "dir" }
  | { kind: "fifo" };

/**
 * Simulates the POSIX `sh -c` probe/read & chunk-read commands against an in-memory FS,
 * asserting that file paths are NEVER shell-interpolated into `argv[2]` and always passed as `$1`.
 */
function createVirtualFsSource(
  entries: Record<string, FakeEntry>,
  opts: { host?: string; remote?: boolean; cwd?: string } = {},
): { source: ViewerSource; calls: string[][] } {
  const calls: string[][] = [];
  const source = normalizeViewerSource({
    host: opts.host ?? "Local",
    remote: opts.remote ?? false,
    cwd: opts.cwd ?? "/work",
    run: async (argv) => {
      calls.push(argv);
      expect(argv[0]).toBe("sh");
      expect(argv[1]).toBe("-c");
      const script = argv[2] ?? "";
      const path = argv[4] ?? "";

      const entry = entries[path];
      if (!entry) return { code: 2, stdout: [], stderr: [] };
      if (entry.kind === "dir") return { code: 3, stdout: [], stderr: [] };
      if (entry.kind === "fifo") return { code: 5, stdout: [], stderr: [] };
      if (entry.readable === false) return { code: 4, stdout: [], stderr: [] };

      if (script.includes("wc -c")) {
        const countBlocks = Number(argv[5]);
        const blockSize = Number(argv[6]);
        const maxLen = countBlocks * blockSize;
        const slice = entry.bytes.subarray(0, Math.min(entry.bytes.length, maxLen));
        const header = enc.encode(`${entry.bytes.length}\0`);
        const out = new Uint8Array(header.length + slice.length);
        out.set(header, 0);
        out.set(slice, header.length);
        return { code: 0, stdout: Array.from(out), stderr: [] };
      }

      if (script.includes("skip=")) {
        const skipBlocks = Number(argv[5]);
        const blockSize = Number(argv[6]);
        const countBlocks = Number(argv[7]);
        const start = skipBlocks * blockSize;
        const end = Math.min(entry.bytes.length, start + countBlocks * blockSize);
        const slice = start < entry.bytes.length ? entry.bytes.subarray(start, end) : new Uint8Array(0);
        return { code: 0, stdout: Array.from(slice), stderr: [] };
      }

      return { code: 1, stdout: [], stderr: toBytes("unexpected script") };
    },
  });
  return { source, calls };
}

// ---------------------------------------------------------------------------
// 1. ViewerSource identity & resolution
// ---------------------------------------------------------------------------

test("createPaneViewerSource produces distinct stable ids across location, cwd, pane, and generations", () => {
  const local: PaneTarget = {
    pane: 1,
    location: "Local",
    cwd: "/srv/app",
    generation: "g1",
    serverGeneration: 1,
  };
  const remoteA: PaneTarget = {
    pane: 1,
    location: { Ssh: { host: "dev@box", session: "s1" } },
    cwd: "/srv/app",
    generation: "g1",
    serverGeneration: 1,
  };
  const remoteB: PaneTarget = {
    ...remoteA,
    location: { Ssh: { host: "dev@box", session: "s2" } },
  };
  const localGen2: PaneTarget = { ...local, generation: "g2" };
  const localSrv2: PaneTarget = { ...local, serverGeneration: 2 };

  const sLocal = createPaneViewerSource(local);
  const sRemoteA = createPaneViewerSource(remoteA);
  const sRemoteB = createPaneViewerSource(remoteB);

  expect(sLocal.remote).toBe(false);
  expect(sLocal.host).toBe("Local");
  expect(sRemoteA.remote).toBe(true);
  expect(sRemoteA.host).toBe("dev@box");

  // Same target -> identical id
  expect(createPaneViewerSource({ ...local }).id).toBe(sLocal.id);
  // Every identity dimension produces a distinct id
  expect(sLocal.id).not.toBe(sRemoteA.id);
  expect(sRemoteA.id).not.toBe(sRemoteB.id);
  expect(sLocal.id).not.toBe(createPaneViewerSource(localGen2).id);
  expect(sLocal.id).not.toBe(createPaneViewerSource(localSrv2).id);

  // resolveViewerSource prefers live target over fallback source
  const fallback = normalizeViewerSource({
    host: "fallback",
    remote: false,
    cwd: "/tmp",
    run: async () => null,
  });
  expect(resolveViewerSource(remoteA, fallback)?.id).toBe(sRemoteA.id);
  expect(resolveViewerSource(null, fallback)?.id).toBe(fallback.id);
  expect(resolveViewerSource(null, null)).toBe(null);
});

// ---------------------------------------------------------------------------
// 2. loadFileBounded: special paths, file types, binary detection
// ---------------------------------------------------------------------------

test("loadFileBounded safely handles special paths, missing files, directories, FIFOs, and permissions", async () => {
  const specialPaths = [
    "dir/file with spaces.ts",
    "dir/it's \"quoted\".rs",
    "dir/$HOME `whoami` $(id).sh",
    "-leading-dash.py",
    "key=value=file.toml",
    "dir/line1\nline2.md",
    "dir/中文_🚀_文件.tsx",
  ];
  const entries: Record<string, FakeEntry> = {
    "some-dir": { kind: "dir" },
    "named-pipe": { kind: "fifo" },
    "secret.key": { kind: "file", bytes: enc.encode("secret"), readable: false },
    "empty.ts": { kind: "file", bytes: new Uint8Array(0) },
    "image.bin": { kind: "file", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]) },
  };
  for (const p of specialPaths) {
    entries[p] = { kind: "file", bytes: enc.encode(`content:${p}\n`) };
  }

  const { source, calls } = createVirtualFsSource(entries);

  for (const p of specialPaths) {
    const res = await loadFileBounded(source, p);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.file.content).toBe(`content:${p}\n`);
      expect(res.file.lineCount).toBe(p.includes("\n") ? 2 : 1);
      expect(res.file.truncated).toBe(false);
    }
    const lastCall = calls[calls.length - 1]!;
    // Path must be passed as positional arg $1, never concatenated into the sh -c script.
    expect(lastCall[4]).toBe(p);
    expect(lastCall[2]!.includes(p)).toBe(false);
  }

  // Single-RTT fast path: small file requires exactly 1 exec call
  calls.length = 0;
  const emptyRes = await loadFileBounded(source, "empty.ts");
  expect(calls.length).toBe(1);
  expect(emptyRes.ok).toBe(true);
  if (emptyRes.ok) {
    expect(emptyRes.file.content).toBe("");
    expect(emptyRes.file.totalBytes).toBe(0);
    expect(emptyRes.file.lineCount).toBe(0);
    expect(emptyRes.file.language).toBe("TypeScript");
  }

  const missing = await loadFileBounded(source, "does-not-exist.ts");
  expect(missing.ok).toBe(false);
  if (!missing.ok && !missing.stale) expect(missing.error.code).toBe("not_found");

  const dir = await loadFileBounded(source, "some-dir");
  expect(dir.ok).toBe(false);
  if (!dir.ok && !dir.stale) expect(dir.error.code).toBe("is_directory");

  const fifo = await loadFileBounded(source, "named-pipe");
  expect(fifo.ok).toBe(false);
  if (!fifo.ok && !fifo.stale) expect(fifo.error.code).toBe("not_regular");

  const denied = await loadFileBounded(source, "secret.key");
  expect(denied.ok).toBe(false);
  if (!denied.ok && !denied.stale) expect(denied.error.code).toBe("permission_denied");

  const bin = await loadFileBounded(source, "image.bin");
  expect(bin.ok).toBe(false);
  if (!bin.ok && !bin.stale) {
    expect(bin.error.code).toBe("binary");
    expect(bin.error.totalBytes).toBe(7);
  }
});

// ---------------------------------------------------------------------------
// 3. Multi-chunk 512 KiB boundary UTF-8 splitting & Load More continuation
// ---------------------------------------------------------------------------

test("loadFileBounded decodes CJK & Emoji split right across the 512 KiB chunk boundary with zero corruption", async () => {
  // Place 3-byte CJK "中" (E4 B8 AD) spanning bytes 524,287..524,289 (right across 512 KiB!)
  // and 4-byte Emoji "🚀" (F0 9F 9A 80) spanning bytes 1,048,574..1,048,577 (right across 1 MiB!).
  const prefix1 = "a".repeat(DEFAULT_CHUNK_BYTES - 1); // 524,287 bytes
  const cjk = "中"; // 3 bytes -> ends at 524,290
  const padToSecondBoundary = "b".repeat(DEFAULT_CHUNK_BYTES - 4); // +524,284 = 1,048,574 bytes
  const emoji = "🚀"; // 4 bytes -> bytes 1,048,574..1,048,577 (split 2+2 across 1,048,576!)
  const suffix = "\n最后一行 🎉\n";
  const fullText = prefix1 + cjk + padToSecondBoundary + emoji + suffix;
  const rawBytes = enc.encode(fullText);

  const { source, calls } = createVirtualFsSource({ "big-utf8.ts": { kind: "file", bytes: rawBytes } });
  const progressSnapshots: LoadedFile[] = [];

  const res = await loadFileBounded(source, "big-utf8.ts", {
    onProgress: (p) => progressSnapshots.push(p),
  });

  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.file.content).toBe(fullText);
    expect(res.file.content.includes("\uFFFD")).toBe(false);
    expect(res.file.encoding).toBe("utf-8");
    expect(res.file.bytesLoaded).toBe(rawBytes.length);
    expect(res.file.totalBytes).toBe(rawBytes.length);
    expect(res.file.truncated).toBe(false);
    expect(res.file.lineCount).toBe(2);
    expect(res.file.maxLineLength).toBe(
      prefix1.length + cjk.length + padToSecondBoundary.length + emoji.length,
    );
  }
  expect(calls.length).toBe(3); // 3 bounded 512 KiB reads
  expect(progressSnapshots.length).toBe(2);
  // First progress snapshot must NOT contain replacement char at the split CJK boundary
  expect(progressSnapshots[0]!.content.includes("\uFFFD")).toBe(false);
  expect(progressSnapshots[0]!.bytesLoaded).toBe(DEFAULT_CHUNK_BYTES - 1);
});

test("loadFileBounded truncates cleanly at maxBytes and resumes seamlessly via Load More without UTF-8 loss", async () => {
  // Truncate right in the middle of a 3-byte CJK char ("中") and resume with `existing`.
  const fullText = "012345678中abcdefghij🚀tail\nline2\n";
  const rawBytes = enc.encode(fullText);
  const { source } = createVirtualFsSource({ "notes.md": { kind: "file", bytes: rawBytes } });

  // Byte 9..11 is "中"; maxBytes=10 lands inside "中" -> holds back byte 9 cleanly.
  const first = await loadFileBounded(source, "notes.md", { maxBytes: 10, chunkBytes: 10 });
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  expect(first.file.truncated).toBe(true);
  expect(first.file.content).toBe("012345678");
  expect(first.file.bytesLoaded).toBe(9);
  expect(first.file.totalBytes).toBe(rawBytes.length);
  expect(first.file.encoding).toBe("utf-8");

  // Load More to byte 24 (inside "🚀" at bytes 22..25)
  const second = await loadFileBounded(source, "notes.md", {
    maxBytes: 24,
    chunkBytes: 10,
    existing: first.file,
  });
  expect(second.ok).toBe(true);
  if (!second.ok) return;
  expect(second.file.truncated).toBe(true);
  expect(second.file.content).toBe("012345678中abcdefghij");
  expect(second.file.bytesLoaded).toBe(22);
  expect(second.file.encoding).toBe("utf-8");

  // Load More to EOF
  const final = await loadFileBounded(source, "notes.md", {
    maxBytes: 1024,
    chunkBytes: 10,
    existing: second.file,
  });
  expect(final.ok).toBe(true);
  if (!final.ok) return;
  expect(final.file.truncated).toBe(false);
  expect(final.file.content).toBe(fullText);
  expect(final.file.bytesLoaded).toBe(rawBytes.length);
  expect(final.file.lineCount).toBe(2);
  expect(final.file.encoding).toBe("utf-8");
});

test("loadFileBounded flags genuine invalid UTF-8 as utf-8-lossy without treating it as binary", async () => {
  // Latin-1 'é' (0xE9) in plain ASCII text: no NUL, no control bytes -> utf-8-lossy text.
  const bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  const { source } = createVirtualFsSource({ "latin1.txt": { kind: "file", bytes } });
  const res = await loadFileBounded(source, "latin1.txt");
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.file.encoding).toBe("utf-8-lossy");
    expect(res.file.content).toBe("caf\uFFFD\n");
  }
});

// ---------------------------------------------------------------------------
// 4. Remote SSH error mapping (zero local fallback) & stale/abort guards
// ---------------------------------------------------------------------------

test("loadFileBounded maps remote SSH errors (252/253/255 & thrown) with host context and ZERO local fallback", async () => {
  const cases: {
    label: string;
    run: ViewerSource["run"];
    expectedCode: string;
    expectHost: boolean;
  }[] = [
    {
      label: "exit 252 limit",
      run: async () => ({
        code: 252,
        stdout: [],
        stderr: toBytes("\x1eOMG-EXEC-LIMIT\x1f"),
      }),
      expectedCode: "limit_exceeded",
      expectHost: true,
    },
    {
      label: "exit 253 relay offline",
      run: async () => ({
        code: 253,
        stdout: [],
        stderr: toBytes("\x1eOMG-EXEC-UNSUPPORTED\x1f"),
      }),
      expectedCode: "remote_error",
      expectHost: true,
    },
    {
      label: "exit 255 transport",
      run: async () => ({
        code: 255,
        stdout: [],
        stderr: toBytes("ssh: connect to host prod-gpu failed\x1eOMG-EXEC-TRANSPORT\x1f"),
      }),
      expectedCode: "remote_error",
      expectHost: true,
    },
    {
      label: "thrown transport error",
      run: async () => {
        throw new Error("SSH command transport failed");
      },
      expectedCode: "remote_error",
      expectHost: true,
    },
    {
      label: "thrown timeout error",
      run: async () => {
        throw new Error("Pane command timed out");
      },
      expectedCode: "timeout",
      expectHost: true,
    },
  ];

  for (const c of cases) {
    const src = normalizeViewerSource({
      host: "prod-gpu",
      remote: true,
      cwd: "/etc",
      run: c.run,
    });
    // `/etc/hosts` exists on the local machine; remote failure MUST NOT read it locally!
    const res = await loadFileBounded(src, "/etc/hosts");
    expect(res.ok).toBe(false);
    if (!res.ok && !res.stale) {
      expect(res.error.code).toBe(c.expectedCode);
      if (c.expectHost) expect(res.error.message).toContain("prod-gpu");
    }
  }
});

test("loadFileBounded discards stale null responses and honours isStale & AbortSignal mid-stream", async () => {
  const nullSrc = normalizeViewerSource({
    host: "remote-a",
    remote: true,
    cwd: "/srv",
    run: async () => null,
  });
  const nullRes = await loadFileBounded(nullSrc, "/etc/hosts");
  expect(nullRes).toEqual({ ok: false, stale: true });

  // Stale thrown error string from Rex server
  const staleThrowSrc = normalizeViewerSource({
    host: "remote-a",
    remote: true,
    cwd: "/srv",
    run: async () => {
      throw new Error("Pane closed or its connection or directory changed");
    },
  });
  expect(await loadFileBounded(staleThrowSrc, "/srv/a.ts")).toEqual({ ok: false, stale: true });

  // Mid-stream stale invalidation stops after chunk 1
  const big = enc.encode("x".repeat(2048));
  const { source, calls } = createVirtualFsSource({ "a.ts": { kind: "file", bytes: big } });
  let stale = false;
  const staleRes = await loadFileBounded(source, "a.ts", {
    chunkBytes: 512,
    isStale: () => stale,
    onProgress: () => {
      stale = true;
    },
  });
  expect(staleRes).toEqual({ ok: false, stale: true });
  expect(calls.length).toBe(1);

  // AbortSignal cancellation
  const ac = new AbortController();
  ac.abort();
  const abortedRes = await loadFileBounded(source, "a.ts", { signal: ac.signal });
  expect(abortedRes.ok).toBe(false);
  if (!abortedRes.ok && !abortedRes.stale) {
    expect(abortedRes.error.code).toBe("aborted");
  }
});

// ---------------------------------------------------------------------------
// 5. loadGitDiff: Change, Commit, fullContext, >1 MiB --numstat fallback
// ---------------------------------------------------------------------------

const DEMO_REPO: Repository = {
  root: "/srv/demo",
  branch: "main",
  oid: "1111111111111111111111111111111111111111",
  changes: [],
};

const DEMO_COMMIT: Commit = {
  id: "2222222222222222222222222222222222222222",
  author: "Alice",
  date: "2026-12-29",
  subject: "Refactor code viewer",
};

test("loadGitDiff handles staged, unstaged, untracked, nested repo, deleted, renamed, binary, and commit diffs", async () => {
  const seenArgvs: string[][] = [];
  const source = normalizeViewerSource({
    host: "omg-ssh-test",
    remote: true,
    cwd: DEMO_REPO.root,
    run: async (argv) => {
      seenArgvs.push(argv);
      const joined = argv.join(" ");
      if (joined.includes("diff --no-index")) {
        return {
          code: 1,
          stdout: toBytes(
            "diff --git a/dev/null b/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,1 @@\n+export const n = 1;\n",
          ),
          stderr: [],
        };
      }
      if (joined.includes("--cached") && joined.includes("renamed.ts")) {
        return {
          code: 0,
          stdout: toBytes(
            "diff --git a/old.ts b/renamed.ts\nsimilarity index 100%\nrename from old.ts\nrename to renamed.ts\n",
          ),
          stderr: [],
        };
      }
      if (joined.includes("logo.png")) {
        return {
          code: 0,
          stdout: toBytes(
            "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n",
          ),
          stderr: [],
        };
      }
      if (joined.includes("deleted.ts")) {
        return {
          code: 0,
          stdout: toBytes(
            "diff --git a/deleted.ts b/deleted.ts\ndeleted file mode 100644\n--- a/deleted.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-old\n",
          ),
          stderr: [],
        };
      }
      if (joined.includes("show") && joined.includes(DEMO_COMMIT.id)) {
        return {
          code: 0,
          stdout: toBytes(
            "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n",
          ),
          stderr: [],
        };
      }
      return {
        code: 0,
        stdout: toBytes(
          "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n",
        ),
        stderr: [],
      };
    },
  });

  // Working change
  const working: Change = { id: "w:1", area: "working", status: "M", path: "src/app.ts" };
  const wRes = await loadGitDiff(source, DEMO_REPO, working);
  expect(wRes.ok).toBe(true);
  if (wRes.ok && wRes.diff.kind === "patch") {
    expect(wRes.diff.summary.added).toBe(1);
    expect(wRes.diff.summary.deleted).toBe(1);
    expect(wRes.diff.language).toBe("TypeScript");
    expect(wRes.diff.remote).toBe(true);
  }

  // Staged rename
  const stagedRename: Change = {
    id: "s:r",
    area: "staged",
    status: "R",
    path: "renamed.ts",
    from: "old.ts",
  };
  const rRes = await loadGitDiff(source, DEMO_REPO, stagedRename);
  expect(rRes.ok).toBe(true);
  if (rRes.ok && rRes.diff.kind === "patch") {
    expect(rRes.diff.summary.metadataOnly).toBe(true);
    expect(rRes.diff.oldPath).toBe("old.ts");
  }
  expect(seenArgvs.at(-1)!.includes("--cached")).toBe(true);

  // Untracked file (exit code 1 allowed!)
  const untracked: Change = { id: "u:1", area: "untracked", status: "?", path: "new.ts" };
  const uRes = await loadGitDiff(source, DEMO_REPO, untracked);
  expect(uRes.ok).toBe(true);
  if (uRes.ok && uRes.diff.kind === "patch") {
    expect(uRes.diff.summary.files[0]?.status).toBe("added");
  }

  // Untracked nested repo -> never traverses
  const nested: Change = {
    id: "u:sub",
    area: "untracked",
    status: "?",
    path: "vendor/subrepo",
    directory: true,
  };
  const nRes = await loadGitDiff(source, DEMO_REPO, nested);
  expect(nRes.ok).toBe(true);
  if (nRes.ok) {
    expect(nRes.diff.kind).toBe("empty");
    if (nRes.diff.kind === "empty") expect(nRes.diff.reason).toBe("nested_repo");
  }

  // Deleted file
  const del: Change = { id: "w:d", area: "working", status: "D", path: "deleted.ts" };
  const dRes = await loadGitDiff(source, DEMO_REPO, del);
  expect(dRes.ok).toBe(true);
  if (dRes.ok && dRes.diff.kind === "patch") {
    expect(dRes.diff.summary.files[0]?.status).toBe("deleted");
  }

  // Binary file
  const binChange: Change = { id: "w:b", area: "working", status: "M", path: "logo.png" };
  const bRes = await loadGitDiff(source, DEMO_REPO, binChange);
  expect(bRes.ok).toBe(true);
  if (bRes.ok && bRes.diff.kind === "empty") {
    expect(bRes.diff.reason).toBe("binary");
  }

  // Commit with selectedPath
  const cRes = await loadGitDiff(source, DEMO_REPO, DEMO_COMMIT, { selectedPath: "src/a.ts" });
  expect(cRes.ok).toBe(true);
  expect(seenArgvs.at(-1)!.includes("--patch")).toBe(true);
  expect(seenArgvs.at(-1)!.includes("--find-renames")).toBe(true);
  expect(seenArgvs.at(-1)!.at(-1)).toBe("src/a.ts");
});

test("loadGitDiff fullContext fetches old blob via git show and new working file via loadFileBounded", async () => {
  const oldContent = "line 1\nline 2 old\nline 3\n";
  const newContent = "line 1\nline 2 new\nline 3\n";
  const newBytes = enc.encode(newContent);

  const source = normalizeViewerSource({
    host: "Local",
    remote: false,
    cwd: DEMO_REPO.root,
    run: async (argv) => {
      if (argv[0] === "sh") {
        // loadFileBounded reading `/srv/demo/src/app.ts`
        expect(argv[4]).toBe("/srv/demo/src/app.ts");
        const header = enc.encode(`${newBytes.length}\0`);
        const out = new Uint8Array(header.length + newBytes.length);
        out.set(header, 0);
        out.set(newBytes, header.length);
        return { code: 0, stdout: Array.from(out), stderr: [] };
      }
      if (argv.includes("cat-file") && argv.includes("-s")) {
        return { code: 0, stdout: toBytes(`${enc.encode(oldContent).length}\n`), stderr: [] };
      }
      if (argv.includes("show") && argv.includes(":0:src/app.ts")) {
        return { code: 0, stdout: toBytes(oldContent), stderr: [] };
      }
      return { code: 1, stdout: [], stderr: toBytes("unexpected") };
    },
  });

  const change: Change = { id: "w:fc", area: "working", status: "M", path: "src/app.ts" };
  const res = await loadGitDiff(source, DEMO_REPO, change, { fullContext: true });
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.diff.kind).toBe("texts");
    if (res.diff.kind === "texts") {
      expect(res.diff.oldText).toBe(oldContent);
      expect(res.diff.newText).toBe(newContent);
      expect(res.diff.language).toBe("TypeScript");
      expect(res.diff.status).toBe("modified");
    }
  }
});

test("loadGitDiff automatically falls back to --numstat -z file list when diff exceeds 1 MiB limit", async () => {
  const numstatRaw =
    "120\t45\tsrc/large.ts\0" +
    "-\t-\tassets/huge.bin\0" +
    "5\t2\t\0src/old name.ts\0src/new name.ts\0";

  const source = normalizeViewerSource({
    host: "build-srv",
    remote: true,
    cwd: DEMO_REPO.root,
    run: async (argv) => {
      if (argv.includes("--numstat")) {
        return { code: 0, stdout: toBytes(numstatRaw), stderr: [] };
      }
      // Simulate ExecPane 1 MiB cap exceeded
      return {
        code: 252,
        stdout: [],
        stderr: toBytes("\x1eOMG-EXEC-LIMIT\x1f"),
      };
    },
  });

  const res = await loadGitDiff(source, DEMO_REPO, DEMO_COMMIT);
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.diff.kind).toBe("empty");
    if (res.diff.kind === "empty") {
      expect(res.diff.reason).toBe("oversized");
      expect(res.diff.oversizedFiles).toEqual([
        {
          path: "src/large.ts",
          status: "modified",
          added: 120,
          deleted: 45,
          binary: false,
          hunks: 0,
          statOnly: true,
        },
        {
          path: "assets/huge.bin",
          status: "modified",
          added: 0,
          deleted: 0,
          binary: true,
          hunks: 0,
          statOnly: true,
        },
        {
          path: "src/new name.ts",
          oldPath: "src/old name.ts",
          status: "renamed",
          added: 5,
          deleted: 2,
          binary: false,
          hunks: 0,
          statOnly: true,
        },
      ]);
    }
  }
});

test("loadGitDiff never falls back to local on remote errors and discards stale responses", async () => {
  const failing = normalizeViewerSource({
    host: "remote-box",
    remote: true,
    cwd: DEMO_REPO.root,
    run: async () => {
      throw new Error("SSH command transport failed");
    },
  });
  const errRes = await loadGitDiff(failing, DEMO_REPO, DEMO_COMMIT);
  expect(errRes.ok).toBe(false);
  if (!errRes.ok && !errRes.stale) {
    expect(errRes.error.code).toBe("remote_error");
    expect(errRes.error.message).toContain("remote-box");
  }

  const stale = normalizeViewerSource({
    host: "remote-box",
    remote: true,
    cwd: DEMO_REPO.root,
    run: async () => null,
  });
  expect(await loadGitDiff(stale, DEMO_REPO, DEMO_COMMIT)).toEqual({ ok: false, stale: true });

  // Path traversal rejected before running any command
  let ran = false;
  const guard = normalizeViewerSource({
    host: "Local",
    remote: false,
    cwd: DEMO_REPO.root,
    run: async () => {
      ran = true;
      return null;
    },
  });
  const badPathRes = await loadGitDiff(guard, DEMO_REPO, {
    id: "bad",
    area: "working",
    status: "M",
    path: "../etc/passwd",
  });
  expect(ran).toBe(false);
  expect(badPathRes.ok).toBe(false);
});
