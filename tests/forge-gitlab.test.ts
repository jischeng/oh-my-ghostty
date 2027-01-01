import { expect, test } from "nsh/test";
import { gitlab } from "../src/extensions/forge/gitlab";
import { ForgeError, PAGE_SIZE, type Repository } from "../src/extensions/forge/model";

const repo: Repository = {
  remote: "git@gitlab.example.com:team/sub/service.git",
  provider: "gitlab",
  host: "gitlab.example.com",
  path: "team/sub/service",
};

type Call = string[];
function fake(responses: unknown[]) {
  const calls: Call[] = [];
  const query = async (argv: string[]) => {
    calls.push([...argv]);
    if (calls.length > responses.length) throw new Error("unexpected call");
    return responses[calls.length - 1];
  };
  return { calls, query };
}

function expectGlabArgv(argv: string[]) {
  expect(argv.slice(0, 6)).toEqual([
    "glab",
    "api",
    "--hostname",
    "gitlab.example.com",
    "--method",
    "GET",
  ]);
}

function param(argv: string[], key: string): string | undefined {
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] !== "-f") continue;
    const value = argv[index + 1] || "";
    if (value.startsWith(`${key}=`)) return value.slice(key.length + 1);
  }
  return undefined;
}

function mr(overrides: Record<string, unknown> = {}) {
  return {
    iid: 7,
    title: "Improve search",
    state: "opened",
    author: { username: "lin" },
    updated_at: "2027-01-01T10:00:00Z",
    labels: ["ui"],
    assignees: [{ username: "wei" }],
    source_branch: "feature/search",
    target_branch: "main",
    user_notes_count: 3,
    ...overrides,
  };
}

function issue(overrides: Record<string, unknown> = {}) {
  return {
    iid: 12,
    title: "Crash on resize",
    state: "opened",
    author: { username: "lin" },
    updated_at: "2027-01-01T09:00:00Z",
    labels: ["bug"],
    assignees: [],
    ...overrides,
  };
}

test("list issues encodes host and subgroup project path with updated_at desc pagination", async () => {
  const { calls, query } = fake([[issue()]]);
  const provider = gitlab(repo, query);
  const page = await provider.list("issue", "open");
  expect(page.next).toBeUndefined();
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toEqual({
    kind: "issue",
    number: 12,
    title: "Crash on resize",
    author: "lin",
    updated: "2027-01-01T09:00:00Z",
    labels: ["bug"],
    assignees: [],
    status: "open",
  });
  expect(calls).toHaveLength(1);
  const argv = calls[0];
  expectGlabArgv(argv);
  expect(argv[6]).toBe("projects/team%2Fsub%2Fservice/issues");
  expect(param(argv, "state")).toBe("opened");
  expect(param(argv, "order_by")).toBe("updated_at");
  expect(param(argv, "sort")).toBe("desc");
  expect(param(argv, "per_page")).toBe(String(PAGE_SIZE));
  expect(param(argv, "page")).toBe("1");
});

test("list merge requests maps scopes and merged and closed are distinct", async () => {
  const { calls, query } = fake([
    [mr({ state: "closed", iid: 1 })],
    [mr({ state: "closed", iid: 1 })],
    [mr({ state: "merged", iid: 2 }), mr({ state: "closed", iid: 3 })],
    [mr({ state: "merged", iid: 2 })],
  ]);
  const provider = gitlab(repo, query);

  const closed = await provider.list("pr", "closed");
  expect(param(calls[0], "state")).toBe("closed");
  expect(calls[0][6]).toBe("projects/team%2Fsub%2Fservice/merge_requests");
  expect(closed.items[0]).toMatchObject({ kind: "pr", number: 1, status: "closed" });

  await provider.list("pr", "open");
  expect(param(calls[1], "state")).toBe("opened");

  const all = await provider.list("pr", "all");
  expect(param(calls[2], "state")).toBe("all");
  expect(all.items.map((item) => item.status)).toEqual(["merged", "closed"]);
  expect(all.items[0]).toMatchObject({ number: 2, head: "feature/search", base: "main", comments: 3 });
  const merged = await provider.list("pr", "merged");
  expect(param(calls[3], "state")).toBe("merged");
  expect(merged.items[0].status).toBe("merged");
});

test("list paginates with PAGE_SIZE and carries cursor as page", async () => {
  const rows = Array.from({ length: PAGE_SIZE }, (_, index) => issue({ iid: index + 1 }));
  const { calls, query } = fake([rows, [issue({ iid: 99 })] , rows]);
  const provider = gitlab(repo, query);

  const first = await provider.list("issue", "open");
  expect(first.items).toHaveLength(PAGE_SIZE);
  expect(first.next).toBe("2");

  const second = await provider.list("issue", "open", first.next);
  expect(param(calls[1], "page")).toBe("2");
  expect(second.next).toBeUndefined();
  expect(second.items.map((item) => item.number)).toEqual([99]);

  await expect(provider.list("issue", "open", "0")).rejects.toMatchObject({ problem: "invalid" });
  await expect(provider.list("issue", "open", "abc")).rejects.toMatchObject({ problem: "invalid" });
  expect(calls).toHaveLength(2);
});

