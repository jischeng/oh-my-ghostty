// Presentation only. These names must never choose a host, an execution
// target, or an agent to which the user can send input.
import type { PaneInfo } from "../nex/types";
import { agentNames, type AgentKind } from "../state/agentIcons";

export type ProgramPane = Pick<PaneInfo, "name" | "title" | "program">
  & Partial<Pick<PaneInfo, "id" | "context" | "program_status" | "activity">>;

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

export function identifyProgram(pane?: ProgramPane): ProgramKind {
  if (!pane) return "shell";
  if (typeof pane.context?.location === "object") return "ssh";
  const exe = pane.program.split(/[/\\]/).pop() ?? "";
  const known = /^ta(?:\.exe)?$/i.test(exe) ? "trae" : agent(exe);
  if (known) return known;
  const hint = agent(pane.program_status?.app ?? "") ?? titleAgent(pane.title) ?? titleAgent(pane.name ?? "");
  if (hint) return hint;
  for (const [kind, re] of MATCHERS) {
    if (re.test(pane.title) || re.test(pane.program) || (pane.name && re.test(pane.name))) return kind;
  }
  return "shell";
}
