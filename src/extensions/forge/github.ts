import {
  array, count, ForgeError, itemNumber, line, PAGE_SIZE, record, text, timestamp,
  type Comment, type Item, type Kind, type Provider, type Query, type Repository, type Status,
} from "./model";

// One request for the visible page. Descriptions, reviews and comments are
// queried separately so a long thread cannot crowd out the entire list.
const summary = (kind: Kind, withComments = true) => `
  title state updatedAt author { login } ${kind === "pr" ? "totalCommentsCount" : withComments ? "comments { totalCount }" : ""}
  labels(first: 20) { nodes { name } } assignees(first: 20) { nodes { login } }
  ${kind === "pr" ? "isDraft mergeable mergeStateStatus reviewDecision headRefName baseRefName additions deletions changedFiles" : ""}
`;
const submitted = "states:[APPROVED,CHANGES_REQUESTED,COMMENTED,DISMISSED]";
const reviewFields = `
  reviews(last: 20, ${submitted}) {
    pageInfo { hasPreviousPage } nodes { author { login } submittedAt createdAt body state }
  }
  reviewThreads(last: 12) {
    pageInfo { hasPreviousPage }
    nodes { path line originalLine isResolved isOutdated
      comments(last: 4) { pageInfo { hasPreviousPage } nodes { author { login } createdAt body state } }
    }
  }
`;
const comments = "comments(last: 30) { pageInfo { hasPreviousPage } nodes { author { login } createdAt body } }";
const issueCommentsWithCount = "comments(last: 30) { totalCount pageInfo { hasPreviousPage } nodes { author { login } createdAt body } }";

function state(row: Record<string, unknown>, kind: Kind): Status {
  if (row.state === "CLOSED") return "closed";
  if (kind === "pr" && row.state === "MERGED") return "merged";
  if (row.state !== "OPEN") return "unknown";
  if (kind === "issue") return "open";
  if (row.isDraft || row.mergeStateStatus === "DRAFT") return "draft";
  if (row.mergeable === "CONFLICTING" || row.mergeStateStatus === "DIRTY") return "conflict";
  if (row.reviewDecision === "CHANGES_REQUESTED") return "changes";
  if (row.reviewDecision === "REVIEW_REQUIRED") return "review";
  if (["BLOCKED", "BEHIND", "UNSTABLE"].includes(line(row.mergeStateStatus))) return "blocked";
  if (row.isDraft === false && row.mergeable === "MERGEABLE" && row.mergeStateStatus === "CLEAN"
      && (row.reviewDecision === "APPROVED" || row.reviewDecision === null)) return "ready";
  return "unknown";
}

function login(value: unknown) {
  return value == null ? "" : line(record(value).login);
}

function nodes(value: unknown) {
  return array(record(value).nodes).map(record);
}

// A GraphQL cursor is opaque. Never trim or truncate it like display text.
function cursorValue(raw: unknown): string {
  if (typeof raw !== "string" || !raw || raw.length > 4096 || /[\x00-\x20\x7f]/.test(raw)) throw new ForgeError("invalid");
  return raw;
}

function parse(kind: Kind, value: unknown): Item {
  const row = record(value);
  const title = line(row.title);
  if (!title || !line(row.state)) throw new ForgeError("invalid");
  const item: Item = {
    kind, title, number: itemNumber(row.number), status: state(row, kind), updated: timestamp(row.updatedAt),
    author: login(row.author), labels: row.labels ? nodes(row.labels).map(l => line(l.name)).filter(Boolean) : [],
    assignees: nodes(row.assignees).map(login).filter(Boolean),
    comments: kind === "pr" ? count(row.totalCommentsCount) : count(record(row.comments).totalCount),
  };
  if (kind === "pr") {
    item.review = row.reviewDecision === "APPROVED" ? "approved" : row.reviewDecision === "CHANGES_REQUESTED" ? "changes"
      : row.reviewDecision === "REVIEW_REQUIRED" ? "required" : undefined;
    item.base = line(row.baseRefName);
    item.head = line(row.headRefName);
    if (item.status === "blocked") {
      if (row.mergeStateStatus === "BEHIND") item.blocker = "behind";
      if (row.mergeStateStatus === "UNSTABLE") item.blocker = "checks";
    }
    if (row.statusCheckRollup) {
      const state = record(row.statusCheckRollup).state;
      if (state === "SUCCESS") item.check = "passed";
      else if (state === "FAILURE" || state === "ERROR") item.check = "failed";
      else if (state === "PENDING" || state === "EXPECTED") item.check = "pending";
    }
    item.files = count(row.changedFiles);
    item.additions = count(row.additions);
    item.deletions = count(row.deletions);
  }
  return item;
}

