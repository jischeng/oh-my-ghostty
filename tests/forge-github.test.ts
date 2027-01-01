import { expect, test } from "nsh/test";
import { github } from "../src/extensions/forge/github";
import { ForgeError, type Repository } from "../src/extensions/forge/model";

const repo: Repository = {
  remote: "origin",
  provider: "github",
  host: "github.com",
  path: "acme/widgets",
};

function repoData(kind: "pr" | "issue") {
  return {
    data: {
      repository: {
        [kind === "pr" ? "pullRequests" : "issues"]: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{
            number: 7,
            title: "Finish \u202e release",
            author: { login: "alice" },
            updatedAt: "2026-01-01T00:00:00Z",
            labels: { nodes: [{ name: "bug" }] },
            assignees: { nodes: [{ login: "bob" }] },
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: "APPROVED",
            headRefName: "fix/release",
            baseRefName: "main",
            additions: 12,
            deletions: 3,
            changedFiles: 2,
            totalCommentsCount: 4,
          }],
        },
      },
    },
  };
}

test("GitHub list scopes, ordering, pagination and argv", async () => {
  const calls: string[][] = [];
  const provider = github(repo, async (argv) => {
    calls.push(argv);
    return repoData("pr");
  });
  const page = await provider.list("pr", "closed", "cursor-2");
  expect(page.next).toBeUndefined();
  expect(page.items).toMatchObject([{
    kind: "pr",
    number: 7,
    title: "Finish release",
    status: "ready",
    review: "approved",
    head: "fix/release",
    base: "main",
    additions: 12,
    deletions: 3,
    files: 2,
    comments: 4,
  }]);
  expect(calls).toHaveLength(1);
  const argv = calls[0]!;
  expect(argv.slice(0, 5)).toEqual(["gh", "api", "--hostname", "github.com", "graphql"]);
  expect(argv.filter((arg) => arg.startsWith("owner="))).toEqual(["owner=acme"]);
  expect(argv).toContain("name=widgets");
  expect(argv.join(" ")).toContain("first:20");
  expect(argv).toContain("cursor=cursor-2");
  expect(argv.some((arg) => arg.startsWith("query=") && arg.includes("UPDATED_AT") && arg.includes("DESC"))).toBe(true);
  expect(argv.join(" ")).toContain("[CLOSED]");
  await provider.list("pr", "merged");
  expect(calls[1].join(" ")).toContain("[MERGED]");
  expect(argv.some((arg) => arg.startsWith("query=") && arg.includes("orderBy"))).toBe(true);
});

test("GitHub list returns next cursor only with a valid endCursor", async () => {
  const provider = github(repo, async () => ({
    data: {
      repository: {
        issues: {
          pageInfo: { hasNextPage: true, endCursor: "next-token" },
          nodes: [],
        },
      },
    },
  }));
  expect(await provider.list("issue", "open")).toEqual({ items: [], next: "next-token" });
  for (const pageInfo of [
    { hasNextPage: true, endCursor: null },
    { hasNextPage: true, endCursor: "bad\nvalue" },
    { hasNextPage: true, endCursor: "x".repeat(4097) },
    { hasNextPage: true },
    { hasNextPage: "true", endCursor: "x" },
    { hasNextPage: false, endCursor: 4 },
  ]) {
    const malformed = github(repo, async () => ({
      data: { repository: { issues: { pageInfo, nodes: [] } } },
    }));
    await expect(malformed.list("issue", "all")).rejects.toMatchObject({ problem: "invalid" });
  }
});

