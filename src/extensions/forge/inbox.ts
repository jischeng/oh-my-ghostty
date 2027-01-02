import { signal } from "nsh";
import { repoId, sameRepo, type ForgeCache } from "./cache";
import { appendPage } from "./list";
import { ForgeError, type Item, type Kind, type Problem, type Provider, type Repository, type Scope } from "./model";

export interface CacheContext {
  cache: ForgeCache;
  scope: string;
  cwd: string;
  hostsKey: string;
}

export interface Source {
  discover(): Promise<Repository[]>;
  provider(repo: Repository): Provider;
  patch(repo: Repository, item: Item): Promise<string>;
  current(): boolean;
  readonly caching?: CacheContext;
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

  async function resolveRepos(force: boolean, current: () => boolean): Promise<Repository[] | null> {
    const caching = source.caching;
    if (caching && !force) {
      const cached = await caching.cache.getRepos(caching.scope, caching.cwd, caching.hostsKey);
      if (!current()) return null;
      if (cached?.length) return cached;
    }
    const fetch = () => source.discover();
    const choices = caching
      ? await caching.cache.dedupe(`repos|${caching.scope}|${caching.cwd}|${caching.hostsKey}`, fetch)
      : await fetch();
    if (!current()) return null;
    if (caching && choices.length) void caching.cache.setRepos(caching.scope, caching.cwd, caching.hostsKey, choices);
    return choices;
  }

  async function load(mode: "init" | "refresh" | "replace" | "more") {
    if (disposed || !source.current() || (mode === "more" && (!next() || loading()))) return;
    const token = ++sequence;
    const current = () => !disposed && sequence === token && source.current();
    const caching = source.caching;
    const prev = repo();
    const cursor = mode === "more" ? next() : undefined;
    const force = mode === "refresh";
    const activeKind = kind();
    const activeScope = scope();
    error.set(null);
    loading.set(true);
    let hydrated = false;
    let discovered = mode !== "init" && mode !== "refresh";

    if (mode === "refresh" && !caching) {
      rows.set([]);
      next.set(undefined);
      repo.set(null);
      repos.set([]);
    } else if (mode === "replace" && !caching) {
      rows.set([]);
      next.set(undefined);
    }

    try {
      if (mode === "init" || mode === "refresh") {
        const choices = await resolveRepos(force, current);
        if (!current()) return;
        if (!choices || !choices.length) throw new ForgeError("noRemote");
        discovered = true;
        repos.set(choices);
        repo.set(choices.find(r => sameRepo(r, prev)) ?? choices[0] ?? null);
      }

      const selected = repo();
      if (!selected) throw new ForgeError("noRemote");

      if (caching && !cursor) {
        const cached = await caching.cache.getList(caching.scope, selected, activeKind, activeScope);
        if (!current()) return;
        if (cached) {
          rows.set(cached.page.items);
          next.set(cached.page.next);
          hydrated = true;
          if (!force && cached.fresh) return;
        } else if (mode !== "refresh") {
          rows.set([]);
          next.set(undefined);
        }
      }

      const fetchPage = () => source.provider(selected).list(activeKind, activeScope, cursor);
      const page = caching && !cursor
        ? await caching.cache.dedupe(`list|${caching.scope}|${repoId(selected)}|${activeKind}|${activeScope}`, fetchPage)
        : await fetchPage();
      if (!current()) return;
      if (cursor && page.next === cursor) throw new ForgeError("invalid");
      rows.set(cursor ? appendPage(rows(), page.items) : page.items);
      next.set(page.next);
      if (caching && !cursor) void caching.cache.setList(caching.scope, selected, activeKind, activeScope, page);
    } catch (e) {
      if (current()) {
        if (!discovered) {
          repo.set(null);
          repos.set([]);
        }
        if (!hydrated && !cursor) {
          rows.set([]);
          next.set(undefined);
        }
        error.set(problem(e));
      }
    } finally {
      if (current()) loading.set(false);
    }
  }

  return {
    repos, repo, kind, scope, rows, next, loading, error,
    init: () => load(source.caching ? "init" : "refresh"),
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
