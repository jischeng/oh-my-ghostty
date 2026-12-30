// Trusted built-ins contribute monochrome resources only. Recognition, layout,
// tint and the Rex/Nex fallback stay with the host.
import { computed, signal, untracked, type ImageAsset } from "nsh";
import { settings } from "./settings";

export const agentNames = {
  amp: "Amp", antigravity: "Antigravity", claude: "Claude Code", cline: "Cline",
  codex: "Codex", copilot: "Copilot", crush: "Crush", cursor: "Cursor Agent",
  devin: "Devin", droid: "Droid", gemini: "Gemini", grok: "Grok",
  hermes: "Hermes", kimi: "Kimi", omp: "OMP", opencode: "OpenCode", pi: "Pi",
  qoder: "Qoder CLI", qodercn: "Qoder CN CLI", qwen: "Qwen Code",
  reasonix: "Reasonix", trae: "Trae",
} as const;
export type AgentKind = keyof typeof agentNames;

export interface AgentIconTheme {
  readonly id: string;
  readonly label: string;
  /** Bundled SVGs, drawn in the host's current text color. Missing marks
   * deliberately use the standard program art. */
  readonly marks: Readonly<Partial<Record<AgentKind, ImageAsset>>>;
}

const nex: AgentIconTheme = { id: "nex", label: "Nex", marks: {} };
interface Contribution { theme: AgentIconTheme; enabled: () => boolean }

const contributions = signal<readonly Contribution[]>([]);
const themes = computed(() => [nex, ...contributions().filter(item => item.enabled()).map(item => item.theme)]);

export const agentIconThemes = computed(() => themes().map(({ id, label }) => ({ value: id, label })));
export const currentAgentIcons = computed(() => {
  const id = settings().agentIconTheme;
  return themes().find(theme => theme.id === id) ?? nex;
});

/** Unloading a pack must not rewrite the saved choice. Re-enabling it
 * restores that choice, unless the user picked another one in the meantime. */
export function registerAgentIcons(theme: AgentIconTheme, enabled: () => boolean = () => true): () => void {
  if (!theme.id || theme.id === nex.id || untracked(contributions).some(item => item.theme.id === theme.id)) {
    throw new Error("Missing or duplicate agent icon theme: " + theme.id);
  }
  const contribution = { theme, enabled };
  contributions.update(items => [...items, contribution]);
  return () => contributions.update(items => items.filter(item => item !== contribution));
}
