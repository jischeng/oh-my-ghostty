// Unit tests for pure POSIX path normalization, relative paths, breadcrumbs,
// shell quoting, deterministic natural sorting, and filename matching.

import { describe, expect, test } from "nsh/test";
import {
  baseName,
  buildBreadcrumbs,
  compareFileEntries,
  compareNatural,
  containsControlChars,
  isHiddenName,
  isPathInside,
  joinEntryPath,
  joinPosixPath,
  matchFilename,
  normalizePosixPath,
  parentPosixPath,
  relativePosixPath,
  sanitizeDisplayName,
  shellQuotePath,
  shellQuotePosix,
} from "../src/extensions/files/paths";

describe("POSIX path helpers", () => {
  test("normalizes slashes, dot segments, and preserves spaces/CJK/quotes/newlines", () => {
    expect(normalizePosixPath("")).toBe("");
    expect(normalizePosixPath("/")).toBe("/");
    expect(normalizePosixPath("///")).toBe("/");
    expect(normalizePosixPath("/a/b/c/")).toBe("/a/b/c");
    expect(normalizePosixPath("/a//b/./c/../d/")).toBe("/a/b/d");
    expect(normalizePosixPath("/../../a/b")).toBe("/a/b");
    expect(normalizePosixPath("/home/用户/my 'dir'/file \"1\"")).toBe(
      "/home/用户/my 'dir'/file \"1\"",
    );
    expect(normalizePosixPath("/tmp/ trailing space /line1\nline2.txt")).toBe(
      "/tmp/ trailing space /line1\nline2.txt",
    );
  });

  test("joins entry names verbatim and rejects path separators or NUL bytes", () => {
    expect(joinEntryPath("/", "etc")).toBe("/etc");
    expect(joinEntryPath("/repo", "  spaced  ")).toBe("/repo/  spaced  ");
    expect(joinEntryPath("/repo/", "line1\nline2.txt")).toBe("/repo/line1\nline2.txt");
    expect(joinEntryPath("/repo", "中文'测试\".md")).toBe("/repo/中文'测试\".md");
    expect(() => joinEntryPath("/repo", "a/b")).toThrow();
    expect(() => joinEntryPath("/repo", "bad\0name")).toThrow();
    expect(() => joinEntryPath("/repo", "")).toThrow();
  });

  test("joins multi-segment relative paths and computes parent/baseName", () => {
    expect(joinPosixPath("/repo", "src/extensions/files/types.ts")).toBe(
      "/repo/src/extensions/files/types.ts",
    );
    expect(joinPosixPath("/", "var/log")).toBe("/var/log");
    expect(joinPosixPath("/repo", "/abs/override")).toBe("/abs/override");

    expect(parentPosixPath("/")).toBe(null);
    expect(parentPosixPath("/repo")).toBe("/");
    expect(parentPosixPath("/repo/src/index.ts")).toBe("/repo/src");
    expect(parentPosixPath("/repo/dir with space /child")).toBe("/repo/dir with space ");

    expect(baseName("/")).toBe("/");
    expect(baseName("/repo/src/")).toBe("src");
    expect(baseName("/repo/中文 文件.txt")).toBe("中文 文件.txt");
  });

  test("checks path containment with strict segment boundaries", () => {
    expect(isPathInside("/repo", "/repo")).toBe(true);
    expect(isPathInside("/repo", "/repo/src/a.ts")).toBe(true);
    expect(isPathInside("/repo", "/repo2/src/a.ts")).toBe(false);
    expect(isPathInside("/", "/any/path")).toBe(true);
    expect(isPathInside("/repo/a", "/repo")).toBe(false);
  });

  test("computes relative paths across descendants, self, parents, and siblings", () => {
    expect(relativePosixPath("/repo", "/repo")).toBe(".");
    expect(relativePosixPath("/repo", "/repo/src/app.ts")).toBe("src/app.ts");
    expect(relativePosixPath("/repo/src", "/repo/tests/app.test.ts")).toBe("../tests/app.test.ts");
    expect(relativePosixPath("/", "/etc/hosts")).toBe("etc/hosts");
    expect(relativePosixPath("/repo/中文目录", "/repo/中文目录/a b/c'd.txt")).toBe("a b/c'd.txt");
  });

  test("builds breadcrumbs and detects hidden/control characters", () => {
    expect(buildBreadcrumbs("/")).toEqual([{ name: "/", path: "/" }]);
    expect(buildBreadcrumbs("/home/dev/repo")).toEqual([
      { name: "/", path: "/" },
      { name: "home", path: "/home" },
      { name: "dev", path: "/home/dev" },
      { name: "repo", path: "/home/dev/repo" },
    ]);

    expect(isHiddenName(".gitignore")).toBe(true);
    expect(isHiddenName(".env.local")).toBe(true);
    expect(isHiddenName("README.md")).toBe(false);

    expect(containsControlChars("normal file.txt")).toBe(false);
    expect(containsControlChars("bad\nfile.txt")).toBe(true);
    expect(containsControlChars("bad\tfile.txt")).toBe(true);
    expect(sanitizeDisplayName("a\nb\tc\x1bd")).toBe("a\\nb\\tc\\x1bd");
  });
});

