// The API adapters produce only displayable data. No API URLs, raw errors,
// auth material or shell fragments are passed to the view.
export interface Repository {
  remote: string;
  provider: "github" | "gitlab";
  host: string;
  path: string;
}
export type Kind = "pr" | "issue";
export type Scope = "open" | "closed" | "merged" | "all";
export type Status = "ready" | "conflict" | "changes" | "review" | "draft" | "blocked" | "unknown" | "open" | "closed" | "merged";
export interface Item {
  kind: Kind;
  number: number;
  title: string;
  author: string;
  updated: string;
  labels: string[];
  assignees: string[];
  status: Status;
  review?: "approved" | "changes" | "required";
  head?: string;
  base?: string;
  additions?: number;
  deletions?: number;
  files?: number;
  comments?: number;
  check?: "passed" | "failed" | "pending" | "canceled" | "skipped" | "manual";
  blocker?: "behind" | "checks" | "discussion" | "policy" | "waiting";
}
export interface Detail extends Item {
  body: string;
}
export interface Comment {
  author: string;
  at: string;
  body: string;
  review?: "approved" | "changes" | "commented" | "dismissed";
  path?: string;
  line?: number;
  resolved?: boolean;
  outdated?: boolean;
}
export interface Discussion {
  entries: Comment[];
  partial: boolean;
}
export interface Thread {
  detail: Detail;
  discussion?: Discussion;
  discussionError?: Problem;
}
export interface Page {
  items: Item[];
  next?: string;
}
export const PAGE_SIZE = 20;
export type Query = (argv: string[]) => Promise<unknown>;
export interface Provider {
  list(kind: Kind, scope: Scope, cursor?: string): Promise<Page>;
  detail(item: Item): Promise<Detail>;
  discussion(item: Item): Promise<Discussion>;
  thread?(item: Item): Promise<Thread>;
}

export type Problem = "notRepo" | "git" | "noRemote" | "missing" | "auth" | "denied" | "rate" | "timeout" | "large" | "invalid" | "connection" | "unavailable";
export class ForgeError extends Error {
  constructor(readonly problem: Problem) { super(problem); }
}

// Treat incomplete or structurally invalid data as a failed read, never as
// an empty repository. Bound untrusted strings before laying them out.
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ForgeError("invalid");
  return value as Record<string, unknown>;
}
export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new ForgeError("invalid");
  return value;
}
export function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "") : "";
}
export function line(value: unknown): string {
  return text(value).replace(/\s+/g, " ").trim().slice(0, 512);
}
export function timestamp(value: unknown): string {
  const date = line(value);
  if (!Number.isFinite(Date.parse(date))) throw new ForgeError("invalid");
  return date;
}
export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
export function itemNumber(value: unknown): number {
  const n = count(value);
  if (!n || n > 2147483647) throw new ForgeError("invalid");
  return n;
}
