// Thorough unit tests for `src/extensions/code-viewer/diffModel.ts`:
// language detection, highlight degradation policy, unified/git patch inspection,
// `PatchLine[]` -> unified diff conversion, and diff search + decorations.

import { expect, test } from "nsh/test";
import { parsePatch } from "../src/extensions/git/repository";
import {
  decideHighlight,
  detectLanguage,
  diffSearchDecorations,
  inspectPatch,
  patchLinesToUnified,
  searchDiff,
} from "../src/extensions/code-viewer/diffModel";
import {
  DEFAULT_HIGHLIGHT_MAX_BYTES,
  DEFAULT_HIGHLIGHT_MAX_LINE_LENGTH,
  type PatchLine,
} from "../src/extensions/code-viewer/types";

// ---------------------------------------------------------------------------
// 1. detectLanguage
// ---------------------------------------------------------------------------

test("detectLanguage resolves extensions, special filenames, multi-dot suffixes, and variants", () => {
  expect(detectLanguage("src/main.rs")).toBe("Rust");
  expect(detectLanguage("C:\\repo\\src\\MAIN.RS")).toBe("Rust");
  expect(detectLanguage("src/App.tsx")).toBe("TSX");
  expect(detectLanguage("src/types.d.ts")).toBe("TypeScript");
  expect(detectLanguage("lib/index.mjs")).toBe("JavaScript");
  expect(detectLanguage("ui/Card.jsx")).toBe("JSX");
  expect(detectLanguage("scripts/train.py")).toBe("Python");
  expect(detectLanguage("cmd/server/main.go")).toBe("Go");
  expect(detectLanguage("include/net.h")).toBe("C");
  expect(detectLanguage("src/engine.cc")).toBe("C++");
  expect(detectLanguage("src/engine.hpp")).toBe("C++");
  expect(detectLanguage("app/ViewController.mm")).toBe("Objective-C++");
  expect(detectLanguage("config/tsconfig.jsonc")).toBe("JSON");
  expect(detectLanguage(".github/workflows/ci.yml")).toBe("YAML");
  expect(detectLanguage("docs/README.md")).toBe("Markdown");
  expect(detectLanguage("schema/service.proto")).toBe("Protocol Buffers");
  expect(detectLanguage("infra/main.tf")).toBe("Terraform");
  expect(detectLanguage("styles/app.scss")).toBe("SCSS");
  expect(detectLanguage("changes/fix.patch")).toBe("Diff");

  // Special filenames & stem variants
  expect(detectLanguage("Dockerfile")).toBe("Dockerfile");
  expect(detectLanguage("deploy/Dockerfile.prod")).toBe("Dockerfile");
  expect(detectLanguage("Containerfile.dev")).toBe("Dockerfile");
  expect(detectLanguage("Makefile")).toBe("Makefile");
  expect(detectLanguage("Makefile.local")).toBe("Makefile");
  expect(detectLanguage("Justfile")).toBe("Makefile");
  expect(detectLanguage("tasks/ci.just")).toBe("Makefile");
  expect(detectLanguage("Cargo.toml")).toBe("TOML");
  expect(detectLanguage("Cargo.lock")).toBe("TOML");
  expect(detectLanguage("/home/user/.bashrc")).toBe("Shell");
  expect(detectLanguage("/home/user/.zshrc")).toBe("Shell");
  expect(detectLanguage(".env.production")).toBe("Shell");
  expect(detectLanguage("CMakeLists.txt")).toBe("CMake");
  expect(detectLanguage("src/BUILD")).toBe("Python");
  expect(detectLanguage("src/BUILD.bazel")).toBe("Python");
  expect(detectLanguage("rules/defs.bzl")).toBe("Python");
  expect(detectLanguage(".gitconfig")).toBe("INI");
  expect(detectLanguage("Gemfile")).toBe("Ruby");

  // Plain text & empty/unknown paths
  expect(detectLanguage("notes.txt")).toBe(null);
  expect(detectLanguage("archive.unknownext")).toBe(null);
  expect(detectLanguage("")).toBe(null);
  expect(detectLanguage("   ")).toBe(null);
  expect(detectLanguage(null)).toBe(null);
  expect(detectLanguage(undefined)).toBe(null);
  expect(detectLanguage("dir/")).toBe(null);
});

// ---------------------------------------------------------------------------
// 2. decideHighlight
// ---------------------------------------------------------------------------

