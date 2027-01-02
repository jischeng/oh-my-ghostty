// Minimal Storage-backed disk cache + restrained in-memory patch/dedupe layer.
// Every key is scoped by host (local vs ssh:<host>) so local and remote data
// never mix. Credentials and error states are never cached.
import { Storage } from "nsh";
import type { Detail, Discussion, Kind, Page, Repository, Scope, Thread } from "./model";

export interface CacheStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export const REPO_CACHE_TTL_MS = 5 * 60 * 1000;
export const LIST_FRESH_MS = 60 * 1000;

const REPOS_KEY = "omg.forge.cache.v1.repos";
const LISTS_KEY = "omg.forge.cache.v1.lists";
const THREADS_KEY = "omg.forge.cache.v1.threads";

const MAX_REPOS = 10;
const MAX_LISTS = 12;
const MAX_THREADS = 15;
const MAX_PATCHES = 2;
const MAX_THREAD_BYTES = 128 * 1024;

interface RepoRecord {
  savedAt: number;
  repos: Repository[];
}

interface ListRecord {
  savedAt: number;
  page: Page;
}

interface ThreadRecord {
  savedAt: number;
  updated: string;
  detail: Detail;
  discussion: Discussion;
}

export interface CachedList {
  page: Page;
  fresh: boolean;
  savedAt: number;
}

export interface CachedThread {
  thread: Thread;
  fresh: boolean;
  savedAt: number;
}

export function sameRepo(a: Repository | null | undefined, b: Repository | null | undefined): boolean {
  return !!a && !!b && a.provider === b.provider && a.host === b.host && a.path === b.path;
}

export function repoId(repo: Pick<Repository, "provider" | "host" | "path">): string {
  return `${repo.provider}:${repo.host}/${repo.path}`;
}

export function itemKey(kind: Kind, number: number): string {
  return `${kind}:${number}`;
}

