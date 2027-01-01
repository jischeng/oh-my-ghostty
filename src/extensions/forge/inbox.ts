import { signal } from "nsh";
import { appendPage } from "./list";
import { ForgeError, type Item, type Kind, type Problem, type Provider, type Repository, type Scope } from "./model";

export interface Source {
  discover(): Promise<Repository[]>;
  provider(repo: Repository): Provider;
  patch(repo: Repository, item: Item): Promise<string>;
  current(): boolean;
}

export function problem(error: unknown): Problem {
  return error instanceof ForgeError ? error.problem : "connection";
}

// One controller per mounted target. Switching tabs, remotes, or state can
// supersede a pending request without changing the pane's generation.
export function createInbox(source: Source) {
  const repos = signal<Repository[]>([]);
  const repo = signal<Repository | null>(null);
  const kind = signal<Kind>("pr");
  const scope = signal<Scope>("open");
  const rows = signal<Item[]>([]);
  const next = signal<string | undefined>(undefined);
  const loading = signal(false);
  const error = signal<Problem | null>(null);
  let sequence = 0;
  let disposed = false;

  async function load(mode: "refresh" | "replace" | "more") {
    if (disposed || !source.current() || (mode === "more" && (!next() || loading()))) return;
    const token = ++sequence;
    const current = () => !disposed && sequence === token && source.current();
    const prev = repo();
    const cursor = mode === "more" ? next() : undefined;
    error.set(null);
    loading.set(true);
    if (!cursor) {
      rows.set([]);
      next.set(undefined);
    }
    if (mode === "refresh") {
      repo.set(null);
      repos.set([]);
    }
    try {
      if (mode === "refresh") {
        const choices = await source.discover();
        if (!current()) return;
        repos.set(choices);
        repo.set(choices.find(r => r.host === prev?.host && r.path === prev.path && r.provider === prev.provider) ?? choices[0] ?? null);
      }
      const selected = repo();
      if (!selected) throw new ForgeError("noRemote");
      const page = await source.provider(selected).list(kind(), scope(), cursor);
      if (!current()) return;
      if (cursor && page.next === cursor) throw new ForgeError("invalid");
      rows.set(appendPage(rows(), page.items));
      next.set(page.next);
    } catch (e) {
      if (current()) error.set(problem(e));
    } finally {
      if (current()) loading.set(false);
    }
  }

  return {
    repos, repo, kind, scope, rows, next, loading, error,
    refresh: () => load("refresh"),
    more: () => load("more"),
    select(options: { repo?: Repository; kind?: Kind; scope?: Scope }) {
      if (disposed || !source.current() || (options.repo && !repos().includes(options.repo))) return;
      if (options.repo) repo.set(options.repo);
      if (options.kind) {
        kind.set(options.kind);
        if (options.kind === "issue" && scope() === "merged") scope.set("open");
      }
      if (options.scope) scope.set(options.scope);
      return load(repo() ? "replace" : "refresh");
    },
    dispose() { disposed = true; },
  };
}
export type Inbox = ReturnType<typeof createInbox>;
