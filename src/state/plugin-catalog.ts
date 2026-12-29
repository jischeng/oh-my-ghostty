// The Rex plugins Settings ▸ Plugins lists: every entry of the community
// registry (github.com/bedirhangull/rex-plugin-registry, published as
// registry.json) and of rexplugins.dev (every GitHub repository tagged
// rex-plugin, published as index.json), with what Nex adds by id. SUPPORTED are those that use
// only what Nex's `rex` API has (see nex-native's plugins/rex.lua): they
// install, with their `fields` as a form (keys are the plugin's own
// `setup` options). The others are listed, greyed, with what Nex lacks.

import { computed, platform, signal, Storage } from "nsh";

export interface PluginField {
  /** The option's name; for a secret, the Keychain service. */
  key: string;
  label: string;
  kind: "text" | "switch" | "secret";
  description?: string;
  placeholder?: string;
  /** The plugin does nothing without it. */
  required?: boolean;
  /** A switch's value when unset. */
  default?: boolean;
  /** Where to create the key. */
  url?: string;
}

/** An entry of the registry, as plugins/*.json has it. */
export interface RegistryPlugin {
  id: string;
  name: string;
  description: string;
  /** The repository's URL. */
  repository: string;
  /** Leave out when it works everywhere. */
  platforms?: readonly string[];
}

/** What Nex adds to a supported registry entry. */
interface PluginOverride {
  name?: string;
  description?: string;
  /** The plugin's Lua file, where the repository has no init.lua. */
  entry?: string;
  /** Where Nex runs it, when that is narrower than the registry says. */
  platforms?: readonly string[];
  fields?: readonly PluginField[];
}

export interface CatalogPlugin {
  id: string;
  name: string;
  description: string;
  /** `owner/repo` on GitHub. */
  repository: string;
  /** The repository's page. */
  url: string;
  entry?: string;
  platforms: readonly string[];
  fields: readonly PluginField[];
  /** Nex can run it; otherwise `reason` says what it lacks. */
  supported: boolean;
  reason?: string;
}

const ISSUE_FIELDS: readonly PluginField[] = [
  { key: "dir", label: "Folder", kind: "text", description: "Where an issue's tab opens.", placeholder: "~/code/app" },
  { key: "command", label: "Command", kind: "text", description: "Run in the new tab. {id}, {title}, {branch} and {url} are the issue's.", placeholder: "git switch -c {branch}" },
  { key: "start", label: "Move to In Progress", kind: "switch", description: "When you pick an issue.", default: true },
];