describe("POSIX shell quoting", () => {
  test("keeps simple safe ASCII paths unquoted and safely quotes spaces, quotes, shell meta, Unicode, and control chars", () => {
    expect(shellQuotePath("/home/user/src/app.ts")).toBe("/home/user/src/app.ts");
    expect(shellQuotePosix("")).toBe("''");
    expect(shellQuotePosix("/tmp/my file.txt")).toBe("'/tmp/my file.txt'");
    expect(shellQuotePosix("/tmp/it's a test.txt")).toBe("'/tmp/it'\\''s a test.txt'");
    expect(shellQuotePosix('/tmp/say "hi" $HOME `id`')).toBe('\'/tmp/say "hi" $HOME `id`\'');
    expect(shellQuotePosix("/tmp/中文 文件.txt")).toBe("'/tmp/中文 文件.txt'");
    expect(shellQuotePosix("/tmp/a;rm -rf /")).toBe("'/tmp/a;rm -rf /'");

    // Control characters use ANSI-C quoting so zero raw newline/control bytes enter the PTY.
    const quotedNewline = shellQuotePosix("/tmp/line1\nrm -rf /\t'x'");
    expect(quotedNewline).toBe("$'/tmp/line1\\nrm -rf /\\t\\'x\\''");
    expect(containsControlChars(quotedNewline)).toBe(false);

    expect(() => shellQuotePosix("/tmp/bad\0path")).toThrow();
  });
});

describe("Natural sorting & folders-first ordering", () => {
  test("orders numeric runs naturally, case-insensitively, with deterministic tie-breakers", () => {
    const names = [
      "file10.txt",
      "file2.txt",
      "File1.txt",
      "file1.txt",
      "file20.txt",
      "file02.txt",
      "file100.txt",
      "a10",
      "A2",
      "中文10.md",
      "中文2.md",
    ];
    const sorted = [...names].sort(compareNatural);
    expect(sorted).toEqual([
      "A2",
      "a10",
      "File1.txt",
      "file1.txt",
      "file02.txt",
      "file2.txt",
      "file10.txt",
      "file20.txt",
      "file100.txt",
      "中文2.md",
      "中文10.md",
    ]);

    // Handles huge integers without precision loss.
    expect(compareNatural("log_9007199254740993", "log_9007199254740992")).toBeGreaterThan(0);
    expect(compareNatural("log_9007199254740992", "log_9007199254740993")).toBeLessThan(0);

    // Strict antisymmetry & reflexivity across all pairs.
    for (const a of sorted) {
      expect(compareNatural(a, a)).toBe(0);
      for (const b of sorted) {
        expect(Math.sign(compareNatural(a, b)) + Math.sign(compareNatural(b, a))).toBe(0);
      }
    }
  });

  test("places directories (and directory symlinks) before files", () => {
    const entries = [
      { name: "a.ts", isDirectory: false },
      { name: "z-dir", isDirectory: true },
      { name: "dir10", isDirectory: true },
      { name: "dir2", isDirectory: true },
      { name: "file10.ts", isDirectory: false },
      { name: "file2.ts", isDirectory: false },
    ];
    expect(entries.sort(compareFileEntries).map((e) => e.name)).toEqual([
      "dir2",
      "dir10",
      "z-dir",
      "a.ts",
      "file2.ts",
      "file10.ts",
    ]);
  });
});

describe("Filename matching", () => {
  test("matches case-insensitive substrings, multi-token queries, and path-qualified queries", () => {
    const m1 = matchFilename("insp", "FilesInspector.tsx");
    expect(m1.matched).toBe(true);
    expect(m1.indices).toEqual([5, 6, 7, 8]);

    const m2 = matchFilename("files test", "files-controller.test.ts");
    expect(m2.matched).toBe(true);
    expect(m2.indices.length).toBeGreaterThan(0);

    const m3 = matchFilename("src/ext", "types.ts", "src/extensions/files/types.ts");
    expect(m3.matched).toBe(true);

    const m4 = matchFilename("中文", "测试中文文档.md");
    expect(m4.matched).toBe(true);
    expect(m4.indices).toEqual([2, 3]);

    expect(matchFilename("zzz", "FilesInspector.tsx").matched).toBe(false);
  });
});
