// Read-only Git queries. The host supplies one pane-bound argv runner.
// Only paths from the NUL-delimited index and full commit IDs are queried.
export type Run = (argv: string[]) => Promise<{ code: number; stdout: number[]; stderr: number[] } | null>;

export type Change = {
  id: string;
  area: "staged" | "working" | "untracked" | "conflict";
  status: string;
  path: string;
  from?: string;
  directory?: boolean;
};

export type Commit = { id: string; author: string; date: string; subject: string };
export type Repository = { root: string; branch: string; oid: string; changes: Change[] };
export type PatchLine = { kind: "meta" | "hunk" | "add" | "remove" | "context"; text: string; number: string };

const hash = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const posixLocaleEnv = ["env", "LC_ALL=C", "LANG=C", "LANGUAGE=C"];
const git = ["git", "--no-pager", "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "color.ui=false", "-c", "log.showSignature=false"];
const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--unified=3", "--no-color-moved"];
const decode = (bytes: number[], strict = true) => new TextDecoder("utf-8", { fatal: strict, ignoreBOM: true }).decode(new Uint8Array(bytes));

export const NOT_GIT_REPO_MESSAGE = "This folder is outside a Git repository.";

const NOT_GIT_REPO_RE =
  /not a git repository|outside a git repository|must be run in a work tree|不是\s*git\s*仓库|并非\s*git\s*仓库|不在\s*git\s*仓库|必须在一个工作区中运行|git\s*リポジトリではありません|kein\s+git-repository|n'est pas un dépôt git|no es un repositorio git|não é um repositório git|не является git-репозиторием|git 저장소가 아닙니다/i;

const REPO_ACCESS_ERROR_RE =
  /dubious ownership|safe\.directory|permission denied|operation not permitted|not found|no such file|unable to read|权限|可疑所有权/i;

const CLI_PREFIX_RE = /^(?:(?:fatal|error|warning)\s*:\s*|(?:致命错误|错误|警告)\s*[：:]\s*)/i;
const CLI_HINT_LINE_RE = /^(?:hint\s*:|提示\s*[：:])/i;

export function isNotGitRepoError(text: string): boolean {
  return NOT_GIT_REPO_RE.test(text);
}

/** Normalize raw Git CLI stderr (including localized fatal/error prefixes) into
 * calm, concise UI copy so raw CLI stderr is never dumped directly into the
 * Inspector. Clean application and hook messages pass through untouched. */
export function sanitizeGitError(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (isNotGitRepoError(trimmed)) return NOT_GIT_REPO_MESSAGE;
  if (/dubious ownership|safe\.directory|可疑所有权/i.test(trimmed)) {
    return "Git blocked this folder because its owner differs. Mark it safe in the terminal.";
  }
  if (/permission denied|operation not permitted|权限不够/i.test(trimmed)) {
    return "Permission denied while reading this Git repository.";
  }
  if (/command not found|executable file not found|no such file or directory.*\bgit\b/i.test(trimmed)) {
    return "Git is not installed or unavailable on PATH.";
  }
  if (/index\.lock|another git process/i.test(trimmed)) {
    return "Git index is busy. Finish other Git operations and refresh.";
  }
  const hasCliPrefix = CLI_PREFIX_RE.test(trimmed);
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !CLI_HINT_LINE_RE.test(line));
  if (hasCliPrefix || lines.length < trimmed.split(/\r?\n/).filter((l) => l.trim()).length) {
    const first = (lines[0] ?? "").replace(CLI_PREFIX_RE, "").trim();
    if (!first) return "Could not read Git status for this folder.";
    const formatted = /^[a-z]/.test(first) ? first[0]!.toUpperCase() + first.slice(1) : first;
    return formatted.slice(0, 200);
  }
  return trimmed.slice(0, 300);
}

function pathOf(raw: string): string {
  if (!raw || raw.startsWith("/") || raw.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Invalid repository path");
  }
  return raw;
}

export function parseStatus(root: string, raw: string): Repository {
  if (!raw.endsWith("\0")) throw new Error("Incomplete Git status output");
  const fields = raw.split("\0");
  let oid = "";
  let branch = "";
  const changes: Change[] = [];
  for (let i = 0; i < fields.length; i++) {
    const line = fields[i]!;
    if (!line) continue;
    if (line.startsWith("# branch.oid ")) oid = line.slice("# branch.oid ".length);
    if (line.startsWith("# branch.head ")) branch = line.slice("# branch.head ".length);
    if (line.startsWith("# ") || line.startsWith("! ")) continue;
    if (line.startsWith("? ")) {
      // Even with --untracked-files=all a nested repository is a directory.
      // Keep it visible, but never ask --no-index to traverse its contents.
      const directory = line.endsWith("/");
      const path = pathOf(directory ? line.slice(2, -1) : line.slice(2));
      changes.push({ id: "untracked:" + path, area: "untracked", status: "?", path, directory });
      continue;
    }
    const kind = line[0];
    // v2 has 8, 9 or 10 space-separated fields before the verbatim path.
    const count = kind === "1" ? 8 : kind === "2" ? 9 : kind === "u" ? 10 : 0;
    if (!count) throw new Error("Unsupported Git status record");
    let offset = 0;
    for (let n = 0; n < count; n++) {
      offset = line.indexOf(" ", offset) + 1;
      if (!offset) throw new Error("Incomplete Git status record");
    }
    const path = pathOf(line.slice(offset));
    const from = kind === "2" ? pathOf(fields[++i] ?? "") : undefined;
    if (kind === "u") {
      changes.push({ id: "conflict:" + path, area: "conflict", status: "U", path });
      continue;
    }
    for (const area of ["staged", "working"] as const) {
      const status = line[area === "staged" ? 2 : 3]!;
      if (status !== ".") changes.push({ id: area + ":" + path, area, status, path, from: "RC".includes(status) ? from : undefined });
    }
  }
  if (!branch || !(oid === "(initial)" || hash.test(oid))) throw new Error("Incomplete branch information");
  return { root, branch: branch === "(detached)" ? "HEAD · " + oid.slice(0, 8) : branch, oid, changes };
}

