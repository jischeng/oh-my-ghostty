import {
  ForgeError,
  PAGE_SIZE,
  array,
  count,
  itemNumber,
  line,
  record,
  text,
  timestamp,
  type Item,
  type Kind,
  type Provider,
  type Query,
  type Repository,
  type Scope,
  type Status,
} from "./model";

// detailed_merge_status values that are not a conflict, draft, review request
// or mergeable state are treated conservatively as blocked or unknown.
const BLOCKED = new Set([
  "blocked_status",
  "merge_time",
  "not_ready",
  "not_open",
  "not_mergeable",
  "need_rebase",
  "ci_must_pass",
  "ci_still_running",
  "discussions_not_resolved",
  "jira_association_missing",
  "security_policy_violations",
  "status_checks_must_pass",
  "policy_conditions_must_pass",
  "locked_paths_must_be_approved",
  "title_regex",
  "merge_when_pipeline_succeeds",
  "auto_merge",
]);

type Resource = "issues" | "merge_requests";

function resource(kind: Kind): Resource {
  if (kind === "issue") return "issues";
  if (kind === "pr") return "merge_requests";
  throw new ForgeError("invalid");
}

function project(repo: Repository): string {
  const path = typeof repo.path === "string" ? repo.path.replace(/^\/+|\/+$/g, "") : "";
  if (!path) throw new ForgeError("invalid");
  return encodeURIComponent(path);
}

// GitLab treats closed and merged as distinct states.
function stateFor(scope: Scope): string {
  if (scope === "open") return "opened";
  if (scope === "closed" || scope === "merged") return scope;
  if (scope === "all") return "all";
  throw new ForgeError("invalid");
}

function pageNumber(cursor?: string): number {
  if (cursor === undefined) return 1;
  if (typeof cursor !== "string" || !/^[1-9][0-9]{0,5}$/.test(cursor)) throw new ForgeError("invalid");
  return Number(cursor);
}

function invocation(host: string, endpoint: string, params: Record<string, string | number> = {}): string[] {
  const argv = ["glab", "api", "--hostname", host, "--method", "GET", endpoint];
  for (const [key, value] of Object.entries(params)) argv.push("-f", `${key}=${value}`);
  return argv;
}

function user(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const author = value as Record<string, unknown>;
  return line(typeof author.username === "string" ? author.username : author.name);
}

function names(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  return array(value)
    .map((entry) => (typeof entry === "string" ? line(entry) : line(record(entry).name)))
    .filter((name) => name.length > 0);
}

function assignees(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  return array(value).map(user).filter((name) => name.length > 0);
}

function mergeStatus(raw: Record<string, unknown>, draft: boolean): Status {
  const detailed = typeof raw.detailed_merge_status === "string" ? raw.detailed_merge_status.trim() : "";
  if (draft || detailed === "draft" || detailed === "draft_status") return "draft";
  if (raw.has_conflicts === true || detailed === "conflict") return "conflict";
  if (detailed === "requested_changes") return "changes";
  if (detailed === "not_approved") return "review";
  if (BLOCKED.has(detailed) || raw.blocking_discussions_resolved === false) return "blocked";
  if (detailed === "mergeable") return "ready";
  // Legacy merge_status knows about conflicts, not all approval/CI rules.
  if (!detailed && raw.merge_status === "cannot_be_merged") return "blocked";
  return "unknown";
}

function toItem(kind: Kind, value: unknown): Item {
  const raw = record(value);
  const number = itemNumber(raw.iid);
  const title = line(raw.title);
  if (!title || !line(raw.state)) throw new ForgeError("invalid");
  const item: Item = {
    kind,
    number,
    title,
    author: user(raw.author),
    updated: timestamp(raw.updated_at),
    labels: names(raw.labels),
    assignees: assignees(raw.assignees),
    status: "unknown",
  };
  const comments = count(raw.user_notes_count);
  if (comments !== undefined) item.comments = comments;

  const state = typeof raw.state === "string" ? raw.state.trim() : "";
  if (kind === "issue") {
    item.status = state === "opened" ? "open" : state === "closed" ? "closed" : "unknown";
    return item;
  }

  // GitLab reports a decimal string, or "1000+" when the count is capped.
  if (typeof raw.changes_count === "string" && /^\d+$/.test(raw.changes_count)) item.files = count(Number(raw.changes_count));
  const pipeline = raw.head_pipeline ?? raw.pipeline;
  if (pipeline) {
    const state = line(record(pipeline).status);
    if (state === "success") item.check = "passed";
    else if (state === "failed") item.check = "failed";
    else if (state === "manual" || state === "skipped" || state === "canceled") item.check = state;
    else if (["created", "preparing", "running", "pending", "scheduled", "waiting_for_resource"].includes(state)) item.check = "pending";
  }
  const head = line(raw.source_branch);
  const base = line(raw.target_branch);
  if (head) item.head = head;
  if (base) item.base = base;
  if (state === "merged") {
    item.status = "merged";
    return item;
  }
  if (state === "closed") {
    item.status = "closed";
    return item;
  }
  if (state !== "opened") return item;

  const draft =
    raw.draft === true ||
    raw.work_in_progress === true ||
    /^(?:draft\s*:|\[draft\]|\(draft\)|wip\s*:)/i.test(title);
  item.status = mergeStatus(raw, draft);
  const detailed = typeof raw.detailed_merge_status === "string" ? raw.detailed_merge_status.trim() : "";
  if (item.status === "blocked") {
    if (detailed === "need_rebase") item.blocker = "behind";
    else if (detailed === "ci_still_running") item.blocker = "waiting";
    else if (["ci_must_pass", "status_checks_must_pass"].includes(detailed)) item.blocker = "checks";
    else if (detailed === "discussions_not_resolved" || raw.blocking_discussions_resolved === false) item.blocker = "discussion";
    else if (detailed.includes("policy")) item.blocker = "policy";
  }
  if (detailed === "requested_changes") item.review = "changes";
  else if (detailed === "not_approved") item.review = "required";
  else if (raw.approved === true) item.review = "approved";
  return item;
}