const SUPPORTED: Record<string, PluginOverride> = {
  diffdeck: {
    name: "DiffDeck",
    description: "Shows the folder's uncommitted Git changes in a pane.",
    platforms: ["macos", "linux"],
  },
  linear: {
    name: "Linear",
    description: "Starts one of your Linear issues in its own tab.",
    platforms: ["macos"],
    fields: [
      { key: "linear-api-key", label: "API key", kind: "secret", description: "Kept in the macOS Keychain.", url: "https://linear.app/settings/account/security" },
      { key: "team", label: "Team", kind: "text", description: "Lists only this team's issues.", placeholder: "ENG" },
      ...ISSUE_FIELDS,
    ],
  },
  jira: {
    name: "Jira",
    description: "Starts one of your Jira issues in its own tab.",
    platforms: ["macos"],
    fields: [
      { key: "site", label: "Site", kind: "text", required: true, placeholder: "your-team.atlassian.net" },
      { key: "email", label: "Email", kind: "text", required: true, description: "Of the account the API token is for.", placeholder: "you@example.com" },
      { key: "jira-api-token", label: "API token", kind: "secret", description: "Kept in the macOS Keychain.", url: "https://id.atlassian.com/manage-profile/security/api-tokens" },
      { key: "project", label: "Project", kind: "text", description: "Lists only this project's issues.", placeholder: "ENG" },
      ...ISSUE_FIELDS,
    ],
  },
  homemade: {
    name: "Homemade",
    description: "Opens your Homemade VMs over SSH. Needs the homemade command.",
    entry: "homemade.lua",
    platforms: ["macos", "linux"],
  },
  "rex-claude-history": {
    name: "Claude History",
    description: "Opens one of your closed Claude Code sessions again in a new tab.",
  },
  "rex-worktree": {
    name: "Worktree",
    description: "Opens each Git worktree in a tab of its repository's session.",
    entry: "lua/init.lua",
    fields: [
      { key: "worktree_root", label: "Worktrees folder", kind: "text", description: "Where new worktrees go.", placeholder: "~/code/worktrees" },
      { key: "branch_prefix", label: "Branch prefix", kind: "text", description: "Starts the name of a new worktree's branch.", placeholder: "feat/" },
    ],
  },
  download: {
    name: "Download",
    description: "Downloads a file from the focused terminal's machine, local or remote.",
    entry: "download.lua",
    platforms: ["macos"],
    fields: [
      { key: "key", label: "Shortcut", kind: "text", description: "Picks a file to download.", placeholder: "alt+cmd+s" },
      { key: "dir", label: "Folder", kind: "text", description: "Where downloads go.", placeholder: "~/Downloads" },
    ],
  },
  clickup: {
    name: "ClickUp",
    description: "Browse your ClickUp tasks in a side pane, and start one in its own tab.",
    platforms: ["macos"],
    fields: [
      { key: "clickup-api-key", label: "API key", kind: "secret", description: "Kept in the macOS Keychain.", url: "https://app.clickup.com/settings/apps" },
      ...ISSUE_FIELDS,
    ],
  },
  handoff: {
    name: "Agent Handoff",
    description: "When Claude Code or Codex stops, opens another agent in a new tab, briefed on its last reply.",
    platforms: ["macos"],
  },
  "rex-tree": {
    name: "File Tree",
    description: "A live file tree beside Claude Code or Codex. Needs the rextree program (brew install travelingflwr/tap/rextree).",
    entry: "rex/rextree.lua",
    platforms: ["macos", "linux"],
  },
  "rex-routines": {
    name: "Routines",
    description: "Starts a saved prompt for your coding agent in a tab of each of its projects. By hand only: no schedules or routines view on OMG.",
    platforms: ["macos", "linux"],
    fields: [
      { key: "key", label: "Shortcut", kind: "text", description: "Picks a routine to run.", placeholder: "shift+cmd+r" },
      { key: "agent", label: "Agent command", kind: "text", description: "{prompt} and {name} are the routine's.", placeholder: "claude --name {name} -- {prompt}" },
    ],
  },
  filecmd: {
    name: "File Command",
    description: "Runs a command of your choice, such as less, on a copied file path in a floating pane.",
    entry: "filecmd.lua",
    platforms: ["macos"],
    fields: [{ key: "key", label: "Shortcut", kind: "text", description: "Picks a command to run on the copied path.", placeholder: "alt+cmd+o" }],
  },
  diffnote: {
    name: "Diffnote",
    description: "Reviews the focused folder's Git diff in a floating pane, with line comments. Needs the diffnote program (github.com/galihhhp/diffnote).",
    entry: "rex/diffnote.lua",
    platforms: ["macos", "linux"],
    fields: [{ key: "key", label: "Shortcut", kind: "text", description: "Opens diffnote on the focused folder.", placeholder: "cmd+shift+r" }],
  },
  // Found on rexplugins.dev (every GitHub repository tagged rex-plugin).
  "rex-ghq": {
    name: "ghq",
    description: "Opens one of your ghq repositories in a tab. Needs the ghq command.",
    entry: "lua/rex-ghq/init.lua",
    platforms: ["macos", "linux"],
    fields: [{ key: "key", label: "Shortcut", kind: "text", description: "Picks a repository.", placeholder: "cmd+g" }],
  },
  "rex-open-in": {
    name: "Open In",
    description: "Opens the focused terminal's folder in your editor.",
    entry: "lua/rex_open_in.lua",
    platforms: ["macos", "linux"],
    fields: [{ key: "key", label: "Shortcut", kind: "text", description: "Picks an editor.", placeholder: "cmd+shift+o" }],
  },
  "panes-rex": {
    name: "Panes",
    description: "Rotates a split, pulls another pane beside the focused one, or goes to a pane you pick.",
    entry: "lua/panes/init.lua",
  },
  "rex-obsidian": {
    name: "Obsidian",
    description: "Adds to today's daily note, starts a note from a template, or opens a note in your editor.",
  },
  "java-dev-rex-plugins": {
    name: "Java Dev",
    description: "Runs Maven, Gradle and Docker tasks for the focused project in a pane.",
    entry: "lua/java-dev-rex-plugins/init.lua",
    platforms: ["macos", "linux"],
  },
};

