// Rex plugins (rexpluginmarketplace.com): Lua code in ~/.config/omg-nex-dev that
// adds actions and keys, as in Rex. Settings ▸ Plugins installs them and
// sets their options. nex-native downloads and runs the Lua; this side
// answers what only the app can do: a picker or a text field in the
// Command Palette, a new window (a tab here) or split, the panes' list.
// Plugin actions show in the Command Palette and their keys are bound
// app-wide.

import { computed, effect, signal } from "nsh";
import { homedir } from "os";
import { Nex } from "nex-native";
import * as A from "../nex/actions";
import { currentSession, currentSessionId, currentTab, focusedPaneId, model, modelReceived, paneInfo, tabOfPane } from "../nex/client";
import { layoutPanes, localDirectory, type SplitDirection, type TabInfo } from "../nex/types";
import { catalogPlugin, type CatalogPlugin } from "./plugin-catalog";
import { closeOverlay, openPalette, overlay } from "./ui";
import { showToast } from "./toasts";


export interface PluginAction {
  name: string;
  title: string;
  description?: string;
  category?: string;
  keywords?: string;
  plugin: string;
  hidden: boolean;
}

/** A folder in plugins/. */
export interface InstalledPlugin {
  id: string;
  enabled: boolean;
  /** init.lua loads it, with options of its own. */
  byInit: boolean;
  options: Record<string, unknown>;
  /** `owner/repo` and the commit, for one Nex downloaded. */
  repository: string | null;
  commit: string | null;
  error: string | null;
}

export interface PluginState {
  configDir: string;
  init: boolean;
  plugins: InstalledPlugin[];
  actions: PluginAction[];
  binds: { key: string; action: string }[];
  errors: string[];
}

export const pluginState = signal<PluginState | null>(null);

/** The actions the palette lists. */
export const pluginActions = computed(() => (pluginState()?.actions ?? []).filter((a) => !a.hidden));

export interface PickItem {
  id: string;
  /** The plugin's own id, given back as it was (a number stays one). */
  value: unknown;
  title: string;
  subtitle?: string;
}

/** The host call the palette is answering, if any. */
export const pluginPrompt = signal<
  | { id: number; kind: "pick"; title: string; placeholder?: string; items: PickItem[]; multiple: boolean; value?: string; other: boolean }
  | { id: number; kind: "input"; title: string; placeholder?: string; value?: string }
  | null
>(null);

let started = false;

export async function startPlugins() {
  if (started) return;
  started = true;
  watchEvents();
  await Nex.startPlugins((e: any) => {
    switch (e?.type) {
      case "state":
        // A reload answered any open picker "cancelled": close it.
        if (pluginPrompt()) {
          pluginPrompt.set(null);
          const o = overlay();
          if (o?.kind === "palette" && o.page?.kind === "plugin") closeOverlay();
        }
        pluginState.set(e as PluginState);
        for (const err of (e as PluginState).errors) showToast({ kind: "error", title: "A plugin didn't load", body: err });
        for (const p of (e as PluginState).plugins) if (p.error) showToast({ kind: "error", title: `${pluginName(p.id)} didn't load`, body: p.error });
        break;
      case "host":
        void answer(e.id, e.kind, e.params ?? {});
        break;
      case "error":
        showToast({ kind: "error", title: `${titleOf(e.action)} failed`, body: String(e.message) });
        break;
      case "log":
        if (e.level === "error" || e.level === "warn") console.warn(`plugin: ${e.message}`);
        break;
    }
  });
}

/** Sends Rex's events for what changed in the panes and sessions to the
 * plugins' `rex.on` handlers. */
