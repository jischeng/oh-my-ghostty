import {
  ForgeError,
  PAGE_SIZE,
  array,
  count,
  itemNumber,
  line,
  record,
  text,
  type Comment,
  type Item,
  type Kind,
  type Provider,
  type Query,
  type Repository,
  type Scope,
  type Status,
} from "./model";

const NOTE_LIMIT = 50;
const NOTES_PER_PAGE = 100;
const NOTES_MAX_PAGES = 5;

// detailed_merge_status values that are not a conflict, draft, review request
// or mergeable state are treated conservatively as blocked or unknown.
const BLOCKED = new Set([
  "blocked_status",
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

// GitLab's state=closed excludes merged requests; state=all includes them.
function stateFor(scope: Scope): string {
  if (scope === "open") return "opened";
  if (scope === "closed") return "closed";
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
  if (detailed) {
    if (detailed === "draft" || detailed === "draft_status") return "draft";
    if (detailed === "mergeable") return draft ? "draft" : "ready";
    if (detailed === "conflict") return "conflict";
    if (detailed === "requested_changes") return "changes";
    if (detailed === "not_approved") return "review";
    if (BLOCKED.has(detailed)) return "blocked";
    return "unknown";
  }
  if (draft) return "draft";
  if (raw.has_conflicts === true) return "conflict";
  if (raw.blocking_discussions_resolved === false) return "blocked";
  const legacy = typeof raw.merge_status === "string" ? raw.merge_status.trim() : "";
  if (legacy === "can_be_merged") return "ready";
  if (legacy === "cannot_be_merged") return "blocked";
  return "unknown";
}

function toItem(kind: Kind, value: unknown): Item {
  const raw = record(value);
  const number = itemNumber(raw.iid);
  const title = line(raw.title);
  const item: Item = {
    kind,
    number,
    title,
    author: user(raw.author),
    updated: line(raw.updated_at),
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
  if (detailed === "requested_changes") item.review = "changes";
  else if (detailed === "not_approved") item.review = "required";
  else if (raw.approved === true) item.review = "approved";
  return item;
}

function note(value: unknown): Comment {
  const raw = record(value);
  return { author: user(raw.author), at: line(raw.created_at), body: text(raw.body) };
}

export function gitlab(repo: Repository, query: Query): Provider {
  const encoded = project(repo);
  const argv = (path: string, params?: Record<string, string | number>) =>
    invocation(repo.host, `projects/${encoded}/${path}`, params);

  return {
    async list(kind, scope, cursor) {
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
      const section = resource(item.kind);
      const number = itemNumber(item.number);
      const entries: Comment[] = [];
      let partial = false;
      for (let page = 1; page <= NOTES_MAX_PAGES; page++) {
        const rows = array(
          await query(
            argv(`${section}/${number}/notes`, {
              sort: "desc",
              order_by: "created_at",
              per_page: NOTES_PER_PAGE,
              page,
            }),
          ),
        );
        for (const row of rows) {
          const raw = record(row);
          if (raw.system === true) continue;
          if (entries.length === NOTE_LIMIT) {
            partial = true;
            break;
          }
          entries.push(note(raw));
        }
        if (partial) break;
        if (rows.length < NOTES_PER_PAGE) break;
        if (page === NOTES_MAX_PAGES) partial = true;
      }
      entries.reverse();
      return { entries, partial };
    },
  };
}