const SERVER = "Needs Rex's server.";
// Draws its view in a window of its own, laid over the pane it finds in
// Rex's window (by Rex's window owner and its session.view layout).
const OVERLAY = "Draws over Rex's own window, so it can't find an OMG pane.";

/** What Nex lacks for each registry entry it can't run. */
const REASONS: Record<string, string> = {
  rexphone: OVERLAY,
  "revyl-rex": OVERLAY,
  rexstage: OVERLAY,
  "tuist-rex": "Needs its Node packages built on install (npm ci); its simulator needs Kitty images.",
  "rex-agent-resume": "Needs Rex's Program Resume (resume.trust rules).",
  "rex-hostcolor": "Runs as a launchd listener through Rex's rex command; its headers need session.set_block_label.",
  numpane: "Loads its modules as rext.plugins.numpane.*; its numbers need Rex's Program Resume.",
  "rex-sidebar": "Needs its installer and renderer build, and Rex's pane events (block_closed, session_view_changed).",
  "rex-fingers": SERVER,
  rexcraft: SERVER,
  "rex-crew": SERVER,
  herdrex: SERVER,
  "rex-beside": SERVER,
  leaf: SERVER,
  rexq: SERVER,
  // rexplugins.dev: what each one calls that Nex lacks.
  "rex-fzf-url": "Reads the terminal's scrollback (block methods format, blob_read, size).",
  "rex-auto-title": "Names tabs with session.set_window_label.",
  "rex-git-tab-status": "Names tabs with session.set_window_label.",
  "rex-tutor": "Needs Rex's keymap, settings and layout calls (client.keymap, session.zoom_block, rex.layout).",
  "rex-agents": "Needs rex.set, rex.match and session.transfer_window.",
  "rex-agent-relay": "Types into another pane (block method terminal.write).",
  "rex-plugins": "Needs Rex's input and copy calls (block method input, client.queue pane.copy).",
  "rex-navigator-nvim": "Needs session.focus_direction and the rex actions command.",
  "rex-atuin": "Types into a pane and reads Program Resume (terminal.write, program_resume_records).",
  "rex-ledger": "Reads and types into the terminal (block methods format, write).",
  "rex-worktree-ops": "Needs rex.layout, session.attach_all and the ports block method.",
  "barad-rex": "Needs rex.set, rex.match and pane labels (session.set_block_label).",
  "rex-ports": "Reads the terminal and its ports (block methods format, blob_read, ports).",
  "rex-resume-rules": "Needs rex.set, rex.match and Program Resume.",
  "rex-ladybird": "Draws with Kitty images and asks the pane's size.",
  "rex-tidy-sidebar": "Needs Rex's sidebar calls (session.collapse_others, transfer_window, move).",
  "rex-git": "Needs session.move_window.",
  rexfold: "A terminal app of its own, not a plugin.",
  amber: "A plugin manager for Rex; OMG installs plugins itself.",
  memex: "Its plugin needs session.zoom_block and the rex resume-last command.",
  rexdiff: "Its launcher needs session.zoom_block.",
  "rex-workspaces": "Needs rex.exec.session, rex.layout and its own CLI.",
  "rex-explorer": "Needs rex.exec.session and rex.layout.",
  "worktree-launcher": "Needs Rex's keymap calls and remote servers.",
  "rex-grapple": "Needs Rex's copy mode (client.queue pane.copy_mode).",
};

