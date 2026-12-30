import { expect, test } from "nsh/test";
import { isNotGitRepoError, parseLog, parsePatch, parseStatus, repository, sanitizeGitError, type Run } from "../src/extensions/git/repository";
import { gitModel, type GitState } from "../src/extensions/git/model";

const oid = "d".repeat(40);
const headers = "# branch.oid " + oid + "\0# branch.head main\0";
const ordinary = "1 MM N... 100644 100644 100644 " + oid + " " + oid + " dir/含 空格.txt\0";
const status = headers + ordinary + "? -strange*name\n.md\0";
const result = (s: string, code = 0) => ({ code, stdout: Array.from(new TextEncoder().encode(s)), stderr: [] });

test("status separates index from worktree and preserves literal rename and conflict paths", () => {
  const raw = status + "2 R. N... 100644 100644 100644 a b R100 new file\0old file\0u UU N... 100644 100644 100644 100644 a b c conflict\0";
  const repo = parseStatus("/project", raw);
  expect(repo.branch).toBe("main");
  expect(repo.changes.map((c) => [c.area, c.path, c.from ?? ""])).toEqual([
    ["staged", "dir/含 空格.txt", ""], ["working", "dir/含 空格.txt", ""],
    ["untracked", "-strange*name\n.md", ""], ["staged", "new file", "old file"], ["conflict", "conflict", ""],
  ]);
  expect(parseStatus("/", headers.replace("main", "(detached)")).branch).toBe("HEAD · dddddddd");
  expect(parseLog(oid + "\0名字\0" + "2026-12-29\0fix: a\tb\0")[0]?.subject).toBe("fix: a\tb");
});

test("diff keeps source code beginning with +++ or --- and numbers both sides", () => {
  const patch = parsePatch("--- a/x\n+++ b/x\n@@ -3,2 +4,2 @@\n same\n--- removed\n+++ added\n");
  expect(patch.map((r) => [r.kind, r.number])).toEqual([["hunk", ""], ["context", "4"], ["remove", "4"], ["add", "5"]]);
});

test("worktree paths use literal argv, even from a subdirectory, and no-index accepts exit 1", async () => {
  const calls: string[][] = [];
  const git = repository(async (argv) => {
    calls.push(argv);
    if (argv.includes("rev-parse")) return result("/project\n");
    if (argv.includes("status")) return result(status);
    return result("binary", argv.includes("--no-index") ? 1 : 0);
  });
  const repo = await git.status();
  for (const c of repo.changes) await git.patch(repo, c);
  expect(calls[2]!.includes("--cached")).toBe(true);
  expect(calls[3]!.includes("--cached")).toBe(false);
  expect(calls[4]!.slice(-3)).toEqual(["--", "/dev/null", "-strange*name\n.md"]);
  for (const argv of calls.slice(2)) {
    expect(argv.includes("--literal-pathspecs") && argv.includes("--no-textconv") && argv.includes("--no-ext-diff")).toBe(true);
    expect(argv[argv.indexOf("-C") + 1]).toBe("/project");
  }
});

test("closing or switching panes while status is pending cancels the chain before asking for files", async () => {
  let unblock!: (v: ReturnType<typeof result>) => void;
  const calls: string[][] = [];
  const run: Run = (argv) => { calls.push(argv); return new Promise((ok) => { unblock = ok; }); };
  const shown: GitState[] = [];
  const a = gitModel({ cwd: "/same", host: "Local", remote: false, run }, (s) => shown.push(s));
  const old = a.refresh();
  a.close();
  const b = gitModel({ cwd: "/same", host: "dev", remote: true, run: async (args) => result(args.includes("status") ? headers.replace("main", "remote") : "/same\n") }, (s) => shown.push(s));
  await b.refresh();
  unblock(result("/same\n"));
  await old;
  expect(calls.length).toBe(1);
  expect(shown.at(-1)?.repo?.branch).toBe("remote");
});

test("back and a second selection invalidate earlier diff results", async () => {
  let state: GitState = {};
  let finish!: (v: ReturnType<typeof result>) => void;
  const runner: Run = async (argv) => {
    if (argv.includes("rev-parse")) return result("/repo\n");
    if (argv.includes("status")) return result(status);
    if (argv.includes("--cached")) return new Promise((ok) => { finish = ok; });
    return result("current");
  };
  const model = gitModel({ host: "Local", remote: false, cwd: "/repo", run: runner }, (s) => state = s);
  await model.refresh();
  const files = state.repo!.changes;
  const first = model.select(files[0]!);
  model.back();
  await model.select(files[1]!);
  finish(result("expired"));
  await first;
  expect(state.patch?.[0]?.text).toBe("current");
});

