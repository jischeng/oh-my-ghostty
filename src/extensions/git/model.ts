import { repository, type Change, type Commit, type PatchLine, type Run } from "./repository";
import { reviewed, reviewable, snapshot, unknownResult, writeRequest, type CheckedRepository, type Operate, type Write } from "./actions";

export interface GitSource {
  host: string;
  remote: boolean;
  cwd: string;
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
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/** One request chain per visible inspector. Terminals, repositories and individual
 * file selections can change while an SSH command is in flight. */
export function gitModel(source: GitSource, publish: (value: GitState) => void) {
  let state: GitState = {};
  let revision = 0;
  let closed = false;
  let wantsHistory = false;
  function update(next: GitState) {
    if (closed) return;
    state = { ...next, publication: {} };
    publish(state);
  }
  function queries(id: number) {
    return repository((argv) => !closed && id === revision ? source.run(argv) : Promise.resolve(null));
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
      if (id === revision) update({ ...state, loading: undefined, error: message(e) });
    }
  }

  async function history() {
    wantsHistory = true;
    if (!state.repo || closed || state.history || state.loading) return;
    const repo = state.repo;
    const id = ++revision;
    update({ ...state, loading: "history", error: undefined });
    try {
      const commits = await queries(id).history(repo);
      if (id === revision) update({ ...state, history: commits, loading: undefined });
    } catch (e) {
      if (id === revision) update({ ...state, loading: undefined, error: message(e) });
    }
  }

  async function refresh(showHistory = false) {
    if (closed || state.loading === "write") return;
    const id = ++revision;
    wantsHistory = showHistory;
    update({ ...state, loading: "status", error: undefined });
    try {
      let repo: CheckedRepository | undefined;
      let readOnly: string | undefined;
      if (source.operate) {
        try {
          repo = snapshot(await source.operate({ kind: "snapshot" }));
        } catch (e) {
          readOnly = "Read only · " + message(e);
        }
      }
      if (id !== revision) return;
      repo ??= await queries(id).status();
      if (id !== revision) return;
      update({ repo, readOnly });
      if (wantsHistory) await history();
    } catch (e) {
      if (id === revision) update({ error: message(e) });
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
    refresh, history, select, write,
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
