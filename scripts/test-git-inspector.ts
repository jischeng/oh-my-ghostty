// Run with bun scripts/test-git-inspector.ts. Only touches a disposable worktree.
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repository } from "../src/extensions/git/repository";

const base = mkdtempSync(join(tmpdir(), "omg git "));
const cwd = join(base, "project with spaces");
const sub = join(cwd, "sub");
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", HOME: base };
for (const key of Object.keys(env)) {
  if (key.startsWith("GIT_") && !["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"].includes(key)) delete env[key];
}
const git = (...args: string[]) => execFileSync("git", args, { cwd, env });
const query = repository(async ([exe, ...args]) => {
  const result = spawnSync(exe, args, { cwd: sub, env });
  if (result.error) throw result.error;
  return { code: result.status ?? -1, stdout: [...result.stdout], stderr: [...result.stderr] };
});
try {
  mkdirSync(sub, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "git-test@example.invalid");
  git("config", "user.name", "Git Fixture");
  const path = "字 符\n*.txt";
  const file = join(cwd, path);
  writeFileSync(file, "initial\n");
  git("add", "--", path);
  let status = await query.status();
  assert.deepEqual(await query.history(status), []);
  assert((await query.patch(status, status.changes[0]!)).some((r) => r.text === "+initial"));
  git("commit", "-qm", "Initial file");
  git("branch", "topic");
  git("config", "diff.external", "false");
  git("config", "diff.relative", "true");
  writeFileSync(file, "staged\n");
  git("add", "--", path);
  writeFileSync(file, "working\n");
  writeFileSync(join(cwd, "-untracked"), "new line\n");
  writeFileSync(join(sub, "binary"), new Uint8Array([0, 1, 2]));
  status = await query.status();
  assert.equal(status.branch, "main");
  assert.equal(status.changes.length, 4);
  for (const [area, pathName, expected] of [
    ["staged", path, "+staged"], ["working", path, "+working"],
    ["untracked", "-untracked", "+new line"], ["untracked", "sub/binary", "Binary files"],
  ]) {
    const item = status.changes.find((f) => f.area === area && f.path === pathName);
    assert(item, JSON.stringify(status));
    const patch = await query.patch(status, item);
    assert(patch.some((r) => r.text.includes(expected)), JSON.stringify(patch));
  }
  const commits = await query.history(status);
  assert.equal(commits[0]?.subject, "Initial file");
  assert((await query.patch(status, commits[0]!)).some((l) => l.text === "+initial"));
  git("add", "-A");
  git("commit", "-qm", "Second change");
  renameSync(file, join(cwd, "moved.txt"));
  git("add", "-A");
  status = await query.status();
  assert.equal(status.changes[0]?.from, path);
  assert((await query.patch(status, status.changes[0]!)).some((r) => r.text.includes("rename to")));
  assert.deepEqual((await query.history(status)).map((r) => r.subject), ["Second change", "Initial file"]);
  git("commit", "-qm", "Rename");
  git("checkout", "--detach", "-q");
  status = await query.status();
  assert.equal(status.changes.length, 0);
  assert(status.branch.startsWith("HEAD · "));
  git("init", "-qb", "second", "nested");
  writeFileSync(join(cwd, "nested", "file"), "nested source");
  status = await query.status();
  assert.equal(status.changes[0]?.path, "nested");
  assert(status.changes[0]?.directory);
  assert.deepEqual(await query.patch(status, status.changes[0]!), []);
  console.log("Git inspector: real status, subdirectory, staged/working, untracked, binary, rename, detached HEAD, history and diffs passed.");
} finally {
  rmSync(base, { recursive: true, force: true });
}

// Explicit opt-in: only the runtime branch has a trusted pane execution API.
if (process.argv.includes("--ui")) {
  const root = mkdtempSync(join(tmpdir(), "omg-ui-"));
  const testDir = mkdtempSync(join(process.cwd(), "tests", "git-live-"));
  try {
    const work = join(root, "repo");
    const nested = join(work, "sub");
    mkdirSync(nested, { recursive: true });
    const file = join(work, "ready.md");
    const fixtureEnv = { ...env, HOME: root };
    const run = (...args: string[]) => execFileSync("git", args, { cwd: work, env: fixtureEnv });
    run("init", "-qb", "panel-check");
    writeFileSync(file, "line before\n");
    run("add", "ready.md");
    run("-c", "user.name=Git Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Independent inspector check");
    writeFileSync(file, "line after\n");
    const test = join(testDir, "live.test.tsx");
    const template = await Bun.file("tests/git/live.tsx").text();
    writeFileSync(test, template.replace('"__OMG_GIT_FIXTURE__"', JSON.stringify(nested)));
    execFileSync("nsh", ["test", test], {
      stdio: "inherit",
      env: { ...env, HOME: process.env.HOME, NEX_NO_DAEMON: "1", NEX_REX_LISTEN: "none",
        NEX_SHELL: "/bin/sh", NEX_HOME: join(root, "runtime"), XDG_CONFIG_HOME: join(root, "config") },
    });
  } finally {
    rmSync(testDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}
