// Reactive extension registry supporting bundled built-in defaults and
// runtime overrides (Phase 0 groundwork for `.nshpkg` hot-updates).
//
// Bundled built-ins live in a base layer (`registerBuiltinExtension`).
// Runtime extensions live in an override layer (`registerRuntimeExtension`).
// When a runtime extension shares an `id` with a built-in, it cleanly
// supersedes the built-in in place; calling its disposer (uninstall,
// rollback, or failure) immediately reactivates the bundled built-in.

import { computed, signal, type JSX } from "nsh";
import { focusedWindow, type MenuItem } from "nsh/desktop";
import type { Command } from "../state/commands";
import { registerAgentIcons, type AgentIconTheme, type AgentKind } from "../state/agentIcons";
import {
  activeProgramMarkProviders,
  currentTabIconRenderer,
  DEFAULT_TAB_ICON_RENDERER_ID,
  registerProgramMarkProvider,
  registerTabIconRenderer,
  resolveProgramMark,
  tabIconRendererOptions,
  tabIconRenderers,
  type ProgramMark,
  type ProgramMarkProvider,
  type ProgramTileRenderOptions,
  type TabIconPreview,
  type TabIconRenderContext,
  type TabIconRenderer,
  type TabIconRendererInfo,
} from "../state/tabIcons";
import { setSetting, settings, type Settings } from "../state/settings";
import {
  registerQuotaProvider,
  registeredQuotaProviders,
  type ExternalQuotaProvider,
  type ExternalQuotaResult,
  type QuotaFetchContext,
  type RegisteredQuotaProvider,
} from "./agent-quota/registry";

export {
  activeProgramMarkProviders,
  currentTabIconRenderer,
  DEFAULT_TAB_ICON_RENDERER_ID,
  registerAgentIcons,
  registerProgramMarkProvider,
  registerQuotaProvider,
  registeredQuotaProviders,
  registerTabIconRenderer,
  resolveProgramMark,
  tabIconRendererOptions,
  tabIconRenderers,
  type AgentIconTheme,
  type AgentKind,
  type ExternalQuotaProvider,
  type ExternalQuotaResult,
  type ProgramMark,
  type ProgramMarkProvider,
  type ProgramTileRenderOptions,
  type QuotaFetchContext,
  type RegisteredQuotaProvider,
  type TabIconPreview,
  type TabIconRenderContext,
  type TabIconRenderer,
  type TabIconRendererInfo,
};
import { editorOpen, mainWindow } from "../state/ui";
import type { IconName } from "../ui";
import { inPaneView } from "./pane";

export type ExtensionSource = "builtin" | "runtime";

export type ExtensionSwitchKey = {
  [K in keyof Settings]: Settings[K] extends boolean ? K : never;
}[keyof Settings];

export interface ExtensionDescriptor {
  id: string;
  title: string;
  description: string;
  /** Static Settings boolean key for bundled built-ins (optional for runtime extensions). */
  setting?: ExtensionSwitchKey;
  /** Custom enabled predicate for runtime extensions that manage their own switch. */
  enabled?: () => boolean;
  /** Explicit icon for Settings navigation (falls back to inspector/pane/bottom icon or "plug"). */
  icon?: IconName;
  /** Extra search terms matched by Settings search. */
  keywords?: string;
  /** Optional version metadata for runtime `.nshpkg` extensions. */
  version?: string;
  build?: number;
  // Activation owns NSH effects and cleanup. Visible-only extensions can
  // simply use their component's mount/unmount lifetime.
  activate?: () => void;
  dispose?: () => void;
  inspector?: { label: string; icon: IconName; command: string; render: () => JSX.Element };
  pane?: { icon: IconName; command: string; visible: () => boolean; toggle: () => void };
  bottom?: {
    icon: IconName;
    command: string;
    visible: () => boolean;
    toggle: () => void;
    render: () => JSX.Element;
  };
  sidebarHeader?: (hint: (id: string) => string) => JSX.Element;
  sidebarFooter?: (hint: (id: string) => string) => JSX.Element;
  tabMenu?: (tab: number) => MenuItem;
  /** Additional tab types offered at the workspace's creation entry points. */
  newTabMenu?: (beforeOpen?: () => void) => MenuItem[];
  agentIcons?: readonly AgentIconTheme[];
  programMarkProviders?: readonly ProgramMarkProvider[];
  tabIconRenderers?: readonly TabIconRenderer[];
  quotaProviders?: readonly ExternalQuotaProvider[];
  preferences?: () => JSX.Element;
  commands: Command[];
}