export function targetScope(location: "Local" | { Ssh: { host: string } }): string {
  return location === "Local" ? "local" : `ssh:${location.Ssh.host}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseBucket<T>(raw: string | null): Map<string, T> {
  const map = new Map<string, T>();
  if (!raw) return map;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed) || !Array.isArray(parsed.entries)) return map;
    for (const pair of parsed.entries) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && isObject(pair[1])) {
        map.set(pair[0], pair[1] as T);
      }
    }
  } catch {
    return new Map();
  }
  return map;
}

function serializeBucket<T>(entries: Map<string, T>, max: number): string {
  const kept = [...entries.entries()].slice(-max);
  return JSON.stringify({ v: 1, entries: kept });
}

export interface ForgeCache {
  getRepos(scope: string, cwd: string, hostsKey: string): Promise<Repository[] | null>;
  setRepos(scope: string, cwd: string, hostsKey: string, repos: Repository[]): Promise<void>;
  getList(scope: string, repo: Repository, kind: Kind, listScope: Scope): Promise<CachedList | null>;
  setList(scope: string, repo: Repository, kind: Kind, listScope: Scope, page: Page): Promise<void>;
  getThread(scope: string, repo: Repository, kind: Kind, number: number, expectedUpdated: string): Promise<CachedThread | null>;
  setThread(scope: string, repo: Repository, kind: Kind, number: number, updated: string, thread: Thread): Promise<void>;
  getPatch(scope: string, repo: Repository, number: number, updated: string): string | null;
  setPatch(scope: string, repo: Repository, number: number, updated: string, patch: string): void;
  dedupe<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

export function createForgeCache(options: {
  storage?: CacheStorage;
  now?: () => number;
  repoTtlMs?: number;
  listFreshMs?: number;
} = {}): ForgeCache {
  const storage = options.storage ?? Storage;
  const now = options.now ?? Date.now;
  const repoTtlMs = options.repoTtlMs ?? REPO_CACHE_TTL_MS;
  const listFreshMs = options.listFreshMs ?? LIST_FRESH_MS;

  // Serialize updates per Storage bucket so concurrent writes never clobber.
  const writeChains = new Map<string, Promise<void>>();
  // In-flight request deduplication (deleted as soon as each request settles).
  const inFlight = new Map<string, Promise<unknown>>();
  // Restrained in-memory LRU for PR diffs only (max 2, never written to disk).
  const patches = new Map<string, string>();

  async function readBucket<T>(bucketKey: string): Promise<Map<string, T>> {
    try {
      return parseBucket<T>(await storage.getItem(bucketKey));
    } catch {
      return new Map();
    }
  }

  function updateBucket<T>(bucketKey: string, max: number, mutate: (map: Map<string, T>) => void): Promise<void> {
    const prev = writeChains.get(bucketKey) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      const map = await readBucket<T>(bucketKey);
      mutate(map);
      try {
        await storage.setItem(bucketKey, serializeBucket(map, max));
      } catch {
        // Storage failures must never break live Forge reads.
      }
    });
    writeChains.set(bucketKey, next);
    void next.finally(() => {
      if (writeChains.get(bucketKey) === next) writeChains.delete(bucketKey);
    });
    return next;
  }

  function touch<T>(map: Map<string, T>, key: string, value: T, max: number) {
    map.delete(key);
    map.set(key, value);
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  const repoKey = (scope: string, cwd: string, hostsKey: string) => `${scope}|${cwd}|${hostsKey}`;
  const listKey = (scope: string, repo: Repository, kind: Kind, listScope: Scope) =>
    `${scope}|${repoId(repo)}|${kind}|${listScope}`;
  const threadKey = (scope: string, repo: Repository, kind: Kind, number: number) =>
    `${scope}|${repoId(repo)}|${kind}|${number}`;
  const patchKey = (scope: string, repo: Repository, number: number, updated: string) =>
    `${scope}|${repoId(repo)}|${number}|${updated}`;

  return {
    async getRepos(scope, cwd, hostsKey) {
      const map = await readBucket<RepoRecord>(REPOS_KEY);
      const entry = map.get(repoKey(scope, cwd, hostsKey));
      if (!entry || !Array.isArray(entry.repos) || typeof entry.savedAt !== "number") return null;
      if (now() - entry.savedAt > repoTtlMs) return null;
      return entry.repos;
    },

    async setRepos(scope, cwd, hostsKey, repos) {
      const key = repoKey(scope, cwd, hostsKey);
      const savedAt = now();
      await updateBucket<RepoRecord>(REPOS_KEY, MAX_REPOS, map => {
        touch(map, key, { savedAt, repos }, MAX_REPOS);
      });
    },

    async getList(scope, repo, kind, listScope) {
      const map = await readBucket<ListRecord>(LISTS_KEY);
      const entry = map.get(listKey(scope, repo, kind, listScope));
      if (!entry || !entry.page || !Array.isArray(entry.page.items) || typeof entry.savedAt !== "number") return null;
      return {
        page: entry.page,
        fresh: now() - entry.savedAt <= listFreshMs,
        savedAt: entry.savedAt,
      };
    },

    async setList(scope, repo, kind, listScope, page) {
      const key = listKey(scope, repo, kind, listScope);
      const savedAt = now();
      await updateBucket<ListRecord>(LISTS_KEY, MAX_LISTS, map => {
        touch(map, key, { savedAt, page }, MAX_LISTS);
      });
    },

    async getThread(scope, repo, kind, number, expectedUpdated) {
      const map = await readBucket<ThreadRecord>(THREADS_KEY);
      const entry = map.get(threadKey(scope, repo, kind, number));
      if (!entry || !entry.detail || !entry.discussion || typeof entry.updated !== "string" || typeof entry.savedAt !== "number") {
        return null;
      }
      return {
        thread: { detail: entry.detail, discussion: entry.discussion },
        fresh: Boolean(expectedUpdated) && entry.updated === expectedUpdated,
        savedAt: entry.savedAt,
      };
    },

    async setThread(scope, repo, kind, number, updated, thread) {
      if (!thread.discussion || thread.discussionError) return;
      const record: ThreadRecord = {
        savedAt: now(),
        updated: thread.detail.updated || updated,
        detail: thread.detail,
        discussion: thread.discussion,
      };
      if (JSON.stringify(record).length > MAX_THREAD_BYTES) return;
      const key = threadKey(scope, repo, kind, number);
      await updateBucket<ThreadRecord>(THREADS_KEY, MAX_THREADS, map => {
        touch(map, key, record, MAX_THREADS);
      });
    },

    getPatch(scope, repo, number, updated) {
      const key = patchKey(scope, repo, number, updated);
      const hit = patches.get(key);
      if (hit === undefined) return null;
      touch(patches, key, hit, MAX_PATCHES);
      return hit;
    },

    setPatch(scope, repo, number, updated, patch) {
      touch(patches, patchKey(scope, repo, number, updated), patch, MAX_PATCHES);
    },

    dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const existing = inFlight.get(key) as Promise<T> | undefined;
      if (existing) return existing;
      const promise = fn().finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      });
      inFlight.set(key, promise);
      return promise;
    },
  };
}

export const forgeCache = createForgeCache();
