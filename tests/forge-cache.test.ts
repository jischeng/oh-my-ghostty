import { expect, test } from "nsh/test";
import { createForgeCache, LIST_FRESH_MS, REPO_CACHE_TTL_MS, targetScope, type CacheStorage } from "../src/extensions/forge/cache";
import { github } from "../src/extensions/forge/github";
import { gitlab } from "../src/extensions/forge/gitlab";
import { createInbox, type Source } from "../src/extensions/forge/inbox";
import { ForgeError, type Item, type Page, type Repository } from "../src/extensions/forge/model";

function memoryStorage(): CacheStorage & { dump(): Map<string, string> } {
  const data = new Map<string, string>();
  return {
    async getItem(key) { return data.get(key) ?? null; },
    async setItem(key, value) { data.set(key, value); },
    dump: () => data,
  };
}

const repo: Repository = { remote: "origin", provider: "github", host: "github.com", path: "acme/app" };
const item: Item = {
  kind: "issue",
  number: 42,
  title: "Render GitHub style",
  author: "alice",
  updated: "2026-01-01T10:00:00Z",
  labels: ["ui"],
  assignees: [],
  status: "open",
  comments: 1,
};

test("forge cache isolates hosts, enforces TTL/freshness and updatedAt invalidation", async () => {
  const storage = memoryStorage();
  let clock = 1_000_000;
  const cache = createForgeCache({ storage, now: () => clock });

  expect(targetScope("Local")).toBe("local");
  expect(targetScope({ Ssh: { host: "cloud" } })).toBe("ssh:cloud");

  await cache.setRepos("local", "/repo", "hosts-a", [repo]);
  expect(await cache.getRepos("local", "/repo", "hosts-a")).toEqual([repo]);
  expect(await cache.getRepos("ssh:cloud", "/repo", "hosts-a")).toBeNull();
  expect(await cache.getRepos("local", "/repo", "hosts-b")).toBeNull();

  clock += REPO_CACHE_TTL_MS + 1;
  expect(await cache.getRepos("local", "/repo", "hosts-a")).toBeNull();

  await cache.setList("local", repo, "issue", "open", { items: [item], next: "c2" });
  const freshList = await cache.getList("local", repo, "issue", "open");
  expect(freshList?.fresh).toBe(true);
  expect(freshList?.page.items).toEqual([item]);
  expect(await cache.getList("ssh:cloud", repo, "issue", "open")).toBeNull();

  clock += LIST_FRESH_MS + 1;
  const staleList = await cache.getList("local", repo, "issue", "open");
  expect(staleList?.fresh).toBe(false);
  expect(staleList?.page.items).toEqual([item]);

  const thread = {
    detail: { ...item, body: "Initial body" },
    discussion: { entries: [{ author: "bob", at: "2026-01-01T10:05:00Z", body: "Looks good" }], partial: false },
  };
  await cache.setThread("local", repo, "issue", 42, item.updated, thread);
  const hit = await cache.getThread("local", repo, "issue", 42, item.updated);
  expect(hit?.fresh).toBe(true);
  expect(hit?.thread.detail.body).toBe("Initial body");
  expect(hit?.thread.discussion?.entries).toHaveLength(1);

  // When updatedAt changes, cache returns stale copy for instant paint and signals revalidation.
  const staleThread = await cache.getThread("local", repo, "issue", 42, "2026-01-01T11:00:00Z");
  expect(staleThread?.fresh).toBe(false);
  expect(staleThread?.thread.detail.body).toBe("Initial body");

  // Oversized thread (>128 KiB) is skipped from disk persistence.
  await cache.setThread("local", repo, "issue", 99, item.updated, {
    detail: { ...item, number: 99, body: "x".repeat(140 * 1024) },
    discussion: { entries: [], partial: false },
  });
  expect(await cache.getThread("local", repo, "issue", 99, item.updated)).toBeNull();
});

test("forge cache keeps at most 2 PR patches in memory and deduplicates in-flight calls", async () => {
  const storage = memoryStorage();
  const cache = createForgeCache({ storage });
  cache.setPatch("local", repo, 1, "t1", "diff --git a/1 b/1\n");
  cache.setPatch("local", repo, 2, "t2", "diff --git a/2 b/2\n");
  cache.setPatch("local", repo, 3, "t3", "diff --git a/3 b/3\n");
  expect(cache.getPatch("local", repo, 1, "t1")).toBeNull();
  expect(cache.getPatch("local", repo, 2, "t2")).toBe("diff --git a/2 b/2\n");
  expect(cache.getPatch("local", repo, 3, "t3")).toBe("diff --git a/3 b/3\n");
  expect(storage.dump().size).toBe(0);

  let runs = 0;
  const work = () => cache.dedupe("same", async () => {
    runs++;
    await new Promise(r => setTimeout(r, 10));
    return "ok";
  });
  expect(await Promise.all([work(), work()])).toEqual(["ok", "ok"]);
  expect(runs).toBe(1);
  expect(await work()).toBe("ok");
  expect(runs).toBe(2);
});

