import type { CommandResult } from "../../nex/target";
import { ForgeError, itemNumber, type Item, type Problem, type Query, type Repository } from "./model";
import { repositories, validHost } from "./remotes";

export type Run = (argv: string[], timeoutMs: number) => Promise<CommandResult | null>;

// Only hosts explicitly entered in Settings supplement the two public sites.
// Invalid edits and ambiguous provider assignments must not select a CLI.
export function configuredHosts(github: string, gitlab: string) {
  const hosts = new Map<string, Repository["provider"]>();
  for (const provider of ["github", "gitlab"] as const) {
    const raw = provider === "github" ? github : gitlab;
    if (typeof raw !== "string") return null;
    for (const name of raw.toLowerCase().split(/[,\s]+/).filter(Boolean)) {
      if (!validHost(name) || ["github.com", "gitlab.com", "ssh.github.com", "altssh.gitlab.com"].includes(name)
        || hosts.has(name)) return null;
      hosts.set(name, provider);
    }
  }
  return hosts;
}

function decode(bytes: number[]) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    throw new ForgeError("invalid");
  }
}

// Never include stderr, environment values or the original Git URLs in UI
// messages. Both CLI tools may include credentials and private paths in errors.
function classify(message: string, code?: number): Problem {
  if (code === 127 || /command not found|no such file or directory|os error 2\b|\bENOENT\b/i.test(message)) return "missing";
  if (/rate[ _-]?limit|too many requests|\b429\b/i.test(message)) return "rate";
  if (code === 4 || /auth login|not logged|unauthenticated|authentication required|bad credentials|unauthorized|invalid token|\b401\b/i.test(message)) return "auth";
  if (/forbidden|not[_ ]found|access denied|resource not accessible|insufficient[_ ]scopes|could not resolve to a repository|\b40[34]\b/i.test(message)) return "denied";
  if (/validation[_ ]failed|undefinedField|cannot query field|field .+ does(n't| not) exist/i.test(message)) return "invalid";
  if (/timed? ?out|deadline exceeded/i.test(message)) return "timeout";
  if (/output exceeded|exec-limit/i.test(message)) return "large";
  return "connection";
}

// GraphQL errors may accompany a successful process exit or appear on
// stdout alongside a generic nonzero CLI error. Never expose either stream.
function graphqlProblem(data: unknown): Problem | null {
  if (!data || typeof data !== "object" || !("errors" in data) || !Array.isArray(data.errors) || !data.errors.length) return null;
  const problem = classify(JSON.stringify(data.errors));
  return problem === "connection" ? "invalid" : problem;
}

async function execute(run: Run, argv: string[], git = false) {
  let result: CommandResult | null;
  try {
    result = await run(argv, git ? 5000 : 20000);
  } catch (error) {
    const problem = classify(String(error) + (error && typeof error === "object" && "code" in error ? " " + error.code : ""));
    throw new ForgeError(git && problem === "missing" ? "git" : problem);
  }
  if (!result) throw new ForgeError("unavailable");
  if (result.code !== 0) {
    const message = decode(result.stderr);
    if (git) throw new ForgeError(/not a git repository|不是.*git.*仓库/i.test(message) ? "notRepo" : "git");
    let reason = classify(message, result.code);
    if (reason === "connection" && result.stdout.length) {
      try { reason = graphqlProblem(JSON.parse(decode(result.stdout))) ?? reason; }
      catch { /* The CLI may return non-JSON output on failure. */ }
    }
    throw new ForgeError(reason);
  }
  return decode(result.stdout);
}

export async function discover(run: Run, hosts: ReadonlyMap<string, Repository["provider"]>, posix = false) {
  // Git translates the (fetch)/(push) markers under some locales.
  const git = ["git", "--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "remote", "-v"];
  const raw = await execute(run, posix ? ["/usr/bin/env", "LC_ALL=C", ...git] : git, true);
  const repos = repositories(raw, hosts);
  if (!repos.length) throw new ForgeError("noRemote");
  return repos;
}

// Do not read repo-local CLI settings. macOS GUI processes often lack
// Homebrew in PATH. Arguments stay separate from this fixed POSIX script.
const launch = [
  'cd / || exit 1',
  'export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/go/bin:/snap/bin"',
  'export GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 GLAB_CHECK_UPDATE=false GLAB_SEND_TELEMETRY=false NO_COLOR=1',
  'exec "$@"',
].join("\n");

function invoke(run: Run, posix: boolean, argv: string[]) {
  return execute(run, posix ? ["/bin/sh", "-c", launch, "omg-forge", ...argv] : argv);
}

/** Remote patches stay in memory. Never check out branches or apply a diff. */
export async function readPatch(run: Run, posix: boolean, repo: Repository, item: Item) {
  if (item.kind !== "pr") throw new ForgeError("invalid");
  const n = itemNumber(item.number);
  const args = repo.provider === "github"
    ? ["gh", "api", "--hostname", repo.host, "--method", "GET", "-H", "Accept: application/vnd.github.diff", "repos/" + repo.path + "/pulls/" + n]
    : ["glab", "api", "--hostname", repo.host, "--method", "GET", "projects/" + encodeURIComponent(repo.path) + "/merge_requests/" + n + "/raw_diffs"];
  const raw = await invoke(run, posix, args);
  if (raw && !raw.startsWith("diff --git ")) throw new ForgeError("invalid");
  return raw;
}

export function cliQuery(run: Run, posix: boolean): Query {
  return async argv => {
    const raw = await invoke(run, posix, argv);
    try {
      const data: unknown = JSON.parse(raw);
      const problem = graphqlProblem(data);
      if (problem) throw new ForgeError(problem);
      return data;
    } catch (error) {
      if (error instanceof ForgeError) throw error;
      throw new ForgeError("invalid");
    }
  };
}
