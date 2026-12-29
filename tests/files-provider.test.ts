// Unit tests for batched directory listing parser, batched Git status parser
// (with directory rollups), bounded shallow locate parser, and provider
// command-building, clamping, and remote-safety semantics.

import { describe, expect, test } from "nsh/test";
import {
  classifyTransportError,
  createFilesProvider,
  GIT_STATUS_SCRIPT,
  LIST_DIR_SCRIPT,
  parseBatchedGitStatus,
  parseDirectoryListing,
  parseShallowLocate,
  resolveDirectoryGitRollup,
  resolveEntryGitStatus,
  SHALLOW_LOCATE_SCRIPT,
} from "../src/extensions/files/provider";
import type { CommandResult, PaneTarget } from "../src/extensions/files/types";

const encode = (s: string): number[] => Array.from(new TextEncoder().encode(s));

const LOCAL_TARGET: PaneTarget = {
  pane: 1,
  location: "Local",
  cwd: "/workspace",
  generation: "gen-local-1",
  serverGeneration: 1,
};

const REMOTE_TARGET: PaneTarget = {
  pane: 2,
  location: { Ssh: { host: "omg-ssh-test", session: "pty-remote-1" } },
  cwd: "/home/omgtest/repo",
  generation: "gen-ssh-1",
  serverGeneration: 1,
};

describe("parseDirectoryListing", () => {
  test("parses folders, files, symlinks (dir/file/broken), CJK, spaces, quotes, newlines, and sorts naturally", () => {
    const wire = [
      "OMG_FILES_V1",
      "OK",
      "8:0",
      "f:120", "file10.txt", "",
      "f:45", "file2.txt", "",
      "d", "src", "",
      "ld", "link-dir", "./src",
      "lf:99", "link-file", "./file2.txt",
      "lb", "broken-link", "./missing",
      "f:12", "中文 'quote' \"2\" \nline.md", "",
      "f:0", ".env", "",
      "END",
      "",
    ].join("\0");

    const parsed = parseDirectoryListing("/repo", encode(wire));
    expect(parsed.error).toBe(null);
    expect(parsed.truncated).toBe(false);
    expect(parsed.totalCount).toBe(8);

    // Folders + directory symlinks first, naturally sorted.
    expect(parsed.entries.map((e) => e.name)).toEqual([
      "link-dir",
      "src",
      ".env",
      "broken-link",
      "file2.txt",
      "file10.txt",
      "link-file",
      "中文 'quote' \"2\" \nline.md",
    ]);

    const linkDir = parsed.entries.find((e) => e.name === "link-dir")!;
    expect(linkDir.kind).toBe("symlink");
    expect(linkDir.isSymlink).toBe(true);
    expect(linkDir.isDirectory).toBe(true);
    expect(linkDir.symlinkTargetKind).toBe("directory");
    expect(linkDir.symlinkTarget).toBe("./src");

    const linkFile = parsed.entries.find((e) => e.name === "link-file")!;
    expect(linkFile.kind).toBe("symlink");
    expect(linkFile.isDirectory).toBe(false);
    expect(linkFile.symlinkTargetKind).toBe("file");
    expect(linkFile.size).toBe(99);

    const broken = parsed.entries.find((e) => e.name === "broken-link")!;
    expect(broken.kind).toBe("symlink");
    expect(broken.isDirectory).toBe(false);
    expect(broken.symlinkTargetKind).toBe("broken");

    const special = parsed.entries.find((e) => e.name.includes("\n"))!;
    expect(special.path).toBe("/repo/中文 'quote' \"2\" \nline.md");

    const envFile = parsed.entries.find((e) => e.name === ".env")!;
    expect(envFile.isHidden).toBe(true);
  });

  test("handles filenames literally named END or TRUNC without protocol confusion", () => {
    const wire = [
      "OMG_FILES_V1",
      "OK",
      "2:0",
      "f:5", "END", "",
      "d", "TRUNC", "",
      "END",
      "",
    ].join("\0");
    const parsed = parseDirectoryListing("/repo", encode(wire));
    expect(parsed.error).toBe(null);
    expect(parsed.entries.map((e) => e.name)).toEqual(["TRUNC", "END"]);
  });

  test("maps structured ERR codes, TRUNC markers, and incomplete responses cleanly", () => {
    const eacces = parseDirectoryListing(
      "/root/secret",
      encode("OMG_FILES_V1\x00ERR:EACCES\x00Permission denied\x00END\x00"),
    );
    expect(eacces.error?.code).toBe("permission-denied");

    const enoent = parseDirectoryListing(
      "/missing",
      encode("OMG_FILES_V1\x00ERR:ENOENT\x00Not found\x00END\x00"),
    );
    expect(enoent.error?.code).toBe("not-found");

    const enotdir = parseDirectoryListing(
      "/file.txt",
      encode("OMG_FILES_V1\x00ERR:ENOTDIR\x00Not a directory\x00END\x00"),
    );
    expect(enotdir.error?.code).toBe("not-a-directory");

    const trunc = parseDirectoryListing(
      "/huge",
      encode("OMG_FILES_V1\x00OK\x0012000:1\x00f:1\x00a.txt\x00\x00TRUNC\x00END\x00"),
    );
    expect(trunc.error).toBe(null);
    expect(trunc.truncated).toBe(true);
    expect(trunc.totalCount).toBe(12000);
    expect(trunc.entries.length).toBe(1);

    const incomplete = parseDirectoryListing(
      "/cut",
      encode("OMG_FILES_V1\x00OK\x0010:0\x00f:1\x00a.txt\x00"),
    );
    expect(incomplete.error?.code).toBe("output-limit");

    const badMagic = parseDirectoryListing("/bad", encode("garbage stdout"));
    expect(badMagic.error?.code).toBe("parse-error");
  });
});

