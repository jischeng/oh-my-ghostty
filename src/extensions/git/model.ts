import { repository, type Change, type Commit, type PatchLine, type Repository, type Run } from "./repository";

export interface GitSource {
  host: string;
  remote: boolean;
  cwd: string;
  run: Run;
}

export interface GitState {
  repo?: Repository;
  history?: Commit[];
  selection?: Change | Commit;
  patch?: PatchLine[];
  loading?: "status" | "history" | "patch";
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
    state = next;
    publish(next);
  }
  function queries(id: number) {
    return repository((argv) => !closed && id === revision ? source.run(argv) : Promise.resolve(null));
  }

  async function select(item: Change | Commit) {
    if (!state.repo || closed || state.loading === "status") return;
    const repo = state.repo;
    const id = ++revision;
    update({ ...state, selection: item, patch: undefined, error: undefined, loading: "patch" });
    try {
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
    if (closed) return;
    const id = ++revision;
    wantsHistory = showHistory;
    update({ ...state, loading: "status", error: undefined });
    try {
      const repo = await queries(id).status();
      if (id !== revision) return;
      update({ repo });
      if (wantsHistory) await history();
    } catch (e) {
      if (id === revision) update({ error: message(e) });
    }
  }

  return {
    refresh, history, select,
    changes() {
      wantsHistory = false;
      if (!state.repo || state.loading === "status") return;
      ++revision;
      update({ repo: state.repo, history: state.history });
    },
    back() {
      if (!state.selection) return;
      ++revision;
      update({ repo: state.repo, history: state.history });
    },
    close() {
      closed = true;
      ++revision;
    },
  };
}