export function gitlab(repo: Repository, query: Query): Provider {
  const encoded = project(repo);
  const argv = (path: string, params?: Record<string, string | number>) =>
    invocation(repo.host, `projects/${encoded}/${path}`, params);

  const api: Provider = {
    async list(kind, scope, cursor) {
      if (kind === "issue" && scope === "merged") throw new ForgeError("invalid");
      const section = resource(kind);
      const page = pageNumber(cursor);
      const filter = stateFor(scope);
      const result = await query(
        argv(section, {
          state: filter,
          order_by: "updated_at",
          sort: "desc",
          per_page: PAGE_SIZE,
          page,
        }),
      );
      const rows = array(result);
      if (rows.length > PAGE_SIZE) throw new ForgeError("invalid");
      const items = rows.map((row) => toItem(kind, row));
      return rows.length === PAGE_SIZE ? { items, next: String(page + 1) } : { items };
    },

    async detail(item) {
      const section = resource(item.kind);
      const number = itemNumber(item.number);
      const raw = record(await query(argv(`${section}/${number}`)));
      const parsed = toItem(item.kind, raw);
      if (parsed.number !== number) throw new ForgeError("invalid");
      if (raw.description !== undefined && raw.description !== null && typeof raw.description !== "string") {
        throw new ForgeError("invalid");
      }
      return { ...parsed, body: text(raw.description) };
    },

    async discussion(item) {
      // Public projects can expose notes through GraphQL even when the
      // REST /notes endpoint requires login. Use a single bounded read.
      const field = item.kind === "pr" ? "mergeRequest" : "issue";
      const iid = String(itemNumber(item.number));
      const document = `query($project:ID!, $iid:String!) {
        project(fullPath:$project) { ${field}(iid:$iid) { iid
          notes(last:50) { pageInfo { hasPreviousPage } nodes {
            author { username } system body createdAt resolvable resolved position { filePath newLine oldLine }
          } }
        } }
      }`;
      const response = record(await query(["glab", "api", "--hostname", repo.host, "graphql",
        "-f", "query=" + document, "-f", "project=" + repo.path, "-f", "iid=" + iid]));
      if (response.errors && array(response.errors).length) throw new ForgeError("invalid");
      const data = record(response.data);
      if (data.project === null) throw new ForgeError("denied");
      const target = record(record(data.project)[field]);
      if (target.iid !== iid) throw new ForgeError("invalid");
      const notes = record(target.notes);
      const partial = record(notes.pageInfo).hasPreviousPage;
      const rows = array(notes.nodes).map(record);
      if (typeof partial !== "boolean" || rows.length > 50) throw new ForgeError("invalid");
      if (rows.some(row => typeof row.system !== "boolean")) throw new ForgeError("invalid");
      const entries = rows.filter(row => row.system === false).map(row => {
        if (typeof row.body !== "string") throw new ForgeError("invalid");
        const position = row.position ? record(row.position) : null;
        return {
          author: user(row.author), at: timestamp(row.createdAt), body: text(row.body),
          ...(position ? { path: line(position.filePath), line: count(position.newLine ?? position.oldLine) } : {}),
          ...(row.resolvable ? { resolved: row.resolved === true } : {}),
        };
      });
      return { entries, partial };
    },

    async thread(item) {
      const [detailResult, discussionResult] = await Promise.allSettled([api.detail(item), api.discussion(item)]);
      if (detailResult.status === "rejected") throw detailResult.reason;
      if (discussionResult.status === "fulfilled") {
        return { detail: detailResult.value, discussion: discussionResult.value };
      }
      const err = discussionResult.reason;
      return {
        detail: detailResult.value,
        discussionError: err instanceof ForgeError ? err.problem : "connection",
      };
    },
  };
  return api;
}