describe("parseBatchedGitStatus", () => {
  test("parses staged, unstaged, untracked, deleted, renamed, copied, conflicted, and builds directory rollups", () => {
    const wire = [
      "OMG_GIT_V1",
      "OK",
      "/repo",
      "",
      " M src/a.ts",
      "A  src/nested/new.ts",
      "R  src/renamed.ts",
      "src/old.ts",
      "C  src/copied.ts",
      "src/base.ts",
      " D removed.txt",
      "UU conflict/file.ts",
      "?? untracked_dir/",
      "?? 中文 空格.md",
      "OMG_GIT_END",
      "",
    ].join("\0");

    const git = parseBatchedGitStatus("/repo", encode(wire))!;
    expect(git).not.toBe(null);
    expect(git.repoRoot).toBe("/repo");

    expect(git.files["/repo/src/a.ts"]?.kind).toBe("modified");
    expect(git.files["/repo/src/a.ts"]?.badge).toBe("M");
    expect(git.files["/repo/src/a.ts"]?.unstaged).toBe(true);
    expect(git.files["/repo/src/a.ts"]?.staged).toBe(false);

    expect(git.files["/repo/src/nested/new.ts"]?.kind).toBe("added");
    expect(git.files["/repo/src/nested/new.ts"]?.badge).toBe("A");
    expect(git.files["/repo/src/nested/new.ts"]?.staged).toBe(true);

    expect(git.files["/repo/src/renamed.ts"]?.kind).toBe("renamed");
    expect(git.files["/repo/src/renamed.ts"]?.badge).toBe("R");
    expect(git.files["/repo/src/renamed.ts"]?.originalPath).toBe("/repo/src/old.ts");

    expect(git.files["/repo/src/copied.ts"]?.kind).toBe("copied");
    expect(git.files["/repo/src/copied.ts"]?.badge).toBe("C");
    expect(git.files["/repo/src/copied.ts"]?.originalPath).toBe("/repo/src/base.ts");

    expect(git.files["/repo/removed.txt"]?.kind).toBe("deleted");
    expect(git.files["/repo/removed.txt"]?.badge).toBe("D");

    expect(git.files["/repo/conflict/file.ts"]?.kind).toBe("conflicted");
    expect(git.files["/repo/conflict/file.ts"]?.badge).toBe("!");

    expect(git.files["/repo/中文 空格.md"]?.kind).toBe("untracked");
    expect(git.files["/repo/中文 空格.md"]?.badge).toBe("U");

    // Collapsed untracked directory propagates untracked status to children.
    expect(git.files["/repo/untracked_dir"]?.isDirectory).toBe(true);
    const childStatus = resolveEntryGitStatus(git, "/repo/untracked_dir/deep/file.ts");
    expect(childStatus?.kind).toBe("untracked");
    expect(childStatus?.badge).toBe("U");

    // Ancestor directory rollups reflect highest-severity descendant status.
    const srcRollup = resolveDirectoryGitRollup(git, "/repo/src")!;
    expect(srcRollup.status).toBe("modified");
    expect(srcRollup.badge).toBe("M");
    expect(srcRollup.dirtyCount).toBe(4);
    expect(srcRollup.hasStaged).toBe(true);
    expect(srcRollup.hasUnstaged).toBe(true);

    const conflictDirRollup = resolveDirectoryGitRollup(git, "/repo/conflict")!;
    expect(conflictDirRollup.status).toBe("conflicted");
    expect(conflictDirRollup.badge).toBe("!");
    expect(conflictDirRollup.hasConflict).toBe(true);

    const rootRollup = resolveDirectoryGitRollup(git, "/repo")!;
    expect(rootRollup.status).toBe("conflicted");
    expect(rootRollup.dirtyCount).toBe(8);
  });

  test("aligns logical repo root when rootPath traverses a symlink (e.g. macOS /tmp -> /private/tmp)", () => {
    const wire = [
      "OMG_GIT_V1",
      "OK",
      "/private/tmp/repo",
      "src/sub/",
      " M src/sub/app.ts",
      "OMG_GIT_END",
      "",
    ].join("\0");

    const git = parseBatchedGitStatus("/tmp/repo/src/sub", encode(wire))!;
    expect(git.repoRoot).toBe("/tmp/repo");
    expect(git.physicalRepoRoot).toBe("/private/tmp/repo");
    expect(git.files["/tmp/repo/src/sub/app.ts"]?.kind).toBe("modified");
    expect(git.directories["/tmp/repo/src/sub"]?.dirtyCount).toBe(1);
  });

  test("gracefully returns null when outside a git repo or on error", () => {
    expect(parseBatchedGitStatus("/tmp", encode("OMG_GIT_V1\x00NOT_REPO\x00END\x00"))).toBe(null);
    expect(
      parseBatchedGitStatus("/tmp", encode("OMG_GIT_V1\x00OK\x00/tmp\x00\x00OMG_GIT_ERR\x00")),
    ).toBe(null);
    expect(parseBatchedGitStatus("/tmp", encode("not git output"))).toBe(null);
  });
});