export interface ExtensionPreferencePage {
  id: string;
  title: string;
  description: string;
  icon: IconName;
  keywords?: string;
  source: ExtensionSource;
  extension: ExtensionDescriptor;
  render: () => JSX.Element;
}

interface RegistryEntry {
  ext: ExtensionDescriptor;
  token: symbol;
  cleanup?: () => void;
}

const builtinEntries = signal<Map<string, RegistryEntry>>(new Map());
const runtimeEntries = signal<Map<string, RegistryEntry>>(new Map());
/** Enable state for runtime-only extensions without a static Settings boolean key. */
const runtimeEnabled = signal<Record<string, boolean>>({});

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function samePreferencePages(a: readonly ExtensionPreferencePage[], b: readonly ExtensionPreferencePage[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.title !== y.title ||
      x.description !== y.description ||
      x.icon !== y.icon ||
      x.keywords !== y.keywords ||
      x.source !== y.source ||
      x.extension !== y.extension ||
      x.render !== y.render
    ) {
      return false;
    }
  }
  return true;
}

function settingKeyFor(ext: ExtensionDescriptor): ExtensionSwitchKey | undefined {
  if (ext.setting) return ext.setting;
  return builtinEntries().get(ext.id)?.ext.setting;
}

export function isExtensionEnabled(ext: ExtensionDescriptor): boolean {
  if (ext.enabled) return ext.enabled();
  const key = settingKeyFor(ext);
  if (key) return settings()[key];
  return runtimeEnabled()[ext.id] ?? true;
}

export function setExtensionEnabled(ext: ExtensionDescriptor, on: boolean): void {
  const key = settingKeyFor(ext);
  if (key) {
    setSetting(key, on);
    return;
  }
  runtimeEnabled.update((state) => ({ ...state, [ext.id]: on }));
}

export function extensionIcon(ext: ExtensionDescriptor): IconName {
  return ext.icon ?? ext.inspector?.icon ?? ext.pane?.icon ?? ext.bottom?.icon ?? "plug";
}

/** Register a bundled default extension. Returns an idempotent disposer. */
export function registerBuiltinExtension(ext: ExtensionDescriptor): () => void {
  const token = Symbol(`builtin:${ext.id}`);
  builtinEntries.update((map) => {
    const next = new Map(map);
    next.set(ext.id, { ext, token });
    return next;
  });
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    builtinEntries.update((map) => {
      if (map.get(ext.id)?.token !== token) return map;
      const next = new Map(map);
      next.delete(ext.id);
      return next;
    });
  };
}

/** Register a runtime extension (or override a built-in with the same `id`).
 * Calling the returned disposer cleanly unregisters the runtime layer and
 * automatically restores any underlying bundled built-in. */
export function registerRuntimeExtension(ext: ExtensionDescriptor): () => void {
  const token = Symbol(`runtime:${ext.id}`);
  const disposers: (() => void)[] = [];
  if (
    ext.agentIcons?.length ||
    ext.programMarkProviders?.length ||
    ext.tabIconRenderers?.length ||
    ext.quotaProviders?.length
  ) {
    const active = computed(() => extensionById(ext.id) === ext && isExtensionEnabled(ext));
    for (const theme of ext.agentIcons ?? []) disposers.push(registerAgentIcons(theme, active));
    for (const provider of ext.programMarkProviders ?? []) disposers.push(registerProgramMarkProvider(provider, active));
    for (const renderer of ext.tabIconRenderers ?? []) disposers.push(registerTabIconRenderer(renderer, active));
    for (const quotaProvider of ext.quotaProviders ?? []) disposers.push(registerQuotaProvider(quotaProvider, active));
  }
  const teardown = () => {
    for (const stop of disposers.splice(0)) stop();
  };

  let superseded: RegistryEntry | undefined;
  runtimeEntries.update((map) => {
    superseded = map.get(ext.id);
    const next = new Map(map);
    next.set(ext.id, { ext, token, cleanup: teardown });
    return next;
  });
  superseded?.cleanup?.();

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    teardown();
    let removed = false;
    runtimeEntries.update((map) => {
      if (map.get(ext.id)?.token !== token) return map;
      removed = true;
      const next = new Map(map);
      next.delete(ext.id);
      return next;
    });
    if (removed && !builtinEntries().has(ext.id)) {
      runtimeEnabled.update((state) => {
        if (!(ext.id in state)) return state;
        const next = { ...state };
        delete next[ext.id];
        return next;
      });
    }
  };
}