test("GitHub thread fetches detail and discussion in one GraphQL call for PRs and issues", async () => {
  const calls: string[][] = [];
  const provider = github(repo, async argv => {
    calls.push(argv);
    const isIssue = argv.some(a => a.includes("issue(number:$number)"));
    const node = {
      number: 42,
      title: "Unified thread",
      state: "OPEN",
      updatedAt: "2026-01-01T10:00:00Z",
      author: { login: "alice" },
      labels: { nodes: [{ name: "bug" }] },
      assignees: { nodes: [] },
      body: "Body text",
      comments: {
        totalCount: 1,
        pageInfo: { hasPreviousPage: false },
        nodes: [{ author: { login: "bob" }, createdAt: "2026-01-01T10:05:00Z", body: "Comment" }],
      },
      ...(isIssue ? {} : {
        totalCommentsCount: 1,
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        headRefName: "feat/x",
        baseRefName: "main",
        additions: 5,
        deletions: 1,
        changedFiles: 1,
        statusCheckRollup: { state: "SUCCESS" },
        reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
        reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
      }),
    };
    return { data: { repository: { [isIssue ? "issue" : "pullRequest"]: node } } };
  });

  const issueThread = await provider.thread!(item);
  expect(calls).toHaveLength(1);
  expect(issueThread.detail.body).toBe("Body text");
  expect(issueThread.detail.comments).toBe(1);
  expect(issueThread.discussion?.entries).toHaveLength(1);

  const prThread = await provider.thread!({ ...item, kind: "pr" });
  expect(calls).toHaveLength(2);
  expect(prThread.detail.check).toBe("passed");
  expect(prThread.discussion?.entries).toHaveLength(1);
});

test("GitLab thread loads detail and discussion in parallel and survives discussion errors", async () => {
  const glRepo: Repository = { remote: "origin", provider: "gitlab", host: "gitlab.com", path: "team/app" };
  let failDiscussion = true;
  const provider = gitlab(glRepo, async argv => {
    if (argv.includes("graphql")) {
      if (failDiscussion) throw new ForgeError("rate");
      return {
        data: {
          project: {
            issue: {
              iid: "42",
              notes: {
                pageInfo: { hasPreviousPage: false },
                nodes: [{ author: { username: "bob" }, system: false, body: "Hi", createdAt: "2026-01-01T10:05:00Z" }],
              },
            },
          },
        },
      };
    }
    return {
      iid: 42,
      title: "GL issue",
      state: "opened",
      updated_at: "2026-01-01T10:00:00Z",
      author: { username: "alice" },
      labels: [],
      assignees: [],
      description: "GL body",
    };
  });

  const partial = await provider.thread!(item);
  expect(partial.detail.body).toBe("GL body");
  expect(partial.discussion).toBeUndefined();
  expect(partial.discussionError).toBe("rate");

  failDiscussion = false;
  const full = await provider.thread!(item);
  expect(full.detail.body).toBe("GL body");
  expect(full.discussion?.entries).toHaveLength(1);
});

test("cached inbox skips network while fresh and revalidates without blanking when stale", async () => {
  const storage = memoryStorage();
  let clock = 500_000;
  const cache = createForgeCache({ storage, now: () => clock });
  let discovers = 0;
  let listCalls = 0;
  let currentTitle = "V1";

  const makeSource = (): Source => ({
    current: () => true,
    caching: { cache, scope: "local", cwd: "/repo", hostsKey: "\0" },
    async discover() {
      discovers++;
      return [repo];
    },
    async patch() { return ""; },
    provider: () => ({
      async list(): Promise<Page> {
        listCalls++;
        return { items: [{ ...item, kind: "pr", title: currentTitle }] };
      },
      async detail() { throw new Error("unused"); },
      async discussion() { throw new Error("unused"); },
    }),
  });

  const first = createInbox(makeSource());
  await first.init();
  expect(discovers).toBe(1);
  expect(listCalls).toBe(1);
  expect(first.rows()[0]?.title).toBe("V1");

  // Remounting within fresh window uses disk cache with zero network calls.
  const second = createInbox(makeSource());
  await second.init();
  expect(discovers).toBe(1);
  expect(listCalls).toBe(1);
  expect(second.rows()[0]?.title).toBe("V1");

  // After fresh window expires, stale rows hydrate immediately then update cleanly.
  clock += LIST_FRESH_MS + 1;
  currentTitle = "V2";
  const third = createInbox(makeSource());
  await third.init();
  expect(listCalls).toBe(2);
  expect(third.rows()[0]?.title).toBe("V2");

  // Manual refresh bypasses fresh window.
  currentTitle = "V3";
  await third.refresh();
  expect(discovers).toBe(2);
  expect(listCalls).toBe(3);
  expect(third.rows()[0]?.title).toBe("V3");
});