test("a failed remote lookup cannot consult the local machine", async () => {
  let state: GitState = {};
  let calls = 0;
  const view = gitModel({ cwd: "/repo", host: "dev", remote: true, run: async () => { calls++; throw new Error("lost remote"); } }, (s) => state = s);
  await view.refresh();
  expect(state.error).toBe("lost remote");
  expect(calls).toBe(1);
});

test("opening History during the initial load waits for the branch and recovers from a history error", async () => {
  let state: GitState = {};
  const model = gitModel({ host: "Local", remote: false, cwd: "/repo", run: async (argv) => {
    if (argv.includes("log")) throw new Error("log unavailable");
    return result(argv.includes("status") ? status : "/repo\n");
  } }, (s) => state = s);
  const loading = model.refresh();
  await model.history();
  await loading;
  expect(state.error).toBe("log unavailable");
  model.changes();
  expect(state.repo?.branch).toBe("main");
  expect(state.error).toBe(undefined);
});

test("an untracked nested repository is visible and never diffed recursively", async () => {
  const repo = parseStatus("/repo", status + "? second/\0");
  const item = repo.changes.at(-1)!;
  expect(item.path).toBe("second");
  expect(item.directory).toBe(true);
  const git = repository(async () => { throw new Error("unexpected file access"); });
  expect(await git.patch(repo, item)).toEqual([]);
  expect(repo.changes.length).toBe(4);
});

test("repository forces LC_ALL=C on POSIX, recognizes localized non-Git errors, and sanitizes raw CLI stderr", async () => {
  const seen: string[][] = [];
  const encode = (s: string) => Array.from(new TextEncoder().encode(s));
  const nonGitZh = "致命错误：不是 Git 仓库（或者任何父目录）：.git\n";
  const git = repository(async (argv) => {
    seen.push(argv);
    return { code: 128, stdout: [], stderr: encode(nonGitZh) };
  });
  await expect(git.status()).rejects.toThrow("This folder is outside a Git repository.");
  expect(seen[0]?.slice(0, 5)).toEqual(["env", "LC_ALL=C", "LANG=C", "LANGUAGE=C", "git"]);

  // Unknown-locale exit 128 on rev-parse --show-toplevel also resolves cleanly to non-Git.
  const unknownLocale = repository(async () => ({
    code: 128,
    stdout: [],
    stderr: encode("error: qualche errore locale sconosciuto"),
  }));
  await expect(unknownLocale.status()).rejects.toThrow("This folder is outside a Git repository.");

  // Dubious ownership is never misclassified as outside a Git repo, and is cleanly formatted.
  const dubious = repository(async () => ({
    code: 128,
    stdout: [],
    stderr: encode("fatal: detected dubious ownership in repository at '/work'\nTo add an exception...\n"),
  }));
  await expect(dubious.status()).rejects.toThrow("Git blocked this folder because its owner differs");

  // Localized non-Git detection & CLI prefix stripping.
  expect(isNotGitRepoError(nonGitZh)).toBe(true);
  expect(isNotGitRepoError("fatal: not a git repository (or any of the parent directories): .git")).toBe(true);
  expect(isNotGitRepoError("fatal: this operation must be run in a work tree")).toBe(true);
  expect(sanitizeGitError("fatal: unable to access index\nhint: check permissions")).toBe("Unable to access index");
  expect(sanitizeGitError("致命错误：无法读取对象\n提示：请检查权限")).toBe("无法读取对象");
  expect(sanitizeGitError("stale")).toBe("stale");

  // gitModel classifies localized snapshot errors from git_action as notGitRepo.
  let state: GitState = {};
  const m = gitModel({
    host: "Local",
    remote: false,
    cwd: "/home/user",
    run: async () => ({ code: 128, stdout: [], stderr: encode(nonGitZh) }),
    operate: async () => ({ error: nonGitZh }),
  }, (next) => { state = next; });
  await m.refresh();
  expect(state.notGitRepo).toBe(true);
  expect(state.error).toBe("This folder is outside a Git repository.");
});