test("decideHighlight degrades on oversized files and ultra-long lines with clear reasons", () => {
  expect(decideHighlight(1024, 120)).toEqual({ enabled: true, degraded: false });
  expect(
    decideHighlight(DEFAULT_HIGHLIGHT_MAX_BYTES, DEFAULT_HIGHLIGHT_MAX_LINE_LENGTH),
  ).toEqual({ enabled: true, degraded: false });

  const large = decideHighlight(DEFAULT_HIGHLIGHT_MAX_BYTES + 1, 80);
  expect(large.enabled).toBe(false);
  expect(large.degraded).toBe(true);
  expect(large.reason).toBe("large_file");
  expect(large.detail).toContain("4.0 MiB");

  const longLine = decideHighlight(20_000, DEFAULT_HIGHLIGHT_MAX_LINE_LENGTH + 1);
  expect(longLine.enabled).toBe(false);
  expect(longLine.degraded).toBe(true);
  expect(longLine.reason).toBe("long_line");
  expect(longLine.detail).toContain("16,385");

  // Custom thresholds
  const custom = decideHighlight(500, 200, { maxBytes: 400, maxLineLength: 1000 });
  expect(custom.enabled).toBe(false);
  expect(custom.reason).toBe("large_file");
});

// ---------------------------------------------------------------------------
// 3. inspectPatch
// ---------------------------------------------------------------------------

test("inspectPatch classifies modified, added, deleted, renamed, copied, binary, empty, and malformed patches", () => {
  const empty = inspectPatch("");
  expect(empty.valid).toBe(true);
  expect(empty.empty).toBe(true);
  expect(empty.fileCount).toBe(0);

  const modified = inspectPatch(
    [
      "diff --git a/src/lib.rs b/src/lib.rs",
      "index 1111111..2222222 100644",
      "--- a/src/lib.rs",
      "+++ b/src/lib.rs",
      "@@ -1,3 +1,4 @@ fn main() {",
      " fn main() {",
      "-    let a = 1;",
      "+    let a = 2;",
      "+    let b = 3;",
      " }",
      "",
    ].join("\n"),
  );
  expect(modified.valid).toBe(true);
  expect(modified.empty).toBe(false);
  expect(modified.binaryOnly).toBe(false);
  expect(modified.metadataOnly).toBe(false);
  expect(modified.fileCount).toBe(1);
  expect(modified.hunkCount).toBe(1);
  expect(modified.added).toBe(2);
  expect(modified.deleted).toBe(1);
  expect(modified.files[0]).toEqual({
    path: "src/lib.rs",
    oldPath: undefined,
    status: "modified",
    added: 2,
    deleted: 1,
    binary: false,
    hunks: 1,
  });

  // 100% pure rename (metadataOnly, 0 hunks)
  const pureRename = inspectPatch(
    [
      "diff --git a/old/name.ts b/new/name.ts",
      "similarity index 100%",
      "rename from old/name.ts",
      "rename to new/name.ts",
      "",
    ].join("\n"),
  );
  expect(pureRename.valid).toBe(true);
  expect(pureRename.metadataOnly).toBe(true);
  expect(pureRename.binaryOnly).toBe(false);
  expect(pureRename.files[0]?.status).toBe("renamed");
  expect(pureRename.files[0]?.oldPath).toBe("old/name.ts");
  expect(pureRename.files[0]?.path).toBe("new/name.ts");
  expect(pureRename.note).toContain("old/name.ts -> new/name.ts");

  // Binary-only diff
  const binary = inspectPatch(
    [
      "diff --git a/assets/logo.png b/assets/logo.png",
      "index 0000000..1234567 100644",
      "Binary files /dev/null and b/assets/logo.png differ",
      "",
    ].join("\n"),
  );
  expect(binary.valid).toBe(true);
  expect(binary.binaryOnly).toBe(true);
  expect(binary.files[0]?.binary).toBe(true);
  expect(binary.files[0]?.status).toBe("added");

  // Multi-file commit: added + deleted + renamed with C-quoted UTF-8 path
  const multi = inspectPatch(
    [
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "+world",
      "diff --git a/gone.txt b/gone.txt",
      "deleted file mode 100644",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-bye",
      'diff --git "a/dir/\\344\\270\\255\\346\\226\\207.ts" "b/dir/\\344\\270\\255\\346\\226\\207.ts"',
      '--- "a/dir/\\344\\270\\255\\346\\226\\207.ts"',
      '+++ "b/dir/\\344\\270\\255\\346\\226\\207.ts"',
      "@@ -1,1 +1,1 @@",
      "-const a = 1;",
      "+const a = 2;",
      "",
    ].join("\n"),
  );
  expect(multi.valid).toBe(true);
  expect(multi.fileCount).toBe(3);
  expect(multi.added).toBe(3);
  expect(multi.deleted).toBe(2);
  expect(multi.files.map((f) => [f.status, f.path])).toEqual([
    ["added", "new.txt"],
    ["deleted", "gone.txt"],
    ["modified", "dir/中文.ts"],
  ]);

  // Malformed inputs
  const garbage = inspectPatch("just some random text\nnot a diff at all\n");
  expect(garbage.valid).toBe(false);
  expect(garbage.empty).toBe(false);

  const badHunk = inspectPatch(
    ["--- a/a.ts", "+++ b/a.ts", "@@ -1,3 +1,3 @@", " only one line", ""].join("\n"),
  );
  expect(badHunk.valid).toBe(false);
  expect(badHunk.note).toContain("ended early");
});

