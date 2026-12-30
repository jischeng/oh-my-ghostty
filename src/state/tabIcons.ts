// Reactive plugin extension hooks for tab icons:
// 1. `registerProgramMarkProvider`: override/supply SVG/icon marks per program
//    or agent kind (unifying cleanly with `agentIcons` / `classic-agent-icons`).
// 2. `registerTabIconRenderer`: register custom tab-icon layout/stacking
//    renderers while keeping core OMG on pure Rex stacked ceramic cards.

import { computed, signal, untracked, type JSX } from "nsh";
import type { Layout, TabInfo } from "../nex/types";
import type { ProgramKind, ProgramPane } from "../ui/program";
import { agentIconThemes, agentNames, currentAgentIcons, registerAgentIcons, type AgentIconTheme, type AgentKind } from "./agentIcons";
import { settings } from "./settings";

export { agentIconThemes, agentNames, currentAgentIcons, registerAgentIcons, type AgentIconTheme, type AgentKind };

/** Custom mark returned by a `ProgramMarkProvider`. */
export interface ProgramMark {
  /** Monochrome SVG data URI or asset URL drawn in the tile's foreground tint. */
  readonly url: string;
  /** Optional full-color asset URL used when the tile is rendered in color. */
  readonly colorUrl?: string;
  /** Optional custom tile background (CSS color or linear-gradient) when colored. */
  readonly bg?: string;
  /** Optional foreground color when colored. */
  readonly fg?: string;
  /** Whether `bg` is a light surface (adds subtle inner hairline in light mode). */
  readonly lightTile?: boolean;
}

/** Plugin hook for replacing or supplying marks per program / agent kind. */
export interface ProgramMarkProvider {
  readonly id: string;
  readonly label?: string;
  /** Higher priority wins when multiple providers resolve the same kind (default 0). */
  readonly priority?: number;
  /** Return a mark (or SVG/asset URL string) for `kind`, or `undefined` to fall through. */
  resolve(kind: ProgramKind, pane?: ProgramPane): ProgramMark | string | undefined;
}

interface MarkProviderEntry {
  readonly provider: ProgramMarkProvider;
  readonly enabled: () => boolean;
  readonly order: number;
}

const markProviders = signal<readonly MarkProviderEntry[]>([]);
let markProviderSeq = 0;

/** Active program mark providers ordered by descending priority (newest first on ties). */
export const activeProgramMarkProviders = computed<readonly ProgramMarkProvider[]>(() =>
  markProviders()
    .filter((entry) => entry.enabled())
    .sort((a, b) => (b.provider.priority ?? 0) - (a.provider.priority ?? 0) || b.order - a.order)
    .map((entry) => entry.provider),
);

/** Register a reactive program/agent mark provider. Returns an idempotent disposer. */
export function registerProgramMarkProvider(
  provider: ProgramMarkProvider,
  enabled: () => boolean = () => true,
): () => void {
  if (!provider.id || untracked(markProviders).some((entry) => entry.provider.id === provider.id)) {
    throw new Error("Missing or duplicate program mark provider: " + provider.id);
  }
  const entry: MarkProviderEntry = { provider, enabled, order: ++markProviderSeq };
  markProviders.update((items) => [...items, entry]);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    markProviders.update((items) => items.filter((item) => item !== entry));
  };
}

/** Resolves a custom mark for `kind` from active `ProgramMarkProvider`s first,
 * then falls back to the currently selected `AgentIconTheme` (e.g. OMG Classic). */