test("GitHub maps draft, conflict, changes, review and closed/merged PR states conservatively", async () => {
  const cases: Array<[string, Record<string, unknown>, string, string | undefined]> = [
    ["OPEN", { isDraft: true, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "APPROVED" }, "draft", "approved"],
    ["OPEN", { isDraft: false, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, "conflict", undefined],
    ["OPEN", { isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "CHANGES_REQUESTED" }, "changes", "changes"],
    ["OPEN", { isDraft: false, mergeable: "UNKNOWN", mergeStateStatus: "CLEAN", reviewDecision: "REVIEW_REQUIRED" }, "review", "required"],
    ["OPEN", { isDraft: false, mergeable: "UNKNOWN", mergeStateStatus: "BLOCKED" }, "blocked", undefined],
    ["OPEN", { isDraft: false, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }, "unknown", undefined],
    ["CLOSED", { isDraft: true, mergeStateStatus: "DIRTY" }, "closed", undefined],
    ["MERGED", { mergeable: "CONFLICTING" }, "merged", undefined],
  ];
  for (const [state, fields, status, review] of cases) {
    const provider = github(repo, async () => ({
      data: { repository: { pullRequest: {
        number: 1, title: "PR", author: null, updatedAt: "2026-01-01T00:00:00Z",
        labels: { nodes: [] }, assignees: { nodes: [] }, state, body: "", comments: { totalCount: 0 }, ...fields,
      } } },
    }));
    const detail = await provider.detail({ kind: "pr", number: 1, title: "", author: "", updated: "", labels: [], assignees: [], status: "unknown" });
    expect(detail.status).toBe(status);
    expect(detail.review).toBe(review);
    expect(detail.body).toBe("");
  }
});

test("GitHub keeps checks, approval and an outdated branch separate", async () => {
  const row = repoData("pr").data.repository.pullRequests!.nodes[0]!;
  const provider = github(repo, async () => ({ data: { repository: { pullRequest: {
    ...row, body: "", mergeStateStatus: "BEHIND", statusCheckRollup: { state: "SUCCESS" },
  } } } }));
  const item = await provider.detail({ kind: "pr", number: 7, title: "", author: "", updated: "", labels: [], assignees: [], status: "open" });
  expect(item).toMatchObject({ review: "approved", check: "passed", status: "blocked", blocker: "behind" });
});

test("GitHub gets detail and discussion on demand without N+1", async () => {
  const calls: string[][] = [];
  const provider = github(repo, async (argv) => {
    calls.push(argv);
    const fields = argv.find((arg) => arg.startsWith("query="))!;
    if (fields.includes("pullRequest(number") && fields.includes("reviews(last")) {
      return {
        data: { repository: { pullRequest: {
          number: 7,
          reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
          comments: {
            pageInfo: { hasPreviousPage: false },
            nodes: [
              { author: { login: "alice" }, createdAt: "2026-01-02T00:00:00Z", body: "first" },
              { author: { login: "bob" }, createdAt: "2026-01-04T00:00:00Z", body: "second" },
            ],
          },
          reviews: {
            pageInfo: { hasPreviousPage: false },
            nodes: [
              { author: { login: "carol" }, submittedAt: "2026-01-03T00:00:00Z", state: "CHANGES_REQUESTED", body: "fix" },
              { author: { login: "dave" }, submittedAt: null, createdAt: "2026-01-05T00:00:00Z", state: "APPROVED", body: "ok" },
            ],
          },
        } } },
      };
    }
    if (fields.includes("pullRequest(number")) {
      return { data: { repository: { pullRequest: {
        number: 7, title: "PR", author: { login: "alice" }, updatedAt: "2026-01-01T00:00:00Z",
        labels: { nodes: [] }, assignees: { nodes: [] }, state: "OPEN", comments: { totalCount: 0 }, body: "Body\nline",
      } } } };
    }
    throw new Error("unexpected query");
  });
  const item = { kind: "pr" as const, number: 7, title: "", author: "", updated: "", labels: [], assignees: [], status: "unknown" as const };
  const detail = await provider.detail(item);
  expect(detail).toMatchObject({ kind: "pr", number: 7, body: "Body\nline" });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("number=7");
  const discussion = await provider.discussion(item);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toContain("number=7");
  expect(calls[1].join(" ")).toContain("comments(last: 30)");
  expect(discussion.entries.map((entry) => entry.author)).toEqual(["alice", "carol", "bob", "dave"]);
  expect(discussion.entries.map((entry) => entry.review)).toEqual([undefined, "changes", undefined, "approved"]);
  expect(discussion.partial).toBe(false);
});

test("GitHub reports partial discussions accurately and handles issue threads", async () => {
  const provider = github(repo, async (argv) => {
    const fields = argv.find((arg) => arg.startsWith("query="))!;
    if (fields.includes("reviews(last")) {
      return { data: { repository: { pullRequest: {
        number: 1, reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
        comments: { pageInfo: { hasPreviousPage: true }, nodes: [{ author: { login: "a" }, createdAt: "2026-01-01T00:00:00Z", body: "c" }] },
        reviews: { pageInfo: { hasPreviousPage: false }, nodes: [{ author: { login: "b" }, createdAt: "2026-01-02T00:00:00Z", state: "PENDING", body: "" }] },
      } } } };
    }
    return { data: { repository: { issue: {
      number: 2,
      comments: { pageInfo: { hasPreviousPage: true }, nodes: [{ author: { login: "a" }, createdAt: "2026-01-02T00:00:00Z", body: "c" }] },
    } } } };
  });
  const pr = await provider.discussion({ kind: "pr", number: 1, title: "", author: "", updated: "", labels: [], assignees: [], status: "open" });
  expect(pr.entries).toHaveLength(1);
  expect(pr.partial).toBe(true);
  const issue = await provider.discussion({ kind: "issue", number: 2, title: "", author: "", updated: "", labels: [], assignees: [], status: "open" });
  expect(issue.entries).toHaveLength(1);
  expect(issue.partial).toBe(true);
});

test("GitHub exposes submitted inline replies, their thread state and partial history", async () => {
  const empty = { nodes: [], pageInfo: { hasPreviousPage: false } };
  const comment = { state: "SUBMITTED", createdAt: "2027-01-01T10:00:00Z", body: "Check this line", author: { login: "kai" } };
  const thread = {
    path: "src/ui.ts", line: null, originalLine: 17, isResolved: true, isOutdated: true,
    comments: { pageInfo: { hasPreviousPage: true }, nodes: [comment, { ...comment, body: "draft", state: "PENDING" }] },
  };
  const provider = github(repo, async () => ({
    data: { repository: { pullRequest: {
      number: 1, comments: empty, reviews: empty, reviewThreads: { ...empty, nodes: [thread] },
    } } },
  }));
  const result = await provider.discussion({
    kind: "pr", number: 1, title: "", author: "", updated: "", labels: [], assignees: [], status: "unknown",
  });
  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]).toMatchObject({ body: "Check this line", path: "src/ui.ts", line: 17, resolved: true, outdated: true });
  expect(result.partial).toBe(true);
});