/** Offline, before the registry was first read: the supported ones. */
const BUILT_IN: readonly RegistryPlugin[] = [
  { id: "diffdeck", name: "DiffDeck", description: "", repository: "https://github.com/sab1tm/rex-diffdeck", platforms: ["macos", "linux"] },
  { id: "linear", name: "Linear", description: "", repository: "https://github.com/bedirhangull/rex-linear", platforms: ["macos"] },
  { id: "jira", name: "Jira", description: "", repository: "https://github.com/herenereh/rex-jira", platforms: ["macos"] },
  { id: "homemade", name: "Homemade", description: "", repository: "https://github.com/usehomemade/rex-homemade" },
  { id: "rex-claude-history", name: "Claude History", description: "", repository: "https://github.com/hermanschutte/rex-claude-history", platforms: ["macos", "linux"] },
  { id: "rex-worktree", name: "rex-worktree", description: "", repository: "https://github.com/wuyuxiangX/rex-worktree", platforms: ["macos", "linux"] },
  { id: "download", name: "rex-download", description: "", repository: "https://github.com/williamrowell/rex-download", platforms: ["macos"] },
  { id: "clickup", name: "ClickUp", description: "", repository: "https://github.com/ssk090/rex-clickup", platforms: ["macos"] },
  { id: "handoff", name: "Agent Handoff", description: "", repository: "https://github.com/clementrog/rex-handoff", platforms: ["macos"] },
  { id: "rex-tree", name: "Rex-tree", description: "", repository: "https://github.com/travelingflwr/rex-tree", platforms: ["macos", "linux"] },
  { id: "rex-routines", name: "rex-routines", description: "", repository: "https://github.com/hermanschutte/rex-routines", platforms: ["macos", "linux"] },
  { id: "filecmd", name: "rex-filecmd", description: "", repository: "https://github.com/williamrowell/rex-filecmd", platforms: ["macos"] },
  { id: "diffnote", name: "Diffnote", description: "", repository: "https://github.com/galihhhp/diffnote", platforms: ["macos", "linux"] },
  { id: "rex-ghq", name: "rex-ghq", description: "", repository: "https://github.com/p-chan/rex-ghq" },
  { id: "rex-open-in", name: "rex-open-in", description: "", repository: "https://github.com/alexeyco/rex-open-in" },
  { id: "panes-rex", name: "panes.rex", description: "", repository: "https://github.com/kevinswiber/panes.rex" },
  { id: "rex-obsidian", name: "rex-obsidian", description: "", repository: "https://github.com/sudovinh/rex-obsidian" },
  { id: "java-dev-rex-plugins", name: "java-dev-rex-plugins", description: "", repository: "https://github.com/dimasorik/java-dev-rex-plugins" },
];