export function github(repo: Repository, query: Query): Provider {
  const [owner, name, extra] = repo.path.split("/");
  if (!owner || !name || extra !== undefined) throw new ForgeError("invalid");
  async function fetch(field: string, selection: string, variables: string, args: string[]) {
    const document = `query($owner:String!, $name:String!, ${variables}) {
      repository(owner:$owner, name:$name) { ${field}${selection} }
    }`;
    const response = record(await query([
      "gh", "api", "--hostname", repo.host, "graphql", "-f", "query=" + document,
      "-f", "owner=" + owner, "-f", "name=" + name, ...args,
    ]));
    if (response.errors && array(response.errors).length) throw new ForgeError("invalid");
    const data = record(response.data);
    if (data.repository === null) throw new ForgeError("denied");
    return record(record(data.repository)[field]);
  }
  async function single(item: Item, fields: string) {
    const field = item.kind === "pr" ? "pullRequest" : "issue";
    const row = await fetch(field, `(number:$number) { number ${fields} }`, "$number:Int!", ["-F", "number=" + itemNumber(item.number)]);
    if (row.number !== item.number) throw new ForgeError("invalid");
    return row;
  }
  function parseDiscussion(kind: Kind, row: Record<string, unknown>) {
    const entries: Comment[] = [];
    let partial = false;
    function recent(raw: unknown, limit: number) {
      const connection = record(raw);
      const previous = record(connection.pageInfo).hasPreviousPage;
      const rows = nodes(connection);
      if (typeof previous !== "boolean" || rows.length > limit) throw new ForgeError("invalid");
      if (previous) partial = true;
      return rows;
    }
    function append(entry: Record<string, unknown>, extra: Partial<Comment> = {}) {
      if (typeof entry.body !== "string") throw new ForgeError("invalid");
      entries.push({
        author: login(entry.author), body: text(entry.body), at: timestamp(entry.submittedAt ?? entry.createdAt), ...extra,
      });
    }
    for (const entry of recent(row.comments, 30)) append(entry);
    if (kind === "pr") {
      for (const entry of recent(row.reviews, 20)) {
        if (entry.state === "PENDING" || (entry.state === "COMMENTED" && !entry.body)) continue;
        const review = entry.state === "APPROVED" ? "approved" : entry.state === "CHANGES_REQUESTED" ? "changes"
          : entry.state === "DISMISSED" ? "dismissed" : "commented";
        append(entry, { review });
      }
      for (const thread of recent(row.reviewThreads, 12)) {
        for (const entry of recent(thread.comments, 4)) {
          if (entry.state !== "SUBMITTED") continue;
          append(entry, {
            path: line(thread.path), line: count(thread.line ?? thread.originalLine),
            resolved: thread.isResolved === true, outdated: thread.isOutdated === true,
          });
        }
      }
    }
    return { entries: entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)), partial };
  }
  return {
    async list(kind, scope, cursor) {
      const field = kind === "pr" ? "pullRequests" : "issues";
      if (scope === "merged" && kind !== "pr") throw new ForgeError("invalid");
      const states = { all: "", open: "states:[OPEN],", closed: "states:[CLOSED],", merged: "states:[MERGED]," }[scope];
      const page = await fetch(field, `(first:${PAGE_SIZE}, after:$cursor, ${states} orderBy:{field:UPDATED_AT,direction:DESC}) {
        pageInfo { hasNextPage endCursor } nodes { number ${summary(kind)} }
      }`, "$cursor:String", cursor !== undefined ? ["-f", "cursor=" + cursorValue(cursor)] : []);
      const info = record(page.pageInfo);
      const rows = nodes(page);
      if (rows.length > PAGE_SIZE || typeof info.hasNextPage !== "boolean" ||
          (info.endCursor != null && typeof info.endCursor !== "string")) throw new ForgeError("invalid");
      return { items: rows.map(row => parse(kind, row)), next: info.hasNextPage ? cursorValue(info.endCursor) : undefined };
    },
    async detail(item) {
      const checks = item.kind === "pr" ? " statusCheckRollup { state }" : "";
      const row = await single(item, summary(item.kind) + " body" + checks);
      if (typeof row.body !== "string") throw new ForgeError("invalid");
      return { ...parse(item.kind, row), body: text(row.body) };
    },
    async discussion(item) {
      const row = await single(item, comments + (item.kind === "pr" ? " " + reviewFields : ""));
      return parseDiscussion(item.kind, row);
    },
    async thread(item) {
      const checks = item.kind === "pr" ? " statusCheckRollup { state }" : "";
      const discussionFields = item.kind === "pr" ? comments + " " + reviewFields : issueCommentsWithCount;
      const row = await single(item, summary(item.kind, item.kind === "pr") + " body" + checks + " " + discussionFields);
      if (typeof row.body !== "string") throw new ForgeError("invalid");
      return {
        detail: { ...parse(item.kind, row), body: text(row.body) },
        discussion: parseDiscussion(item.kind, row),
      };
    },
  };
}