describe("parseShallowLocate", () => {
  test("parses bounded depth-1 and depth-2 matches and sorts depth 1 before depth 2", () => {
    const wire = [
      "OMG_LOCATE_V1",
      "OK",
      "5:0",
      "f", "src/files-provider.ts",
      "f", "files.md",
      "d", "files-dir",
      "ld", "files-link-dir",
      "END",
      "",
    ].join("\0");
    const parsed = parseShallowLocate("/repo", "files", encode(wire));
    expect(parsed.error).toBe(null);
    expect(parsed.scannedDirs).toBe(5);
    expect(parsed.matches.map((m) => [m.depth, m.relativePath])).toEqual([
      [1, "files-dir"],
      [1, "files-link-dir"],
      [1, "files.md"],
      [2, "src/files-provider.ts"],
    ]);
  });

  test("handles error and incomplete shallow locate responses cleanly", () => {
    const err = parseShallowLocate("/repo", "foo", encode("OMG_LOCATE_V1\x00ERR\x00Denied\x00END\x00"));
    expect(err.error).toBe("Denied");
    expect(err.matches).toEqual([]);

    const incomplete = parseShallowLocate("/repo", "foo", encode("OMG_LOCATE_V1\x00OK\x001:0\x00f\x00foo.ts"));
    expect(incomplete.truncated).toBe(true);
    expect(incomplete.error).not.toBe(null);
  });
});