test("GitHub treats GraphQL errors and malformed payloads as invalid", async () => {
  const cases: Array<() => unknown> = [
    () => ({ errors: [{ message: "denied" }] }),
    () => ({ data: null }),

    () => ({ data: { repository: { issues: { pageInfo: { hasNextPage: false }, nodes: [{}] } } } }),
    () => ({ data: { repository: { issues: { pageInfo: false, nodes: [] } } } }),
    () => ({ data: { repository: { issues: { pageInfo: { hasNextPage: false }, nodes: "oops" } } } }),
  ];
  for (const make of cases) {
    const provider = github(repo, async () => make());
    await expect(provider.list("issue", "open")).rejects.toMatchObject({ problem: "invalid" });
  }
  const hidden = github(repo, async () => ({ data: { repository: null } }));
  await expect(hidden.list("issue", "open")).rejects.toMatchObject({ problem: "denied" });
  const provider = github(repo, async () => ({ data: { repository: { issue: { number: 0 } } } }));
  const error = await provider.detail({ kind: "issue", number: 1, title: "", author: "", updated: "", labels: [], assignees: [], status: "open" }).then(
    () => undefined,
    (caught) => caught,
  );
  expect(error instanceof ForgeError).toBe(true);
  expect(error.problem).toBe("invalid");
});

test("GitHub never shows a reply for a different number", async () => {
  const row = repoData("pr").data.repository.pullRequests!.nodes[0]!;
  const provider = github(repo, async () => ({ data: { repository: { pullRequest: { ...row, body: "wrong" } } } }));
  const item = { kind: "pr", number: 8 } as const;
  await expect(provider.detail({ ...item, title: "", author: "", updated: "", labels: [], assignees: [], status: "open" }))
    .rejects.toMatchObject({ problem: "invalid" });
});

test("GitHub validates numeric flags, input cursors and detail structure", async () => {
  const calls: string[][] = [];
  const provider = github(repo, async (argv) => {
    calls.push(argv);
    return { data: { repository: { issue: {
      number: 9, title: "Issue", author: null, updatedAt: "2026-01-01T00:00:00Z",
      labels: { nodes: [] }, assignees: { nodes: [] }, state: "CLOSED", comments: { totalCount: 0 }, body: "",
    } } } };
  });
  await expect(provider.list("issue", "closed", "bad\ncursor")).rejects.toMatchObject({ problem: "invalid" });
  expect(calls).toHaveLength(0);
  const detail = await provider.detail({ kind: "issue", number: 9, title: "", author: "", updated: "", labels: [], assignees: [], status: "open" });
  expect(detail).toMatchObject({ kind: "issue", status: "closed", body: "" });
  expect(detail.comments).toBe(0);
  expect(calls[0]!.slice(-6)).toEqual(["-f", "owner=acme", "-f", "name=widgets", "-F", "number=9"]);
  for (const payload of [
    null,
    { data: { repository: { issue: { number: 9, title: "x", updatedAt: "2026-01-01T00:00:00Z", labels: { nodes: [] }, assignees: { nodes: [] }, state: "OPEN" } } } },
    { data: { repository: { issue: { number: 9, title: "x", updatedAt: "not-a-date", labels: { nodes: [] }, assignees: { nodes: [] }, state: "OPEN", body: "" } } } },
    { data: { repository: { issue: null } } },
  ]) {
    const invalid = github(repo, async () => payload);
    await expect(invalid.detail({ kind: "issue", number: 9, title: "", author: "", updated: "", labels: [], assignees: [], status: "open" })).rejects.toMatchObject({ problem: "invalid" });
  }
});
