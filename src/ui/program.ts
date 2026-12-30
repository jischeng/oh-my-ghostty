// Presentation only. These names must never choose a host, an execution
// target, or an agent to which the user can send input.
import type { PaneInfo } from "../nex/types";
import { agentNames, type AgentKind } from "../state/agentIcons";

export type ProgramPane = Pick<PaneInfo, "name" | "title" | "program">
  & Partial<Pick<PaneInfo, "id" | "cwd" | "context" | "program_status" | "activity">>;

const toolNames = {
  agent: "Agent", editor: "Editor", git: "Git", docker: "Containers", ssh: "SSH",
  build: "Build", runtime: "Runtime", shell: "Shell",
} as const;
export type ProgramKind = AgentKind | keyof typeof toolNames;
export const programNames = { ...toolNames, ...agentNames };

const agents = new Map<string, AgentKind>();
for (const id of Object.keys(agentNames) as AgentKind[]) {
  agents.set(id, id);
  agents.set(agentNames[id].toLowerCase(), id);
}
const aliases: Record<string, AgentKind> = {
  agy: "antigravity", "claude-code": "claude", openai: "codex", "cursor-agent": "cursor",
  "gemini-cli": "gemini", "github-copilot": "copilot", "oh-my-pi": "omp", "pi-coding-agent": "pi",
  qodercli: "qoder", qoderclicn: "qodercn", "qoder-cn": "qodercn", "qwen-code": "qwen",
  "trae-cli": "trae", traecli: "trae", "trae-agent": "trae",
};
for (const [name, kind] of Object.entries(aliases)) agents.set(name, kind);

function agent(value: string) {
  return agents.get(value.trim().toLowerCase().replace(/\.(exe|cmd|bat)$/, ""));
}

// A leading command or decorated app name, not a substring of a repo,
// path or task description. Short aliases like "ta" are executable-only.
function titleAgent(text: string) {
  const title = text.trim().replace(/^[^\p{L}\p{N}./\\~]+\s*/u, "");
  return agent(title) ?? agent(title.split(/[\s:]/, 1)[0]);
}

const MATCHERS: [keyof typeof toolNames, RegExp][] = [
  ["editor", /(?:^|[\s/\\:_.-])(nvim|neovim|vim|vi|hx|helix|nano|emacs)(?:$|[\s/\\:_.-])/i],
  ["git", /(?:^|[\s/\\:_.-])(lazygit|git|tig|gh|jj)(?:$|[\s/\\:_.-])/i],
  ["docker", /(?:^|[\s/\\:_.-])(docker|podman|kubectl|k9s|orb)(?:$|[\s/\\:_.-])/i],
  ["ssh", /(?:^|[\s/\\:_.-])(ssh|mosh|tmux|screen)(?:$|[\s/\\:_.-])/i],
  ["build", /(?:^|[\s/\\:_.-])(cargo|rustc|nsh|make|just|zig|go|bazel|cmake)(?:$|[\s/\\:_.-])/i],
  ["runtime", /(?:^|[\s/\\:_.-])(node|bun|deno|npm|pnpm|yarn|python|python3|ipython|uv|ruby|irb)(?:$|[\s/\\:_.-])/i],
];

const REMOTE_WRAPPERS = /^(?:omgd|ssh|ssh\.exe|nexd)$/i;

/** Local transport binaries wrapping a managed `omgd` remote pane's PTY.
 * Never a signal of what is running on the remote machine. */
export function isRemoteWrapper(program: string): boolean {
  const exe = program.trim().split(/[/\\]/).pop() ?? "";
  return REMOTE_WRAPPERS.test(exe);
}

/** Shell prompt OSC titles like `user@host: ~/repo` or `~/projects/omg-ssh`
 * describe the current shell location, not a running foreground tool. */
export function isShellPromptTitle(title: string, cwd?: string): boolean {
  const t = title.trim();
  if (!t) return false;
  if (/^~(?:\/|$)/.test(t)) return true;
  if (/^[^\s@:]+@[^\s:]+:\s*(?:~|\/|\.{2})/.test(t)) return true;
  if (/^[^\s@:]+@[^\s:]+$/.test(t)) return true;
  if (cwd) {
    const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
    const normTitle = t.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
    if (normTitle === normCwd) return true;
    const base = normCwd === "/" ? "/" : normCwd.split("/").filter(Boolean).pop() ?? "";
    const hostPrompt = /^[^\s@:]+@[^\s:]+:\s*(.+)$/.exec(t);
    if (hostPrompt && base && hostPrompt[1].trim() === base) return true;
  }
  return false;
}

export function identifyProgram(pane?: ProgramPane): ProgramKind {
  if (!pane) return "shell";
  const remote = typeof pane.context?.location === "object";
  const exe = pane.program.split(/[/\\]/).pop() ?? "";
  const effectiveExe = remote && REMOTE_WRAPPERS.test(exe) ? "" : exe;
  const effectiveProgram = remote && REMOTE_WRAPPERS.test(exe) ? "" : pane.program;
  const known = effectiveExe ? (/^ta(?:\.exe)?$/i.test(effectiveExe) ? "trae" : agent(effectiveExe)) : undefined;
  if (known) return known;
  const promptTitle = isShellPromptTitle(pane.title, pane.cwd);
  const hint = agent(pane.program_status?.app ?? "") ?? (promptTitle ? undefined : titleAgent(pane.title)) ?? titleAgent(pane.name ?? "");
  if (hint) return hint;
  const matchTitle = promptTitle ? "" : pane.title;
  for (const [kind, re] of MATCHERS) {
    if (re.test(matchTitle) || (effectiveProgram && re.test(effectiveProgram)) || (pane.name && re.test(pane.name))) return kind;
  }
  return "shell";
}