export function parseLog(raw: string): Commit[] {
  const fields = raw.split("\0");
  const commits: Commit[] = [];
  if (fields.at(-1) === "") fields.pop();
  for (let i = 0; i < fields.length; i += 4) {
    const id = fields[i]!;
    if (!hash.test(id) || i + 3 >= fields.length) throw new Error("Incomplete Git history");
    commits.push({ id, author: fields[i + 1]!, date: fields[i + 2]!, subject: fields[i + 3]! || "(no subject)" });
  }
  return commits;
}

export function parsePatch(raw: string): PatchLine[] {
  let old = 0, next = 0, hunk = false;
  const rows: PatchLine[] = [];
  for (const text of raw.replace(/\n$/, "").split("\n")) {
    if (!text) continue;
    if (text.startsWith("diff ")) hunk = false;
    const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (range) {
      old = Number(range[1]);
      next = Number(range[2]);
      hunk = true;
      rows.push({ kind: "hunk", text, number: "" });
    } else if (hunk && text.startsWith("+")) {
      rows.push({ kind: "add", text, number: String(next++) });
    } else if (hunk && text.startsWith("-")) {
      rows.push({ kind: "remove", text, number: String(old++) });
    } else if (hunk && text.startsWith(" ")) {
      old++;
      rows.push({ kind: "context", text, number: String(next++) });
    } else if (!/^(index |--- |\+\+\+ )/.test(text)) {
      rows.push({ kind: "meta", text, number: "" });
    }
  }
  return rows;
}

export function repository(run: Run, options: { posixEnv?: boolean } = {}) {
  const command = options.posixEnv === false ? git : [...posixLocaleEnv, ...git];
  async function read(args: string[], opts: { allowDiff?: boolean; text?: boolean; toplevel?: boolean } = {}) {
    const r = await run([...command, ...args]);
    if (!r) throw new Error("The active pane changed");
    if (r.code !== 0 && !(opts.allowDiff && r.code === 1)) {
      const reason = decode(r.stderr, false).trim();
      if (isNotGitRepoError(reason) || (opts.toplevel && r.code === 128 && !REPO_ACCESS_ERROR_RE.test(reason))) {
        throw new Error(NOT_GIT_REPO_MESSAGE);
      }
      throw new Error(sanitizeGitError(reason) || "Git exited with code " + r.code);
    }
    try {
      return decode(r.stdout, !opts.text);
    } catch {
      throw new Error("This repository contains a path that cannot be read as UTF-8.");
    }
  }
  return {
    async status(): Promise<Repository> {
      const root = (await read(["rev-parse", "--show-toplevel"], { toplevel: true })).replace(/\n$/, "");
      if (!root) throw new Error("Git did not report a worktree.");
      const raw = await read(["-C", root, "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--ignore-submodules=dirty"]);
      return parseStatus(root, raw);
    },
    async history(repo: Repository) {
      if (repo.oid === "(initial)") return [];
      if (!hash.test(repo.oid)) throw new Error("Invalid Git revision");
      return parseLog(await read(["-C", repo.root, "log", "-40", "-z", "--no-show-signature", "--format=%H%x00%an%x00%as%x00%s", repo.oid, "--"], { text: true }));
    },
    async patch(repo: Repository, item: Change | Commit) {
      const base = ["-C", repo.root];
      if (!("area" in item)) {
        if (!hash.test(item.id)) throw new Error("Invalid Git revision");
        return parsePatch(await read([...base, "show", ...diffFlags, "--format=", "--first-parent", item.id, "--"], { text: true }));
      }
      const path = pathOf(item.path);
      if (item.area === "untracked") {
        if (item.directory) return [];
        return parsePatch(await read([...base, "diff", "--no-index", ...diffFlags, "--", "/dev/null", path], { allowDiff: true, text: true }));
      }
      const args = [...base, "diff", ...diffFlags, "--find-renames"];
      if (item.area === "staged") args.push("--cached");
      args.push("--");
      if (item.from) args.push(pathOf(item.from));
      args.push(path);
      return parsePatch(await read(args, { text: true }));
    },
  };
}