test("list rejects invalid scope, kind and response shapes", async () => {
  const { query } = fake([{}, "nope", 1, null, [null], [{ title: "no iid" }], [issue({ iid: 0 })] , [issue({ iid: 1.5 })] , [issue({ iid: -2 })]]);
  const provider = gitlab(repo, query);

  await expect(provider.list("pr", "bogus" as never)).rejects.toMatchObject({ problem: "invalid" });
  await expect(provider.list("other" as never, "open")).rejects.toMatchObject({ problem: "invalid" });
  for (let index = 0; index < 9; index++) {
    await expect(provider.list("issue", "open")).rejects.toMatchObject({ problem: "invalid" });
  }
  let badPath: unknown;
  try {
    gitlab({ ...repo, path: "" }, query);
  } catch (error) {
    badPath = error;
  }
  expect(badPath instanceof ForgeError).toBe(true);
  expect((badPath as ForgeError).problem).toBe("invalid");
});

test("merge request status prefers detailed_merge_status and stays conservative", async () => {
  const batch = [
    mr({ iid: 1, detailed_merge_status: "mergeable" }),
    mr({ iid: 2, detailed_merge_status: "mergeable", draft: true }),
    mr({ iid: 3, detailed_merge_status: "draft" }),
    mr({ iid: 4, detailed_merge_status: "conflict" }),
    mr({ iid: 5, detailed_merge_status: "requested_changes" }),
    mr({ iid: 6, detailed_merge_status: "not_approved", approved: true }),
    mr({ iid: 7, detailed_merge_status: "blocked_status" }),
    mr({ iid: 8, detailed_merge_status: "unchecked" }),
    mr({ iid: 9, title: "Draft: tune cache" }),
    mr({ iid: 10, detailed_merge_status: "mergeable", has_conflicts: true }),
  ];
  const { query: batchQuery } = fake([batch]);
  const page = await gitlab(repo, batchQuery).list("pr", "open");
  const byNumber = Object.fromEntries(page.items.map((item) => [item.number, item]));
  expect(byNumber[1]).toMatchObject({ status: "ready" });
  expect(byNumber[2]).toMatchObject({ status: "draft" });
  expect(byNumber[3]).toMatchObject({ status: "draft" });
  expect(byNumber[4]).toMatchObject({ status: "conflict" });
  expect(byNumber[5]).toMatchObject({ status: "changes", review: "changes" });
  expect(byNumber[6]).toMatchObject({ status: "review", review: "required" });
  expect(byNumber[6].status).not.toBe("ready");
  expect(byNumber[7]).toMatchObject({ status: "blocked" });
  expect(byNumber[8]).toMatchObject({ status: "unknown" });
  expect(byNumber[9]).toMatchObject({ status: "draft" });
  expect(byNumber[10]).toMatchObject({ status: "conflict" });
});

test("merge request falls back conservatively without detailed_merge_status", async () => {
  const batch = [
    mr({ iid: 1, merge_status: "can_be_merged" }),
    mr({ iid: 2, merge_status: "cannot_be_merged" }),
    mr({ iid: 3, has_conflicts: true, merge_status: "can_be_merged" }),
    mr({ iid: 4, blocking_discussions_resolved: false, merge_status: "can_be_merged" }),
    mr({ iid: 5 }),
    mr({ iid: 6, state: "merged" }),
    mr({ iid: 7, state: "closed" }),
    mr({ iid: 8, state: "weird", detailed_merge_status: "mergeable" }),
    mr({ iid: 9, work_in_progress: true }),
    mr({ iid: 10, detailed_merge_status: "mergeable", approved: true }),
  ];
  const page = await gitlab(repo, fake([batch]).query).list("pr", "open");
  expect(page.items.map((item) => item.status)).toEqual([
    "unknown",
    "blocked",
    "conflict",
    "blocked",
    "unknown",
    "merged",
    "closed",
    "unknown",
    "draft",
    "ready",
  ]);
  expect(page.items[9].review).toBe("approved");
});