function watchEvents() {
  let panes = new Map<number, { title: string; cwd: string; program: string; pid: number | null }>();
  let sessions: Set<number> | null = null;
  let view = "";
  effect(() => {
    // Not the empty model before the server's first one: that would make
    // every session look new.
    if (!modelReceived()) return;
    const m = model();
    const next = new Map<number, { title: string; cwd: string; program: string; pid: number | null }>();
    for (const p of m.panes) {
      const now = { title: p.title, cwd: localDirectory(p) ?? "", program: p.program, pid: p.pid };
      next.set(p.id, now);
      const was = panes.get(p.id);
      if (!was) continue;
      if (was.title === now.title && was.cwd === now.cwd && was.program === now.program && was.pid === now.pid) continue;
      const where = tabOfPane(p.id);
      const ctx = { session_id: where?.session.id ?? null, window_id: where?.tab.id ?? null, block_id: p.id };
      if (was.program !== now.program || was.pid !== now.pid) Nex.pluginEvent("terminal.process_changed", ctx, { foreground: foreground(p.id) });
      if (was.title !== now.title) Nex.pluginEvent("terminal.title_changed", ctx, { title: now.title, owner: { pid: now.pid } });
      if (was.cwd !== now.cwd) Nex.pluginEvent("terminal.pwd_changed", ctx, { pwd: now.cwd, owner: { pid: now.pid } });
    }
    panes = next;
    const ids = new Set(m.sessions.map((s) => s.id));
    if (sessions) for (const s of ids) if (!sessions.has(s)) Nex.pluginEvent("session_created", { session_id: s }, { session_id: s });
    sessions = ids;
    const s = currentSession();
    const tab = currentTab();
    const v = `${s?.id}:${tab?.id}`;
    if (view && v !== view) Nex.pluginEvent("client_changed", { session_id: s?.id ?? null }, { client_id: "nex", session_id: s?.id ?? null, window_id: tab?.id ?? null });
    view = v;
  });
}

export function reloadPlugins() {
  Nex.reloadPlugins();
}

// Installing and setting up.

export const pluginName = (id: string) => catalogPlugin(id)?.name ?? id;

export const installedPlugin = (id: string) => pluginState()?.plugins.find((p) => p.id === id);

/** What is being done to a plugin, by id: its buttons wait. */
export const pluginBusy = signal<Record<string, "installing" | "updating" | "removing">>({});

/** Plugins whose repository has moved past the commit installed. */
export const pluginUpdates = signal<Record<string, boolean>>({});

/** Whether the Keychain has each service's key; absent until looked up. */
export const pluginSecrets = signal<Record<string, boolean>>({});

const reason = (e: unknown) => String((e as Error)?.message ?? e);

/** Runs `work` with the plugin marked busy; says whether it went well. */
async function change(id: string, doing: "installing" | "updating" | "removing", failed: string, work: () => Promise<unknown>) {
  if (pluginBusy()[id]) return false;
  pluginBusy.update((b) => ({ ...b, [id]: doing }));
  try {
    await work();
    return true;
  } catch (e) {
    showToast({ kind: "error", title: failed, body: reason(e) });
    return false;
  } finally {
    pluginBusy.update(({ [id]: _, ...rest }) => rest);
  }
}

export function installPlugin(p: CatalogPlugin) {
  return change(p.id, "installing", `Could not install ${p.name}`, () => Nex.installPlugin(p.id, p.repository, p.entry));
}

export async function updatePlugin(p: InstalledPlugin) {
  const done = await change(p.id, "updating", `Could not update ${pluginName(p.id)}`, () => Nex.installPlugin(p.id, p.repository!, catalogPlugin(p.id)?.entry));
  if (done) pluginUpdates.update((u) => ({ ...u, [p.id]: false }));
}

export function removePlugin(id: string) {
  return change(id, "removing", `Could not uninstall ${pluginName(id)}`, () => Nex.removePlugin(id));
}

export async function setPluginEnabled(id: string, enabled: boolean) {
  try {
    await Nex.setPluginEnabled(id, enabled);
  } catch (e) {
    showToast({ kind: "error", title: `Could not change ${pluginName(id)}`, body: reason(e) });
  }
}

/** Saves a plugin's options and the keys typed (by Keychain service). */
export async function savePluginSetup(id: string, options: Record<string, unknown>, secrets: Record<string, string>) {
  try {
    for (const [service, secret] of Object.entries(secrets)) {
      await Nex.setPluginSecret(service, secret);
      pluginSecrets.update((s) => ({ ...s, [service]: true }));
    }
    await Nex.setPluginOptions(id, options);
    return true;
  } catch (e) {
    showToast({ kind: "error", title: `Could not save ${pluginName(id)}'s settings`, body: reason(e) });
    return false;
  }
}