/** `owner/repo` from a GitHub URL (or already one). */
export function githubRepository(url: string): string | null {
  const m = /^(?:https?:\/\/(?:www\.)?github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

function toCatalog(r: RegistryPlugin): CatalogPlugin | null {
  const o = SUPPORTED[r.id];
  // A supported plugin installs from the repository Nex checked, whatever
  // the registry says later.
  const pinned = o ? BUILT_IN.find((b) => b.id === r.id)?.repository : undefined;
  const repository = githubRepository(pinned ?? r.repository);
  if (!repository) return null;
  return {
    id: r.id,
    name: o?.name ?? r.name,
    description: o?.description ?? r.description,
    repository,
    url: `https://github.com/${repository}`,
    entry: o?.entry,
    platforms: o?.platforms ?? r.platforms ?? ["macos", "linux", "windows"],
    fields: o?.fields ?? [],
    supported: !!o,
    reason: o ? undefined : (REASONS[r.id] ?? "Not checked on OMG yet."),
  };
}

/** The registry's entries, as last read (or the built-in ones). */
const registry = signal<readonly RegistryPlugin[]>(BUILT_IN);
/** rexplugins.dev's entries the registry doesn't have, as last read. */
const directory = signal<readonly RegistryPlugin[]>([]);

const repoKey = (url: string) => githubRepository(url)?.toLowerCase();

/** The registry's entries, then rexplugins.dev's other repositories. */
function merged(): RegistryPlugin[] {
  // The built-in ones keep their ids for the repositories Nex checked,
  // whatever order rexplugins.dev lists forks in.
  const known = new Set([...registry(), ...BUILT_IN].map((r) => repoKey(r.repository)));
  const ids = new Set([...registry(), ...BUILT_IN].map((r) => r.id));
  const out = [...registry()];
  for (const d of directory()) {
    if (known.has(repoKey(d.repository))) continue;
    // Its id is the repository's name; owner-name when that id is taken
    // by another repository.
    let id = d.id;
    if (ids.has(id)) id = (repoKey(d.repository) ?? d.id).replace(/[^a-z0-9_-]/g, "-");
    if (ids.has(id)) continue;
    ids.add(id);
    out.push({ ...d, id });
  }
  return out;
}

const entries = computed(() => {
  const out = merged().map(toCatalog).filter((p): p is CatalogPlugin => !!p);
  // A supported plugin the registry dropped can still be installed.
  for (const b of BUILT_IN) if (!out.some((p) => p.id === b.id)) out.push(toCatalog(b)!);
  return out.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
});

/** The plugins for this system, by name. */
export const catalog = computed(() => entries().filter((p) => p.platforms.includes(platform.os)));

export const catalogPlugin = (id: string) => entries().find((p) => p.id === id);

// Reading the registry: from Storage at once, then from the network.

export const REGISTRY_URL = "https://bedirhangull.github.io/rex-plugin-registry/registry.json";
export const DIRECTORY_URL = "https://rexplugins.dev/index.json";
const CACHE_KEY = "nex.plugin-registry.v1";
const DIRECTORY_CACHE_KEY = "nex.plugin-directory.v1";

// Listed on rexplugins.dev, but not plugins.
const NOT_PLUGINS = new Set(["babarot/rexplugins.dev"]);

/** rexplugins.dev's well-formed entries, or null when it isn't its index. */
export function parseDirectory(data: unknown): RegistryPlugin[] | null {
  const list = (data as { plugins?: unknown })?.plugins;
  if (!Array.isArray(list)) return null;
  const out: RegistryPlugin[] = [];
  for (const p of list) {
    const repository = typeof p?.url === "string" ? githubRepository(p.url) : null;
    if (!repository || NOT_PLUGINS.has(repository.toLowerCase())) continue;
    const name = typeof p.name === "string" && p.name ? p.name : repository.split("/")[1];
    out.push({
      // Lua requires it as plugins.<id>, where a dot is a folder.
      id: repository.split("/")[1].toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
      name,
      description: typeof p.description === "string" ? p.description : "",
      repository: `https://github.com/${repository}`,
    });
  }
  return out;
}

/** Its well-formed entries, or null when it isn't a registry. */
function parseRegistry(data: unknown): RegistryPlugin[] | null {
  const list = (data as { plugins?: unknown })?.plugins;
  if (!Array.isArray(list)) return null;
  const str = (v: unknown) => typeof v === "string" && v.length > 0;
  return list
    .filter((p) => p && str(p.id) && str(p.name) && str(p.repository))
    .map((p) => ({
      id: p.id,
      name: p.name,
      description: typeof p.description === "string" ? p.description : "",
      repository: p.repository,
      platforms: Array.isArray(p.platforms) ? p.platforms.filter((x: unknown) => typeof x === "string") : undefined,
    }));
}

let cacheRead: Promise<void> | null = null;
let fetched = false;

async function cached(key: string, parse: (data: unknown) => RegistryPlugin[] | null) {
  try {
    const text = await Storage.getItem(key);
    return text ? parse(JSON.parse(text)) : null;
  } catch {
    // A broken cache is as good as none.
    return null;
  }
}

function readCache() {
  cacheRead ??= (async () => {
    const [plugins, listed] = await Promise.all([cached(CACHE_KEY, parseRegistry), cached(DIRECTORY_CACHE_KEY, parseDirectory)]);
    if (fetched) return;
    if (plugins?.length) registry.set(plugins);
    if (listed?.length) directory.set(listed);
  })();
  return cacheRead;
}

/** Reads one list and caches what it got; false when it couldn't. */
async function fetchList(url: string, key: string, parse: (data: unknown) => RegistryPlugin[] | null, set: (p: RegistryPlugin[]) => void, cache: (data: unknown) => unknown) {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const plugins = parse(data);
    if (!plugins?.length) throw new Error("not a plugin list");
    set(plugins);
    Storage.setItem(key, JSON.stringify(cache(data))).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/** Reads the registry and rexplugins.dev, once a run: the cached copies
 * first, then the published ones. Offline they stay as they were, quietly. */
export async function loadRegistry() {
  await readCache();
  if (fetched) return;
  fetched = true;
  const results = await Promise.all([
    fetchList(REGISTRY_URL, CACHE_KEY, parseRegistry, (p) => registry.set(p), (data) => ({ fetchedAt: Date.now(), plugins: parseRegistry(data) })),
    // Cached in rexplugins.dev's own shape, so it parses the same way.
    fetchList(DIRECTORY_URL, DIRECTORY_CACHE_KEY, parseDirectory, (p) => directory.set(p), (data) => ({
      fetchedAt: Date.now(),
      plugins: parseDirectory(data)?.map((p) => ({ url: p.repository, name: p.name, description: p.description })),
    })),
  ]);
  // Try again next time the page opens.
  if (results.includes(false)) fetched = false;
}
