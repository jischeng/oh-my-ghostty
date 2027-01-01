import { expect, test } from "nsh/test";
import { cliQuery, configuredHosts, discover, readPatch, type Run } from "../src/extensions/forge/cli";
import { createInbox, type Source } from "../src/extensions/forge/inbox";
import { groups, matches, reference } from "../src/extensions/forge/list";
import { ForgeError, type Item, type Page, type Repository } from "../src/extensions/forge/model";

const repo: Repository = { remote: "origin", provider: "github", host: "github.com", path: "team/one" };
const other: Repository = { remote: "upstream", provider: "gitlab", host: "gitlab.com", path: "team/two" };
const item: Item = {
  kind: "pr", number: 17, title: "修复 Clipboard", author: "Ada", updated: "", labels: ["macOS"],
  assignees: ["Jane"], status: "review", head: "fix/copy", base: "main",
};
const bytes = (s: string) => [...new TextEncoder().encode(s)];
const result = (s: string, code = 0) => ({ code, stdout: bytes(code ? "" : s), stderr: bytes(code ? s : "") });

test("discovery never runs a CLI for unsupported remotes or accepts invalid settings", async () => {
  const hosts = configuredHosts("GIT.Example.org", "lab.example.org, glab.example.org")!;
  expect(hosts.size).toBe(3);
  expect(hosts.get("git.example.org")).toBe("github");
  for (const host of ["example", "github.com", "ssh.github.com", "https://company.example", "x.y.org/path", "glab.example.org"]) {
    expect(configuredHosts(host, "glab.example.org")).toBe(null);
  }
  const calls: string[][] = [];
  const run: Run = async args => {
    calls.push(args);
    return result("origin\t/home/me/project.git (fetch)\nupstream\tgit@lab.example.org:team/two.git (fetch)\n");
  };
  await expect(discover(run, new Map())).rejects.toMatchObject({ problem: "noRemote" });
  expect(await discover(run, hosts)).toEqual([{ ...other, host: "lab.example.org" }]);
  expect(calls.map(args => args[0])).toEqual(["git", "git"]);
  await expect(discover(async () => result("fatal: not a git repository", 128), hosts)).rejects.toMatchObject({ problem: "notRepo" });
});

test("CLI process errors are safe and actionable, including remote stale targets", async () => {
  const cases = [
    [127, "not found", "missing"], [4, "", "auth"], [1, "please run: gh auth login", "auth"],
    [1, "glab: 401 Unauthorized (HTTP 401)", "auth"], [1, "404 Not Found", "denied"], [1, "gh: Not Found (HTTP 404)", "denied"],
    [1, "403 rate limit exceeded", "rate"], [1, "unexpected EOF", "connection"],
  ] as const;
  for (const [code, error, expected] of cases) {
    const query = cliQuery(async () => result(error + " token=top_secret", code), true);
    await expect(query(["gh", "api"])).rejects.toMatchObject({ problem: expected, message: expected });
  }
  for (const [raw, expected] of [["not JSON", "invalid"], [JSON.stringify({ errors: [{ message: "secret" }] }), "invalid"]]) {
    await expect(cliQuery(async () => result(raw), true)(["glab", "api"])).rejects.toMatchObject({ problem: expected });
  }
  for (const [type, expected] of [["RATE_LIMITED", "rate"], ["UNAUTHENTICATED", "auth"], ["FORBIDDEN", "denied"]]) {
    const query = cliQuery(async () => result(JSON.stringify({ errors: [{ type, message: "private" }] })), true);
    await expect(query(["gh", "api"])).rejects.toMatchObject({ problem: expected, message: expected });
  }
  await expect(cliQuery(async () => null, true)(["gh"])).rejects.toMatchObject({ problem: "unavailable" });
  for (const [reason, expected] of [["Pane command timed out", "timeout"], ["Pane command output exceeded 1 MiB", "large"]]) {
    const query = cliQuery(async () => { throw new Error(reason); }, true);
    await expect(query(["gh"])).rejects.toMatchObject({ problem: expected });
  }
});

test("nonzero CLI exits distinguish permission, schema and rate errors without exposing response text", async () => {
  for (const [message, type, expected] of [
    ["gh: GraphQL request failed", "RATE_LIMITED", "rate"],
    ["gh: Resource not accessible by integration", "FORBIDDEN", "denied"],
    ["gh: GraphQL request failed", "GRAPHQL_VALIDATION_FAILED", "invalid"],
    ["gh: Field 'statusCheckRollup' doesn't exist on type 'PullRequest'", "", "invalid"],
    ["unexpected EOF", "", "connection"],
  ]) {
    const stdout = type ? JSON.stringify({ errors: [{ type, message: "do_not_show" }] }) : "do_not_show";
    const query = cliQuery(async () => ({ ...result(message, 1), stdout: bytes(stdout) }), true);
    await expect(query(["gh", "api", "graphql"])).rejects.toMatchObject({ problem: expected, message: expected });
  }
});