/** Whether a plugin still lacks something it can't work without. */
export function needsSetup(p: InstalledPlugin) {
  if (p.byInit) return false;
  return (catalogPlugin(p.id)?.fields ?? []).some((f) => (f.kind === "secret" ? pluginSecrets()[f.key] === false : f.required && !p.options[f.key]));
}

/** Looks up which keys are saved and which plugins have an update. Quiet
 * when offline: nothing the person asked for failed. */
export async function checkPlugins() {
  await Promise.all(
    (pluginState()?.plugins ?? []).flatMap((p) => [
      ...(catalogPlugin(p.id)?.fields ?? [])
        .filter((f) => f.kind === "secret")
        .map(async (f) => {
          const saved = await Nex.hasPluginSecret(f.key);
          pluginSecrets.update((s) => ({ ...s, [f.key]: saved }));
        }),
      (async () => {
        if (!p.repository || !p.commit) return;
        const latest = await Nex.latestPluginCommit(p.repository).catch(() => null);
        if (latest) pluginUpdates.update((u) => ({ ...u, [p.id]: latest !== p.commit }));
      })(),
    ]),
  );
}

function titleOf(name: string) {
  return pluginState()?.actions.find((a) => a.name === name)?.title ?? name;
}

/** The context a Rex action runs with: the focused pane. */
function context() {
  const pane = focusedPaneId();
  return {
    session_id: currentSession()?.id ?? null,
    window_id: currentTab()?.id ?? null,
    block_id: pane,
    // The app is the session's one client.
    client_id: 1,
    // Rex's ctx.origin: run by a person (a key or the palette), not a script.
    origin: "palette",
    // Existing Lua plugins run their commands locally.
    cwd: localDirectory(paneInfo(pane)),
    pane_context: paneInfo(pane)?.context ?? null,
  };
}

export function runPluginAction(name: string) {
  Nex.runPluginAction(name, context());
}

// Answers from the palette.

export function answerPrompt(value: unknown) {
  const p = pluginPrompt();
  if (!p) return;
  pluginPrompt.set(null);
  Nex.pluginReply(p.id, value == null ? { error: "cancelled" } : { value });
  closeOverlay();
}

/** The palette closed or moved on without an answer: the plugin hears
 * "cancelled". */
export function cancelPromptIfLeft() {
  const p = pluginPrompt();
  if (!p) return;
  const o = overlay();
  const page = o?.kind === "palette" ? o.page : undefined;
  if (page?.kind === "plugin" && page.id === p.id) return;
  pluginPrompt.set(null);
  Nex.pluginReply(p.id, { error: "cancelled" });
}

// What Rex's calls become in Nex: a Rex window is a tab, a block a pane.

const reply = (id: number, value: unknown) => Nex.pluginReply(id, { value });
const fail = (id: number, error: string) => Nex.pluginReply(id, { error });

