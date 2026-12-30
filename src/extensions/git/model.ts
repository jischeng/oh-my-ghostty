import { platform } from "nsh";
import {
  isNotGitRepoError,
  NOT_GIT_REPO_MESSAGE,
  repository,
  sanitizeGitError,
  type Change,
  type Commit,
  type PatchLine,
  type Run,
} from "./repository";
import { reviewed, reviewable, snapshot, unknownResult, writeRequest, type CheckedRepository, type Operate, type Write } from "./actions";

export interface GitSource {
  host: string;
  remote: boolean;
  cwd: string;
  /** Stable target-bound cache key (`serverGen:pane:gen:location:cwd`). */
  cacheKey?: string;
  run: Run;
  operate?: Operate;
}

export interface GitState {
  /** Identity of one published state. Inspector hosts may add presentation
   * fields by shallow copy. Never use the outer wrapper as the capability. */
  readonly publication?: object;
  repo?: CheckedRepository;
  review?: { proof: string; hunks: string[] };
  readOnly?: string;
  notice?: string;
  history?: Commit[];
  selection?: Change | Commit;
  patch?: PatchLine[];
  loading?: "status" | "history" | "patch" | "write";
  error?: string;
  notGitRepo?: boolean;
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const cleanMessage = (e: unknown) => sanitizeGitError(message(e)) || "Could not read Git status for this folder.";

export type InitialGitState = Pick<GitState, "repo" | "history" | "readOnly" | "error" | "notGitRepo">;

/** One request chain per visible inspector. Terminals, repositories and individual
 * file selections can change while an SSH command is in flight. */
export function gitModel(source: GitSource, publish: (value: GitState) => void, initial?: InitialGitState) {
  let state: GitState = initial
    ? {
        repo: initial.repo,
        history: initial.history,
        readOnly: initial.readOnly,
        error: initial.error,
        notGitRepo: initial.notGitRepo,
      }
    : {};
  let revision = 0;
  let closed = false;
  let wantsHistory = false;
  function update(next: GitState) {
    if (closed) return;
    state = { ...next, publication: {} };
    publish(state);
  }
  function queries(id: number) {
    return repository(
      (argv) => !closed && id === revision ? source.run(argv) : Promise.resolve(null),
      { posixEnv: source.remote || platform.os !== "windows" },
    );
  }

  async function select(item: Change | Commit) {
    if (!state.repo || closed || state.loading === "status" || state.loading === "write") return;
    const repo = state.repo;
    const id = ++revision;
    update({ ...state, selection: item, patch: undefined, review: undefined, notice: undefined, error: undefined, loading: "patch" });
    try {
      if (repo.guard && source.operate && "area" in item && reviewable(item)) {
        try {
          const result = await source.operate({ kind: "review", guard: repo.guard, path: item.path, area: item.area });
          if (id === revision) update({ ...state, ...reviewed(result), loading: undefined });
          return;
        } catch (e) {
          // Keep the existing read-only diff available for unsupported changes.
          if (id !== revision) return;
          update({ ...state, notice: message(e) });
        }
      }
      const patch = await queries(id).patch(repo, item);
      if (id === revision) update({ ...state, patch, loading: undefined });
    } catch (e) {
      if (id === revision) update({ ...state, loading: undefined, error: cleanMessage(e) });
    }
  }

  async function history(force = false) {
    wantsHistory = true;
    if (!state.repo || closed || (!force && state.history) || state.loading) return;
    const repo = state.repo;
    const id = ++revision;
    update({ ...state, loading: "history", error: undefined });
    try {
      const commits = await queries(id).history(repo);
      if (id === revision) update({ ...state, history: commits, loading: undefined });
    } catch (e) {
      if (id === revision) update({ ...state, loading: undefined, error: cleanMessage(e) });
    }
  }

  async function refresh(showHistory = false) {
    if (closed || state.loading === "write") return;
    const id = ++revision;
    wantsHistory = showHistory;
    // Keep warm repo/history/non-repo state visible during background revalidation
    // so tab switches and refreshes never blank the panel.
    update({ ...state, loading: "status", error: state.notGitRepo ? state.error : undefined });
    try {
      let repo: CheckedRepository | undefined;
      let readOnly: string | undefined;
      if (source.operate) {
        try {
          const res = await source.operate({ kind: "snapshot" });
          if (id !== revision) return;
          if (res.error && isNotGitRepoError(res.error)) {
            update({ error: NOT_GIT_REPO_MESSAGE, notGitRepo: true });
            return;
          }
          repo = snapshot(res);
        } catch (e) {
          const msg = message(e);
          if (isNotGitRepoError(msg)) {
            if (id === revision) update({ error: NOT_GIT_REPO_MESSAGE, notGitRepo: true });
            return;
          }
          readOnly = "Read only · " + (sanitizeGitError(msg) || msg);
        }
      }
      if (id !== revision) return;
      repo ??= await queries(id).status();
      if (id !== revision) return;
      const keepHistory = state.history && (state.repo?.oid === repo.oid || wantsHistory) ? state.history : undefined;
      update({ repo, history: keepHistory, readOnly });
      if (wantsHistory) await history(true);
    } catch (e) {
      const raw = message(e);
      const notGit = isNotGitRepoError(raw);
      if (id === revision) update({ error: notGit ? NOT_GIT_REPO_MESSAGE : sanitizeGitError(raw) || raw, notGitRepo: notGit });
    }
  }

  async function quickToggleStage(item: Change) {
    if (closed || state.loading || state.error || !state.repo?.guard || !source.operate || !reviewable(item)) return;
    const repo = state.repo;
    const guard = repo.guard!;
    const kind = item.area === "staged" ? "unstage" : "stage";
    const id = ++revision;
    update({ ...state, loading: "write", notice: undefined });
    try {
      const rev = await source.operate({ kind: "review", guard, path: item.path, area: item.area });
      if (closed || id !== revision) return;
      if (rev.error || !rev.proof) {
        update({ ...state, loading: undefined, notice: rev.error || "Refresh Git to stage this file." });
        return;
      }
      const result = await source.operate({
        kind, guard, proof: rev.proof, area: item.area, path: item.path,
      }).catch(() => ({ unknown: true, error: undefined, applied: false }));
      if (closed || id !== revision) return;
      if (!result.applied) {
        update({ error: result.error ? sanitizeGitError(result.error) : unknownResult });
        return;
      }
      // Keep current repo list on screen until refresh completes cleanly.
      state = { ...state, loading: undefined };
      await refresh(wantsHistory);
    } catch (e) {
      if (closed || id !== revision) return;
      update({ ...state, loading: undefined, notice: message(e) });
    }
  }

  async function write(expected: GitState, action: Write) {
    if (closed || !state.publication || expected.publication !== state.publication ||
        state.loading || state.error || !state.repo || !source.operate) return;
    const item = state.selection;
    if (item && !("area" in item)) return;
    const request = writeRequest(state.repo, item, state.review, action);
    if (!request) return;
    const id = ++revision;
    update({ ...state, loading: "write", notice: undefined });
    // A timeout, teardown or malformed response never authorizes another
    // attempt. Only an explicit refresh can arm a new write after failure.
    const result = await source.operate(request).catch(() => ({ unknown: true, error: undefined, applied: false }));
    if (closed || id !== revision) return;
    if (!result.applied) {
      update({ error: result.error || unknownResult });
      return;
    }
    update({});
    await refresh();
  }

  return {
    refresh, history, select, write, quickToggleStage,
    changes() {
      wantsHistory = false;
      if (!state.repo || state.loading === "status" || state.loading === "write") return;
      ++revision;
      update({ repo: state.repo, history: state.history, readOnly: state.readOnly });
    },
    back() {
      if (!state.selection || state.loading === "write") return;
      ++revision;
      update({ repo: state.repo, history: state.history, readOnly: state.readOnly });
    },
    close() {
      closed = true;
      ++revision;
    },
  };
}