/** Active extensions in deterministic order: bundled built-ins (with runtime
 * overrides substituted in place) followed by runtime-only extensions. */
export const activeExtensions = computed<ExtensionDescriptor[]>(() => {
  const builtins = builtinEntries();
  const runtimes = runtimeEntries();
  const result: ExtensionDescriptor[] = [];
  for (const [id, entry] of builtins) {
    result.push(runtimes.get(id)?.ext ?? entry.ext);
  }
  for (const [id, entry] of runtimes) {
    if (!builtins.has(id)) result.push(entry.ext);
  }
  return result;
}, { equals: sameItems });

const activeExtensionsById = computed<Map<string, ExtensionDescriptor>>(
  () => new Map(activeExtensions().map((ext) => [ext.id, ext])),
);

/** Active extensions that are currently enabled. */
export const enabledExtensions = computed<ExtensionDescriptor[]>(
  () => activeExtensions().filter(isExtensionEnabled),
  { equals: sameItems },
);

/** Reactive lookup of the currently active extension by `id`. */
export function extensionById(id: string): ExtensionDescriptor | undefined {
  return activeExtensionsById().get(id);
}

/** Reactive source layer of an extension (`"runtime"` overrides `"builtin"`). */
export function extensionSource(id: string): ExtensionSource | undefined {
  if (runtimeEntries().has(id)) return "runtime";
  if (builtinEntries().has(id)) return "builtin";
  return undefined;
}

function mainWindowActive(): boolean {
  const front = focusedWindow();
  return !front || !mainWindow() || front.id === mainWindow()?.id;
}

/** Reactive command list across all currently active extensions. */
export const extensionCommands = computed<Command[]>(() =>
  activeExtensions().flatMap((ext) =>
    ext.commands.map((c) => {
      const available = () => isExtensionEnabled(ext) && (!c.available || c.available());
      return {
        ...c,
        inspectorPanel: ext.inspector?.command === c.id,
        available,
        enabled: () =>
          available() &&
          !(ext.bottom && inPaneView()) &&
          !((ext.bottom || ext.pane) && editorOpen()) &&
          mainWindowActive() &&
          (!c.enabled || c.enabled()),
      };
    }),
  ),
);

/** Reactive preference pages contributed by currently enabled extensions. */
export const extensionPreferencePages = computed<ExtensionPreferencePage[]>(
  () =>
    enabledExtensions()
      .filter((ext): ext is ExtensionDescriptor & { preferences: () => JSX.Element } => typeof ext.preferences === "function")
      .map((ext) => ({
        id: ext.id,
        title: ext.title,
        description: ext.description,
        icon: extensionIcon(ext),
        keywords: ext.keywords,
        source: extensionSource(ext.id) ?? "builtin",
        extension: ext,
        render: ext.preferences,
      })),
  { equals: samePreferencePages },
);

/** Read-only reactive array view backed by a signal/computed accessor.
 * Preserves backwards compatibility for callers reading array properties or
 * methods while keeping signal tracking live. */
export function reactiveArray<T>(source: () => readonly T[]): T[] {
  return new Proxy([] as T[], {
    get(_target, prop) {
      const list = source();
      const value = Reflect.get(list, prop, list);
      return typeof value === "function" ? value.bind(list) : value;
    },
    has(_target, prop) {
      return prop in source();
    },
    ownKeys() {
      return Reflect.ownKeys(source());
    },
    getOwnPropertyDescriptor(_target, prop) {
      const list = source();
      if (prop === "length") {
        return { value: list.length, writable: true, enumerable: false, configurable: false };
      }
      const desc = Reflect.getOwnPropertyDescriptor(list, prop);
      return desc ? { ...desc, configurable: true } : undefined;
    },
  });
}

/** Read-only reactive Map view backed by a signal/computed accessor. */
export function reactiveMap<K, V>(source: () => ReadonlyMap<K, V>): Map<K, V> {
  return new Proxy(new Map<K, V>(), {
    get(_target, prop) {
      const map = source();
      const value = Reflect.get(map, prop, map);
      return typeof value === "function" ? value.bind(map) : value;
    },
  });
}