// ---------------------------------------------------------------------------
// 4. patchLinesToUnified
// ---------------------------------------------------------------------------

test("patchLinesToUnified converts repository.ts PatchLine[] into valid unified diffs", () => {
  expect(patchLinesToUnified([])).toBe("");

  const rawGitPatch = [
    "diff --git a/src/app.ts b/src/app.ts",
    "index aaaaaaa..bbbbbbb 100644",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -10,4 +10,5 @@ function run() {",
    " const x = 1;",
    "-const y = 2;",
    "+const y = 20;",
    "+const z = 30;",
    " return x + y;",
    " }",
    "\\ No newline at end of file",
    "",
  ].join("\n");

  const parsedLines = parsePatch(rawGitPatch);
  const unified = patchLinesToUnified(parsedLines, "src/app.ts");
  const summary = inspectPatch(unified);
  expect(summary.valid).toBe(true);
  expect(summary.fileCount).toBe(1);
  expect(summary.hunkCount).toBe(1);
  expect(summary.added).toBe(2);
  expect(summary.deleted).toBe(1);
  expect(unified).toContain("--- a/src/app.ts\n+++ b/src/app.ts\n");
  expect(unified).toContain("@@ -10,4 +10,5 @@ function run() {");
  expect(unified).toContain("\\ No newline at end of file");

  // Recomputes accurate hunk counts even if a source PatchLine[] omitted lines or lacked prefixes
  const synthetic: PatchLine[] = [
    { kind: "hunk", text: "@@ -5,99 +5,99 @@ helper", number: "" },
    { kind: "context", text: "keep", number: "5" },
    { kind: "remove", text: "old", number: "6" },
    { kind: "add", text: "new1", number: "6" },
    { kind: "add", text: "new2", number: "7" },
  ];
  const fixed = patchLinesToUnified(synthetic, "src/helper.ts");
  expect(fixed).toContain("@@ -5,2 +5,3 @@ helper\n keep\n-old\n+new1\n+new2\n");
  expect(inspectPatch(fixed).valid).toBe(true);

  // Added file (0 old lines) & deleted file (0 new lines)
  const addedUnified = patchLinesToUnified(
    [
      { kind: "hunk", text: "@@ -0,0 +1,2 @@", number: "" },
      { kind: "add", text: "+line1", number: "1" },
      { kind: "add", text: "+line2", number: "2" },
    ],
    "created.ts",
  );
  expect(addedUnified).toContain("--- /dev/null\n+++ b/created.ts\n");
  expect(inspectPatch(addedUnified).files[0]?.status).toBe("added");

  const deletedUnified = patchLinesToUnified(
    [
      { kind: "hunk", text: "@@ -1,1 +0,0 @@", number: "" },
      { kind: "remove", text: "-gone", number: "1" },
    ],
    "removed.ts",
  );
  expect(deletedUnified).toContain("--- a/removed.ts\n+++ /dev/null\n");
  expect(inspectPatch(deletedUnified).files[0]?.status).toBe("deleted");

  // Binary metadata only
  const binaryLines = parsePatch(
    "diff --git a/pic.png b/pic.png\nBinary files a/pic.png and b/pic.png differ\n",
  );
  const binaryUnified = patchLinesToUnified(binaryLines, "pic.png");
  expect(inspectPatch(binaryUnified).binaryOnly).toBe(true);

  // Multi-file commit PatchLine[]
  const commitLines = parsePatch(
    [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,1 +1,1 @@",
      "-a1",
      "+a2",
      "diff --git a/b.ts b/b.ts",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -1,1 +1,1 @@",
      "-b1",
      "+b2",
      "",
    ].join("\n"),
  );
  const commitUnified = patchLinesToUnified(commitLines);
  const commitSummary = inspectPatch(commitUnified);
  expect(commitSummary.valid).toBe(true);
  expect(commitSummary.fileCount).toBe(2);
  expect(commitSummary.files.map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
});

// ---------------------------------------------------------------------------
// 5. searchDiff & diffSearchDecorations
// ---------------------------------------------------------------------------

test("searchDiff handles texts mode with case, wholeWord, regex, CJK/Emoji UTF-16 columns, and caps", () => {
  const oldText = "same alpha\nold alpha beta\nsame middle\ndeleted 🚀 alpha\n";
  const newText = "same alpha\nnew ALPHA beta\nsame middle\nadded 中 alpha\n";

  // Unchanged line 0 emits once on "new"; modified line 1 matches on both "old" & "new"; line 3 matches both sides.
  const ci = searchDiff({ kind: "texts", oldText, newText }, "alpha");
  expect(ci.error).toBeUndefined();
  expect(ci.truncated).toBe(false);
  expect(ci.matches.map((m) => [m.side, m.line, m.startColumn, m.endColumn])).toEqual([
    ["new", 0, 5, 10],
    ["old", 1, 4, 9],
    ["new", 1, 4, 9],
    ["old", 3, 11, 16], // "deleted " (8) + "🚀" (2 UTF-16 code units) + " " (1) = 11
    ["new", 3, 8, 13],  // "added " (6) + "中" (1) + " " (1) = 8
  ]);

  // Case-sensitive skips "ALPHA" on new line 1
  const cs = searchDiff({ kind: "texts", oldText, newText }, "alpha", { caseSensitive: true });
  expect(cs.matches.length).toBe(4);
  expect(cs.matches.some((m) => m.side === "new" && m.line === 1)).toBe(false);

  // Whole word skips substrings
  const ww = searchDiff(
    { kind: "texts", oldText: "foo foobar bar_foo\n", newText: "foo foobar bar_foo\n" },
    "foo",
    { wholeWord: true },
  );
  expect(ww.matches.length).toBe(1);
  expect(ww.matches[0]?.startColumn).toBe(0);
  expect(ww.matches[0]?.endColumn).toBe(3);

  // Regex + invalid regex error + zero-length regex safety
  const rx = searchDiff({ kind: "texts", oldText, newText }, "al[a-z]{3}", { regex: true });
  expect(rx.matches.length).toBe(5);

  const badRx = searchDiff({ kind: "texts", oldText, newText }, "[unclosed", { regex: true });
  expect(badRx.matches).toEqual([]);
  expect(typeof badRx.error).toBe("string");

  const zeroLen = searchDiff({ kind: "texts", oldText: "abc\n", newText: "abc\n" }, "^", {
    regex: true,
  });
  expect(zeroLen.error).toBeUndefined();
  expect(zeroLen.matches).toEqual([]);

  // Match cap truncation
  const capped = searchDiff({ kind: "texts", oldText, newText }, "alpha", { maxMatches: 2 });
  expect(capped.matches.length).toBe(2);
  expect(capped.truncated).toBe(true);
});

test("searchDiff in patch mode emits exact 0-based file lines and file paths for DiffView decorations", () => {
  const patch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,3 +10,3 @@",
    " const keepTarget = 1;",
    "-const oldTarget = 2;",
    "+const newTarget = 3;",
    " return keepTarget;",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -20,2 +25,2 @@",
    "-let target = 0;",
    "+let target = 1;",
    " console.log(target);",
    "",
  ].join("\n");

  const res = searchDiff({ kind: "patch", patch }, "target");
  expect(res.error).toBeUndefined();
  expect(res.truncated).toBe(false);
  expect(res.matches.map((m) => [m.path, m.side, m.line, m.startColumn, m.endColumn])).toEqual([
    ["src/a.ts", "new", 9, 10, 16],  // line 10 (0-based 9): keepTarget
    ["src/a.ts", "old", 10, 9, 15],  // line 11 (0-based 10): oldTarget
    ["src/a.ts", "new", 10, 9, 15],  // line 11 (0-based 10): newTarget
    ["src/a.ts", "new", 11, 11, 17], // line 12 (0-based 11): return keepTarget
    ["src/b.ts", "old", 19, 4, 10],  // old line 20 (0-based 19)
    ["src/b.ts", "new", 24, 4, 10],  // new line 25 (0-based 24)
    ["src/b.ts", "new", 25, 12, 18], // new line 26 (0-based 25)
  ]);

  const decs = diffSearchDecorations(res.matches, 2);
  expect(decs.length).toBe(res.matches.length);
  expect(decs[0]).toEqual({
    side: "new",
    path: "src/a.ts",
    range: { start: { line: 9, column: 10 }, end: { line: 9, column: 16 } },
    class: "bg-find-match/30",
  });
  expect(decs[2]).toEqual({
    side: "new",
    path: "src/a.ts",
    range: { start: { line: 10, column: 9 }, end: { line: 10, column: 15 } },
    class: "bg-find-match text-find-match-foreground",
  });
});