test("provider arguments never become shell source", async () => {
  const args = ["gh", "api", "graphql", "-f", "after=$(false); echo do-not-run"];
  const query = cliQuery(async (argv, timeout) => {
    expect(timeout).toBe(20000);
    expect(argv.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(argv[2].includes("do-not-run")).toBe(false);
    expect(argv.slice(4)).toEqual(args);
    return result('{"data":{}}');
  }, true);
  expect(await query(args)).toEqual({ data: {} });
});

test("local filters combine words across metadata and count assignments separately", () => {
  expect(matches(item, "@ada   #17 macos Copy @jane 修复")).toBe(true);
  expect(matches(item, "#19")).toBe(false);
  expect(reference(other, item)).toBe("!17");
  expect(reference(repo, item)).toBe("#17");
  const issue: Item = { ...item, kind: "issue", status: "open" };
  expect(reference(other, issue)).toBe("#17");
  expect(groups("issue", [issue, { ...issue, assignees: [] }, { ...issue, status: "closed" }], "all")).toEqual([
    { key: "all", count: 3 }, { key: "unassigned", count: 1 }, { key: "assigned", count: 1 }, { key: "closed", count: 1 },
  ]);
});

function deferred<T>() {
  let resolve!: (data: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  let active = true;
  const queue: Array<Promise<Page>> = [];
  const calls: string[] = [];
  const source: Source = {
    current: () => active,
    async patch() { throw new Error("unexpected patch"); },
    discover: async () => [repo, other],
    provider: r => ({
      async list(kind, scope, cursor) {
        calls.push([r.remote, kind, scope, cursor].join("/"));
        const page = queue.shift();
        if (!page) throw new ForgeError("rate");
        return page;
      },
      async detail() { throw new Error("unexpected detail"); },
      async discussion() { throw new Error("unexpected discussion"); },
    }),
  };
  return { queue, calls, box: createInbox(source), detach() { active = false; } };
}

test("a late page cannot replace a different remote or kind with the same number", async () => {
  const { box, calls, queue } = fixture();
  const pending = deferred<Page>();
  queue.push(Promise.resolve({ items: [item] }), pending.promise, Promise.resolve({ items: [{ ...item, kind: "issue", title: "new" }] }));
  await box.refresh();
  const old = box.select({ scope: "all" });
  expect(box.rows()).toEqual([]);
  await box.select({ repo: other, kind: "issue" });
  pending.resolve({ items: [item] });
  await old;
  expect(calls).toEqual(["origin/pr/open/", "origin/pr/all/", "upstream/issue/all/"]);
  expect(box.rows()[0].title).toBe("new");
  expect(box.repo()).toBe(other);
  expect(box.loading()).toBe(false);
});

test("pagination is single-flight, keeps rows after failure and deduplicates updates", async () => {
  const { box, queue, calls } = fixture();
  queue.push(Promise.resolve({ items: [item], next: "2" }));
  await box.refresh();
  await box.more();
  expect(box.error()).toBe("rate");
  expect(box.rows()).toEqual([item]);
  const pending = deferred<Page>();
  queue.push(pending.promise);
  const loading = box.more();
  await box.more();
  pending.resolve({ items: [{ ...item, title: "updated" }, { ...item, number: 19 }] });
  await loading;
  expect(calls).toEqual(["origin/pr/open/", "origin/pr/open/2", "origin/pr/open/2"]);
  expect(box.rows().map(row => row.title)).toEqual(["updated", item.title]);
  expect(box.error()).toBe(null);
  expect(box.next()).toBeUndefined();
});

test("an issue list cannot inherit the PR-only merged scope", async () => {
  const { box, calls, queue } = fixture();
  queue.push(...[1, 2, 3].map(() => Promise.resolve({ items: [] })));
  await box.refresh();
  await box.select({ scope: "merged" });
  await box.select({ kind: "issue" });
  expect(box.scope()).toBe("open");
  expect(calls).toEqual(["origin/pr/open/", "origin/pr/merged/", "origin/issue/open/"]);
});

test("closing or switching panes during discovery cannot start a provider read", async () => {
  for (const mode of ["close", "detach"]) {
    const { box, calls, detach } = fixture();
    const request = box.refresh();
    if (mode === "close") box.dispose();
    else detach();
    await request;
    await box.refresh();
    expect(calls).toEqual([]);
    expect(box.repo()).toBe(null);
  }
});

test("patches are GET requests for the selected review, not local diffs", async () => {
  const calls: string[][] = [];
  const run: Run = async args => { calls.push(args); return result("diff --git a/x b/x\n"); };
  await readPatch(run, false, repo, item);
  await readPatch(run, false, other, item);
  expect(calls[0]).toEqual(["gh", "api", "--hostname", "github.com", "--method", "GET", "-H", "Accept: application/vnd.github.diff", "repos/team/one/pulls/17"]);
  expect(calls[1]).toEqual(["glab", "api", "--hostname", "gitlab.com", "--method", "GET", "projects/team%2Ftwo/merge_requests/17/raw_diffs"]);
  await expect(readPatch(run, false, other, { ...item, kind: "issue" })).rejects.toMatchObject({ problem: "invalid" });
  await expect(readPatch(async () => result("not a patch"), false, repo, item)).rejects.toMatchObject({ problem: "invalid" });
  expect(calls.length).toBe(2);
});