function quote(arg: string) {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** A layout's program, typed into the new pane's shell (so it runs with
 * the person's PATH, and the shell remains when it ends, unless the layout
 * asks the pane to close then). */
function typedInput(layout: any): string | null {
  const o = block(layout).options ?? {};
  // Rex's `exit = { on_completion = true }`: the pane closes when the
  // command ends. Nex types the command into the pane's shell, so the shell
  // leaves after it.
  const end = o.exit?.on_completion ? "; exit\n" : "\n";
  if (Array.isArray(o.command) && o.command.length) return `${o.command.map((a: unknown) => quote(String(a))).join(" ")}${end}`;
  if (typeof o.command === "string" && o.command) return `${o.command}${end}`;
  if (typeof o.initial_input === "string" && o.initial_input) return o.initial_input;
  return null;
}

/** A layout's one block: Rex takes `{ block = { … } }` and
 * `rex.layout.block{ … }` alike. Nex's floats and splits hold one pane. */
function block(layout: any): any {
  return layout?.block ?? layout ?? {};
}

// A Rex window's layers: its split (`tiled-<tab>`), then one floating
// layer per floating pane, whose layer ID is the pane's.
const tiledLayer = (tab: number) => `tiled-${tab}`;

/** A block's entry; a pane hidden from its session's tabs (`t` null) is
 * Rex's detached block: in no window, still running. */
function blockEntry(sessionId: number, t: TabInfo | null, p: number, layer: string | number | null) {
  const info = paneInfo(p);
  return {
    block_id: p,
    window_id: t?.id ?? null,
    layer_id: layer,
    session_id: sessionId,
    label: info?.name ?? null,
    title: info?.title ?? "",
    focused: t?.focused === p,
    placed: t != null,
    // Rex's terminal; every Nex pane is one.
    creator_name: "com.superlogical.terminal",
    placement: t ? "placed" : "detached",
    owner: null,
  };
}

/** The session a pane is in: by its tab, or hidden in it. */
function sessionOfPane(pane: number) {
  return tabOfPane(pane)?.session ?? model().sessions.find((s) => (s.hidden ?? []).includes(pane));
}

/** A path a plugin gave for a pane: `~` is the home folder, a relative
 * one is in the pane's folder, none is the pane's folder (null). */
function inPane(cwd: string | null | undefined, path: string): string | null {
  if (!path) return null;
  if (path === "~" || path.startsWith("~/")) return homedir().replace(/\\/g, "/") + path.slice(1);
  if (path.startsWith("/") || !cwd) return path;
  return `${cwd.replace(/\/+$/, "")}/${path}`;
}


/** An id from a plugin: a number, or a Rex program's text ("7"). */
function num(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;

function blocks(sessionId: number | null) {
  const out: Record<string, unknown>[] = [];
  for (const s of model().sessions) {
    if (sessionId != null && s.id !== sessionId) continue;
    for (const t of s.tabs) {
      for (const p of layoutPanes(t.layout)) out.push(blockEntry(s.id, t, p, tiledLayer(t.id)));
      for (const f of t.floats ?? []) out.push(blockEntry(s.id, t, f.pane, f.pane));
    }
    for (const p of s.hidden ?? []) out.push(blockEntry(s.id, null, p, null));
  }
  return out;
}

/** Rex's program status records for a pane, from its OSC 7501 activity. */
function programStatus(id: number) {
  const info = paneInfo(id);
  if (!info) return { records: [] };
  const name = baseName(info.program ?? "");
  const app = /claude/i.test(name) ? "claude-code" : /codex/i.test(name) ? "codex" : null;
  if (!app && info.activity === "Idle") return { records: [] };
  return { records: [{ app, effective_app: app, state: info.activity.toLowerCase(), msg: info.activity_message }] };
}

function foreground(id: number) {
  const info = paneInfo(id);
  return info && { cwd: localDirectory(info), context: info.context, command: info.program, name: baseName(info.program ?? ""), pid: info.pid };
}

/** `session.view`: the session's windows and their layers. */
function view(sessionId: number | null) {
  const s = model().sessions.find((x) => x.id === (sessionId ?? currentSession()?.id));
  if (!s) return null;
  return {
    session_id: s.id,
    label: s.name,
    active_window_id: s.active_tab || null, // none in a session without tabs
    windows: s.tabs.map((t) => ({
      window_id: t.id,
      label: t.name,
      focused_block_id: t.focused,
      layers: [
        { layer_id: tiledLayer(t.id), kind: "tiled", blocks: layoutPanes(t.layout).map((p) => blockEntry(s.id, t, p, tiledLayer(t.id))) },
        ...(t.floats ?? []).map((f) => ({
          layer_id: f.pane,
          kind: "floating",
          state: f.minimized ? "minimized" : "normal",
          bounds: f.bounds,
          blocks: [blockEntry(s.id, t, f.pane, f.pane)],
        })),
      ],
    })),
  };
}

/** The floating pane a Rex layer ID names (Nex's layer ID is the pane's). */
function floatOf(layer: unknown) {
  const pane = Number(layer);
  const where = Number.isFinite(pane) ? tabOfPane(pane) : null;
  return where?.tab.floats?.some((f) => f.pane === pane) ? pane : null;
}

function bounds(b: unknown): [number, number, number, number] | null {
  if (Array.isArray(b) && b.length === 4 && b.every((v) => typeof v === "number")) return b as [number, number, number, number];
  if (b && typeof b === "object") {
    const o = b as any;
    if ([o.x, o.y, o.width, o.height].every((v) => typeof v === "number")) return [o.x, o.y, o.width, o.height];
  }
  return null;
}

async function answer(id: number, kind: string, params: any) {
  try {
    switch (kind) {
      case "pick": {
        const items: PickItem[] = (params.items ?? []).map((it: any) =>
          typeof it === "string" ? { id: it, value: it, title: it } : { id: String(it.id ?? it.title), value: it.id ?? it.title, title: String(it.title ?? it.id), subtitle: it.subtitle ?? it.description },
        );
        pluginPrompt.set({ id, kind: "pick", title: params.title ?? "Choose", placeholder: params.placeholder, items, multiple: !!params.multiple, value: params.value ?? undefined, other: !!params.allow_other });
        openPalette({ kind: "plugin", id });
        return;
      }
      case "input":
        pluginPrompt.set({ id, kind: "input", title: params.title ?? params.prompt ?? "Enter a value", placeholder: params.placeholder, value: params.default ?? params.value });
        openPalette({ kind: "plugin", id });
        return;
      case "new_window": {
        const session = num(params.session_id) ?? currentSession()?.id;
        if (session == null) return fail(id, "there is no session");
        const layout = block(params.layout);
        const reply_ = (await Nex.request({ NewTab: { session, cwd: layout.options?.cwd ?? null, after: null, command: null } })) as { Tab?: [number, number] };
        if (!reply_?.Tab) return fail(id, "could not open a tab");
        const [tab, pane] = reply_.Tab;
        const label = params.window_label ?? layout.label;
        if (label) await A.renameTab(tab, String(label));
        if (layout.label) await A.renamePane(pane, String(layout.label));
        const input = typedInput(layout);
        if (input) Nex.sendText(pane, input);
        return reply(id, { window_id: tab, block_ids: [pane] });
      }
      case "new_split": {
        const anchor = num(params.anchor_id) ?? focusedPaneId();
        if (anchor == null || !tabOfPane(anchor)) return fail(id, "there is no pane to split");
        const vertical = params.direction === "vertical";
        const before = params.side === "before";
        const direction: SplitDirection = vertical ? (before ? "Up" : "Down") : before ? "Left" : "Right";
        // Rex's ratio is what the anchor keeps; Nex's share is the new pane's.
        const share = typeof params.ratio === "number" ? Math.min(0.9, Math.max(0.1, 1 - params.ratio)) : null;
        const layout = block(params.layout);
        if (paneInfo(anchor)?.context.location !== "Local" && typedInput(layout)) {
          return fail(id, "Cannot inject a startup command into an SSH split");
        }
        const r = (await Nex.request({ Split: { pane: anchor, direction, share, cwd: layout.options?.cwd ?? null } })) as { Pane?: number };
        if (r?.Pane == null) return fail(id, "could not split the pane");
        if (layout.label) await A.renamePane(r.Pane, String(layout.label));
        const input = typedInput(layout);
        if (input) Nex.sendText(r.Pane, input);
        if (params.focus === false) await Nex.request({ FocusPane: { pane: anchor } });
        return reply(id, { block_ids: [r.Pane] });
      }
      case "view": {
        // The session of the block named (`rex api call -s B`), else this one.
        const block = num(params.block_id ?? params.scope);
        const where = block != null ? tabOfPane(block) : undefined;
        const session = block != null ? sessionOfPane(block) : undefined;
        const v = view(num(params.session_id) ?? session?.id ?? null);
        return v ? reply(id, { ...v, window_id: where?.tab.id ?? v.active_window_id }) : fail(id, "there is no such session");
      }
      case "new_layer": {
        const anchor = num(params.anchor_id);
        const tab = num(params.window_id) ?? (anchor != null ? tabOfPane(anchor)?.tab.id : null) ?? currentTab()?.id;
        if (tab == null) return fail(id, "there is no window for the layer");
        const layout = block(params.layout);
        const at = (params.focus === false ? focusedPaneId() : null) ?? null;
        const r = (await Nex.request({ NewFloat: { tab, bounds: bounds(params.bounds) ?? [0.1, 0.1, 0.8, 0.8], cwd: layout.options?.cwd ?? null, command: null } })) as { Pane?: number };
        if (r?.Pane == null) return fail(id, "could not open a floating pane");
        if (layout.label) await A.renamePane(r.Pane, String(layout.label));
        const input = typedInput(layout);
        if (input) Nex.sendText(r.Pane, input);
        if (at != null) await Nex.request({ FocusPane: { pane: at } });
        return reply(id, { layer_id: r.Pane, block_ids: [r.Pane] });
      }
      case "float_block": {
        const r = (await Nex.request({ FloatPane: { pane: num(params.block_id), bounds: bounds(params.bounds) } })) as any;
        if (r?.Error) return fail(id, r.Error);
        return reply(id, { layer_id: params.block_id, block_ids: [params.block_id] });
      }
      case "set_layer_state": {
        const pane = floatOf(params.layer_id);
        if (pane == null) return fail(id, "there is no such floating layer");
        await Nex.request({ MinimizeFloat: { pane, minimized: params.state === "minimized" } });
        return reply(id, {});
      }
      case "close_layer": {
        const pane = floatOf(params.layer_id);
        if (pane == null) return fail(id, "there is no such floating layer");
        await Nex.request({ ClosePane: { pane } });
        return reply(id, {});
      }
      case "move_block": {
        const vertical = params.direction === "vertical";
        const before = params.side === "before";
        const direction: SplitDirection = vertical ? (before ? "Up" : "Down") : before ? "Left" : "Right";
        const r = (await Nex.request({ DockPane: { pane: num(params.block_id), target: num(params.anchor_block_id ?? params.anchor_id), direction } })) as any;
        if (r?.Error) return fail(id, r.Error);
        return reply(id, {});
      }
      case "new_block": {
        // A pane in no window yet (Rex's new block), placed by move_block.
        const scope = num(params.scope);
        const session = num(params.session_id) ?? (scope != null ? sessionOfPane(scope)?.id : null) ?? currentSession()?.id;
        if (session == null) return fail(id, "there is no session");
        const layout = block(params);
        const r = (await Nex.request({ NewHiddenPane: { session, cwd: layout.options?.cwd ?? null, command: null } })) as { Pane?: number };
        if (r?.Pane == null) return fail(id, "could not start the block");
        if (layout.label) await A.renamePane(r.Pane, String(layout.label));
        // As in Rex, a block given a program ends with it: the shell exits
        // after the typed command.
        const input = typedInput(params);
        const program = Array.isArray(layout.options?.command) && layout.options.command.length > 0;
        if (input) Nex.sendText(r.Pane, program ? `${input.trimEnd()}; exit\n` : input);
        return reply(id, { block_id: r.Pane });
      }
      case "detach_block": {
        await Nex.request({ HidePane: { pane: num(params.block_id) } });
        return reply(id, {});
      }
      case "list_blocks":
        return reply(id, { blocks: blocks(num(params.session_id)) });
      case "describe_block": {
        const block = num(params.block_id ?? params.scope);
        const b = blocks(null).find((x) => x.block_id === block);
        return b ? reply(id, { block: b }) : fail(id, `there is no block ${params.block_id ?? params.scope}`);
      }
      case "client_list":
        return reply(id, { clients: [{ client_id: "nex", info: { kind: "app", name: "OMG" } }] });
      case "select":
      case "client_perform": {
        // `session.select`, directly or as a client's action: shows a tab.
        const p = kind === "select" ? params : params.args ?? {};
        if (kind === "client_perform" && params.action !== "session.select") return fail(id, `OMG does not support ${params.action} yet`);
        const session = model().sessions.find((s) => s.id === num(p.session_id));
        const tab = num(p.window_id) ?? session?.active_tab;
        if (session && tab === 0) {
          // Without tabs, the session itself is what there is to show.
          currentSessionId.set(session.id);
          return reply(id, {});
        }
        if (tab == null) return fail(id, "which window?");
        const owner = model().sessions.find((s) => s.tabs.some((t) => t.id === tab));
        if (owner) currentSessionId.set(owner.id);
        await A.selectTab(tab);
        return reply(id, {});
      }
      case "block_close":
        await Nex.request({ ClosePane: { pane: num(params.block_id) } });
        return reply(id, {});
      case "focus_block": {
        const pane = num(params.block_id);
        const where = pane != null ? tabOfPane(pane) : undefined;
        if (!where) return fail(id, `there is no block ${params.block_id}`);
        await A.selectTab(where.tab.id);
        await Nex.request({ FocusPane: { pane } });
        return reply(id, {});
      }
      case "send_text": {
        const pane = num(params.block_id);
        if (pane == null || !paneInfo(pane)) return fail(id, `there is no block ${params.block_id}`);
        Nex.sendText(pane, String(params.text ?? ""));
        return reply(id, {});
      }
      case "block_text": {
        const pane = num(params.block_id);
        if (pane == null || !paneInfo(pane)) return fail(id, `there is no block ${params.block_id}`);
        let text: string = Nex.paneText(pane) ?? "";
        if (params.trim) text = text.replace(/\s+$/, "") + "\n";
        return reply(id, text);
      }
      case "block_method": {
        const pane = num(params.block_id);
        const info = paneInfo(pane);
        if (!info || pane == null) return fail(id, "there is no such pane");
        if (params.method === "process") return reply(id, { foreground: foreground(pane) });
        if (params.method === "pwd") {
          const cwd = localDirectory(info);
          return cwd ? reply(id, { path: cwd, pwd: cwd }) : fail(id, "No local working directory");
        }
        if (params.method === "title") return reply(id, { title: info.title ?? "" });
        if (params.method === "program_status") return reply(id, programStatus(pane));
        if (params.method === "list_dir") {
          // Relative to the pane's folder, listed where the pane runs.
          const l = await A.listDir(pane, inPane(info.cwd, String(params.path ?? "")));
          if (!l) return reply(id, { status: "not_found", path: String(params.path ?? "") });
          const limit = typeof params.limit === "number" ? params.limit : Infinity;
          const entries = l.entries.filter((e) => params.files || e.is_dir).map((e) => ({ name: e.name, file: !e.is_dir, size: e.size }));
          return reply(id, { status: "ok", path: l.path, entries: entries.slice(0, limit), truncated: entries.length > limit });
        }
        if (params.method === "download_begin") {
          // Only what a download needs to start: the file's full path and size.
          const path = inPane(info.cwd, String(params.path ?? "")) ?? "";
          const slash = path.lastIndexOf("/");
          const dir = slash < 0 ? null : path.slice(0, slash) || "/";
          const name = path.slice(slash + 1);
          const l = await A.listDir(pane, dir);
          const file = l?.entries.find((e) => e.name === name && !e.is_dir);
          if (!l || !file) return fail(id, `${path} is not a file`);
          return reply(id, { path: `${l.path.replace(/\/+$/, "")}/${name}`, name, size: file.size });
        }
        return fail(id, `OMG does not support block.${params.method} yet`);
      }
      case "session_list":
        return reply(id, {
          sessions: model().sessions.map((s) => ({ session_id: s.id, label: s.name, window_ids: s.tabs.map((t) => t.id), active_window_id: s.active_tab || null })),
        });
      case "session_create": {
        // A Rex session with its first window: a Nex session with its tab.
        const first = (params.initial_windows ?? [])[0] ?? {};
        const layout = first.layout ?? {};
        const r = (await Nex.request({ CreateSession: { name: params.label ?? null, cwd: layout.options?.cwd ?? null, command: null } })) as { Session?: [number, number, number] };
        if (!r?.Session) return fail(id, "could not make a session");
        const [session, tab, pane] = r.Session;
        if (first.window_label) await A.renameTab(tab, String(first.window_label));
        const input = typedInput(layout);
        if (input) Nex.sendText(pane, input);
        return reply(id, { session_id: session, window_id: tab, window_ids: [tab], block_ids: [pane] });
      }
      case "close_window":
        await Nex.request({ CloseTab: { tab: num(params.window_id) } });
        return reply(id, {});
      case "client_queue": {
        // What an action asked the app to do once it returned.
        const a = params.args ?? {};
        if (params.name === "session.select") {
          if (num(a.session_id) != null) currentSessionId.set(num(a.session_id)!);
          if (num(a.window_id) != null) await A.selectTab(num(a.window_id)!);
          return reply(id, {});
        }
        return fail(id, `OMG does not support ${params.name} yet`);
      }
      default:
        return fail(id, `OMG does not support ${kind} yet`);
    }
  } catch (e) {
    fail(id, String((e as Error)?.message ?? e));
  }
}