export function resolveProgramMark(kind: ProgramKind, pane?: ProgramPane): ProgramMark | undefined {
  for (const provider of activeProgramMarkProviders()) {
    const resolved = provider.resolve(kind, pane);
    if (!resolved) continue;
    return typeof resolved === "string" ? { url: resolved } : resolved;
  }
  if (kind in agentNames) {
    const url = currentAgentIcons().marks[kind as AgentKind]?.url;
    if (url) return { url };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Custom Tab Icon Layout / Stack Renderers
// ---------------------------------------------------------------------------

export const DEFAULT_TAB_ICON_RENDERER_ID = "stacked";

export interface TabIconPreview {
  readonly layout: Layout;
  readonly panes: readonly ProgramPane[];
}

export interface ProgramTileRenderOptions {
  readonly pane?: ProgramPane;
  readonly kind?: ProgramKind;
  readonly size?: number;
  readonly width?: number;
  readonly height?: number;
  readonly radius?: number;
  readonly depth?: number;
  readonly colored?: boolean;
}

export interface TabIconRenderContext {
  readonly tab?: TabInfo;
  readonly preview?: TabIconPreview;
  /** All panes in focus-first order (focused pane first, then layout + float panes). */
  readonly panes: readonly (ProgramPane | undefined)[];
  /** Focused pane id (or `0` in Settings previews). */
  readonly focused: number;
  /** Whether the tab is currently active/selected. */
  readonly active: boolean;
  /** Standard icon column footprint in points (22). */
  readonly footprint: number;
  /** Available tab width in points (horizontal Toolbar pills only). */
  readonly tabWidth?: number;
  /** Renders the built-in pure Rex stacked ceramic card icon. */
  readonly renderDefaultStack: (options?: {
    panes?: readonly (ProgramPane | undefined)[];
    size?: number;
    active?: boolean;
  }) => JSX.Element;
  /** Renders a single framed Rex program tile. */
  readonly renderProgramTile: (options: ProgramTileRenderOptions) => JSX.Element;
}

export interface TabIconRenderer {
  readonly id: string;
  readonly label: string;
  /** Whether Settings should keep showing "Stacked icons per tab" for this renderer (default false). */
  readonly supportsStackCount?: boolean;
  render(ctx: TabIconRenderContext): JSX.Element;
}

export interface TabIconRendererInfo {
  readonly id: string;
  readonly label: string;
  readonly supportsStackCount: boolean;
  readonly custom?: TabIconRenderer;
}

const DEFAULT_RENDERER_INFO: TabIconRendererInfo = {
  id: DEFAULT_TAB_ICON_RENDERER_ID,
  label: "Stacked",
  supportsStackCount: true,
};

interface RendererEntry {
  readonly renderer: TabIconRenderer;
  readonly enabled: () => boolean;
}

const customRenderers = signal<readonly RendererEntry[]>([]);

/** Register a custom tab-icon layout/stacking renderer. Returns an idempotent disposer. */
export function registerTabIconRenderer(
  renderer: TabIconRenderer,
  enabled: () => boolean = () => true,
): () => void {
  if (
    !renderer.id ||
    renderer.id === DEFAULT_TAB_ICON_RENDERER_ID ||
    untracked(customRenderers).some((entry) => entry.renderer.id === renderer.id)
  ) {
    throw new Error("Missing or duplicate tab icon renderer: " + renderer.id);
  }
  const entry: RendererEntry = { renderer, enabled };
  customRenderers.update((items) => [...items, entry]);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    customRenderers.update((items) => items.filter((item) => item !== entry));
  };
}

/** All currently available tab-icon renderers (core Rex `"stacked"` first, then enabled plugins). */
export const tabIconRenderers = computed<readonly TabIconRendererInfo[]>(() => [
  DEFAULT_RENDERER_INFO,
  ...customRenderers()
    .filter((entry) => entry.enabled())
    .map((entry) => ({
      id: entry.renderer.id,
      label: entry.renderer.label,
      supportsStackCount: entry.renderer.supportsStackCount ?? false,
      custom: entry.renderer,
    })),
]);

/** Options list for Settings ▸ Interface ▸ Tabs. */
export const tabIconRendererOptions = computed(() =>
  tabIconRenderers().map(({ id, label }) => ({ value: id, label })),
);

/** Active tab-icon renderer for `settings().tabIconLayout`. Unregistered IDs
 * (such as legacy `"panes"`) gracefully fall back to pure Rex `"stacked"`
 * without overwriting the saved preference. */
export const currentTabIconRenderer = computed<TabIconRendererInfo>(() => {
  const id = settings().tabIconLayout;
  return tabIconRenderers().find((renderer) => renderer.id === id) ?? DEFAULT_RENDERER_INFO;
});

/** The active custom plugin renderer, or `null` when core Rex `"stacked"` renders. */
export const activeCustomTabIconRenderer = computed<TabIconRenderer | null>(
  () => currentTabIconRenderer().custom ?? null,
);