describe("createFilesProvider command batching, clamping, and remote safety", () => {
  test("issues exactly 1 batched /bin/sh command per operation with clamped limits and target passthrough", async () => {
    const calls: Array<{ target: PaneTarget; argv: string[]; timeoutMs?: number }> = [];
    const provider = createFilesProvider(async (target, argv, timeoutMs): Promise<CommandResult> => {
      calls.push({ target, argv, timeoutMs });
      if (argv[3] === "omg-files-ls") {
        return { code: 0, stdout: encode("OMG_FILES_V1\x00OK\x000:0\x00END\x00"), stderr: [] };
      }
      if (argv[3] === "omg-files-git") {
        return { code: 0, stdout: encode("OMG_GIT_V1\x00NOT_REPO\x00END\x00"), stderr: [] };
      }
      return { code: 0, stdout: encode("OMG_LOCATE_V1\x00OK\x001:0\x00END\x00"), stderr: [] };
    });

    await provider.listDirectory(REMOTE_TARGET, "/home/omgtest/repo/", {
      maxEntries: 999_999,
      maxBytes: 9_999_999,
      timeoutMs: 99_999,
    });
    expect(calls.length).toBe(1);
    expect(calls[0]!.target).toBe(REMOTE_TARGET);
    expect(calls[0]!.argv[0]).toBe("/bin/sh");
    expect(calls[0]!.argv[1]).toBe("-c");
    expect(calls[0]!.argv[2]).toBe(LIST_DIR_SCRIPT);
    expect(calls[0]!.argv[4]).toBe("/home/omgtest/repo");
    expect(Number(calls[0]!.argv[5])).toBeLessThanOrEqual(20_000);
    expect(Number(calls[0]!.argv[6])).toBeLessThanOrEqual(850_000);
    expect(calls[0]!.timeoutMs).toBe(30_000);

    await provider.getGitStatus(REMOTE_TARGET, "/home/omgtest/repo/");
    expect(calls.length).toBe(2);
    expect(calls[1]!.argv[2]).toBe(GIT_STATUS_SCRIPT);
    expect(calls[1]!.argv[4]).toBe("/home/omgtest/repo");

    // Empty query skips remote execution completely.
    const emptyLoc = await provider.shallowLocate(REMOTE_TARGET, "/home/omgtest/repo", "   ");
    expect(emptyLoc?.matches).toEqual([]);
    expect(calls.length).toBe(2);

    await provider.shallowLocate(LOCAL_TARGET, "/workspace", "controller", {
      showHidden: true,
      maxDirs: 999,
      maxResults: 999,
    });
    expect(calls.length).toBe(3);
    expect(calls[2]!.argv[2]).toBe(SHALLOW_LOCATE_SCRIPT);
    expect(calls[2]!.argv[5]).toBe("controller");
    expect(calls[2]!.argv[6]).toBe("1");
    expect(Number(calls[2]!.argv[7])).toBeLessThanOrEqual(100);
    expect(Number(calls[2]!.argv[8])).toBeLessThanOrEqual(500);
  });

  test("returns null when runPaneCommand returns null (stale target) and never falls back to local", async () => {
    let calls = 0;
    const provider = createFilesProvider(async () => {
      calls += 1;
      return null;
    });
    expect(await provider.listDirectory(REMOTE_TARGET, "/home/omgtest/repo")).toBe(null);
    expect(await provider.getGitStatus(REMOTE_TARGET, "/home/omgtest/repo")).toBe(null);
    expect(await provider.shallowLocate(REMOTE_TARGET, "/home/omgtest/repo", "foo")).toBe(null);
    expect(calls).toBe(3);
  });

  test("surfaces remote transport/timeout/stderr errors cleanly without falling back to local filesystem", async () => {
    const provider = createFilesProvider(async () => {
      throw new Error("SSH transport closed");
    });
    const res = await provider.listDirectory(REMOTE_TARGET, "/tmp");
    expect(res).not.toBe(null);
    expect(res!.entries).toEqual([]);
    expect(res!.error?.code).toBe("transport-error");
    expect(res!.error?.message).toContain("SSH transport closed");

    // Git gracefully degrades to null on transport failure.
    expect(await provider.getGitStatus(REMOTE_TARGET, "/tmp")).toBe(null);

    expect(classifyTransportError(new Error("Command timed out after 10000ms")).code).toBe(
      "timeout",
    );
    expect(classifyTransportError(new Error("Output exceeded 1 MiB limit")).code).toBe(
      "output-limit",
    );

    const stderrProvider = createFilesProvider(async () => ({
      code: 1,
      stdout: [],
      stderr: encode("sh: permission denied"),
    }));
    const permErr = await stderrProvider.listDirectory(REMOTE_TARGET, "/root");
    expect(permErr?.error?.code).toBe("permission-denied");
  });
});