test("GitLab shows a passing pipeline and the separate reason a merge is blocked", async () => {
  const { query } = fake([[mr({ detailed_merge_status: "discussions_not_resolved", blocking_discussions_resolved: false,
    changes_count: "2", pipeline: { status: "failed" }, head_pipeline: { status: "success" } }),
    mr({ iid: 8, detailed_merge_status: "need_rebase", changes_count: "1000+", pipeline: { status: "running" } })]]);
  const { items } = await gitlab(repo, query).list("pr", "open");
  expect(items[0]).toMatchObject({ status: "blocked", blocker: "discussion", check: "passed", files: 2 });
  expect(items[1]).toMatchObject({ status: "blocked", blocker: "behind", check: "pending" });
  expect(items[1].files).toBeUndefined();
});

test("detail fetches by iid, validates iid and returns sanitized body", async () => {
  const { calls, query } = fake([
    mr({ iid: 7, detailed_merge_status: "not_approved", description: "Line\u0000 one\u0007\nLine two" }),
    issue({ iid: 12, state: "closed", description: null }),
  ]);
  const provider = gitlab(repo, query);

  const pr = await provider.detail({
    kind: "pr",
    number: 7,
    title: "",
    author: "",
    updated: "",
    labels: [],
    assignees: [],
    status: "ready",
  });
  expect(calls[0][6]).toBe("projects/team%2Fsub%2Fservice/merge_requests/7");
  expect(pr).toMatchObject({ number: 7, kind: "pr", status: "review", review: "required", body: "Line one\nLine two" });

  const closed = await provider.detail({
    kind: "issue",
    number: 12,
    title: "",
    author: "",
    updated: "",
    labels: [],
    assignees: [],
    status: "open",
  });
  expect(calls[1][6]).toBe("projects/team%2Fsub%2Fservice/issues/12");
  expect(closed).toMatchObject({ number: 12, status: "closed", body: "" });
});

test("detail rejects mismatched iid and malformed payloads", async () => {
  const item = {
    kind: "pr" as const,
    number: 7,
    title: "",
    author: "",
    updated: "",
    labels: [],
    assignees: [],
    status: "ready" as const,
  };
  const cases: unknown[] = [
    mr({ iid: 8 }),
    mr({ iid: "7" }),
    mr({ title: "" }),
    mr({ updated_at: null }),
    mr({ iid: 7, description: { raw: "x" } }),
    [],
    null,
  ];
  for (const payload of cases) {
    const provider = gitlab(repo, fake([payload]).query);
    await expect(provider.detail(item)).rejects.toMatchObject({ problem: "invalid" });
  }
});

const threadItem = {
  kind: "pr" as const, number: 7, title: "", author: "", updated: "", labels: [], assignees: [], status: "unknown" as const,
};
const note = { author: { username: "zoe" }, createdAt: "2027-01-01T12:00:00Z", body: "Hello", system: false };
function thread(nodes: unknown[], partial = false, iid = "7") {
  const target = { iid, notes: { pageInfo: { hasPreviousPage: partial }, nodes } };
  return { data: { project: { mergeRequest: target, issue: target } } };
}

test("discussion is a bounded read of public notes, excluding system events", async () => {
  const { calls, query } = fake([thread([{ ...note, system: true }, note]), thread([note], true)]);
  const provider = gitlab(repo, query);
  const result = await provider.discussion(threadItem);
  expect(calls[0].slice(0, 5)).toEqual(["glab", "api", "--hostname", "gitlab.example.com", "graphql"]);
  expect(param(calls[0], "query")).toContain("mergeRequest(iid:$iid)");
  expect(param(calls[0], "query")).toContain("notes(last:50)");
  expect(param(calls[0], "project")).toBe("team/sub/service");
  expect(param(calls[0], "iid")).toBe("7");
  expect(result).toEqual({ partial: false, entries: [{ author: "zoe", at: note.createdAt, body: "Hello" }] });
  expect((await provider.discussion({ ...threadItem, kind: "issue" })).partial).toBe(true);
  expect(param(calls[1], "query")).toContain("issue(iid:$iid)");
  expect(calls).toHaveLength(2);
});

test("GitLab preserves positions and resolution on code review notes", async () => {
  const row = { ...note, resolvable: true, resolved: false, position: { filePath: "src/old.rs", newLine: null, oldLine: 5 } };
  const result = await gitlab(repo, fake([thread([row])]).query).discussion(threadItem);
  expect(result.entries[0]).toMatchObject({ path: "src/old.rs", line: 5, resolved: false });
});

test("discussion rejects mismatched numbers, missing data and broken notes", async () => {
  for (const payload of [null, {}, { errors: [{}] }, thread([], false, "8"), thread([{ ...note, body: null }]),
    thread([{ ...note, createdAt: "broken" }]), thread(Array(51).fill(note))]) {
    const provider = gitlab(repo, fake([payload]).query);
    await expect(provider.discussion(threadItem)).rejects.toMatchObject({ problem: "invalid" });
  }
});
