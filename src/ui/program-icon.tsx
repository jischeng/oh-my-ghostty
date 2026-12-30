// Program/agent icons and stacked tab icons (Rex's icon stack):
// - `identifyProgram` classifies a pane from its name, OSC title and live
//   foreground executable (`PaneInfo.program`).
// - `ProgramTile` draws one framed rectangular/squircle tile (colourful or
//   monochrome, respecting `tabIconColor` and `shellIconTheme`).
// - `ProgramGlyph` draws the matching monochrome glyph for pane headers.
// - `TabIconStack` fits 1–3 pane tiles inside a balanced square bounding
//   box (e.g. 22 × 22 pt): the front tile is always a landscape card
//   (20 × 16 pt alone, ~22 × 16 pt on a stack) and background tiles step progressively
//   upward and narrower with beveled rims and depth sheen.

import { Image, View } from "nsh";
import { Icon as NshIcon } from "nsh-icon";
import { paneTabActivity, visibleView } from "../extensions/pane";
import { paneInfo } from "../nex/client";
import { layoutPanes, type Activity, type PaneInfo, type TabInfo } from "../nex/types";
import { agentNames, currentAgentIcons, type AgentIconTheme, type AgentKind } from "../state/agentIcons";
import { activeTheme, appearance } from "../state/appearance";
import { settings } from "../state/settings";
import { Icon, type IconTone } from "./icon";
import type { IconName } from "./icons";
import { color, duration, motion } from "./tokens";
import { identifyProgram, type ProgramKind, type ProgramPane } from "./program";
export { identifyProgram, type ProgramKind } from "./program";

function svgUri(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** Original vector marks (drawn cleanly in 24×24 viewBox). */
const SVG_ANTIGRAVITY_COLOR = svgUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` +
    `<defs><linearGradient id="ag" x1="12" y1="3" x2="12" y2="21" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="#ea4335"/><stop offset="32%" stop-color="#fbbc04"/>` +
    `<stop offset="65%" stop-color="#34a853"/><stop offset="100%" stop-color="#1a73e8"/>` +
    `</linearGradient></defs>` +
    `<path fill="url(#ag)" d="M12 3.2c1.15 0 2.05.95 3.1 3.4l3.55 8.55c.72 1.72.42 3.05-.42 3.35-.72.26-1.58-.34-2.58-1.95-1.08-1.74-2.18-2.85-3.65-2.85s-2.57 1.11-3.65 2.85c-1 1.61-1.86 2.21-2.58 1.95-.84-.3-1.14-1.63-.42-3.35L8.9 6.6C9.95 4.15 10.85 3.2 12 3.2Z"/>` +
    `</svg>`,
);

const SVG_ANTIGRAVITY_MONO = svgUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">` +
    `<path d="M12 3.2c1.15 0 2.05.95 3.1 3.4l3.55 8.55c.72 1.72.42 3.05-.42 3.35-.72.26-1.58-.34-2.58-1.95-1.08-1.74-2.18-2.85-3.65-2.85s-2.57 1.11-3.65 2.85c-1 1.61-1.86 2.21-2.58 1.95-.84-.3-1.14-1.63-.42-3.35L8.9 6.6C9.95 4.15 10.85 3.2 12 3.2Z"/>` +
    `</svg>`,
);

const SVG_CLAUDE_MONO = svgUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">` +
    `<path d="M12 3.5v17M3.5 12h17M6 6l12 12M18 6L6 18"/>` +
    `</svg>`,
);

const SVG_CODEX_MONO = svgUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
    `<polygon points="12,3.5 19.4,7.8 19.4,16.2 12,20.5 4.6,16.2 4.6,7.8"/>` +
    `<circle cx="12" cy="12" r="2.7"/>` +
    `</svg>`,
);

const SVG_GEMINI_MONO = svgUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">` +
    `<path d="M12 2.8c.7 5.2 4 8.5 9.2 9.2-5.2.7-8.5 4-9.2 9.2-.7-5.2-4-8.5-9.2-9.2 5.2-.7 8.5-4 9.2-9.2Z"/>` +
    `</svg>`,
);

const SVG_CURSOR_MONO = svgUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">` +
    `<path d="M5.5 3.8 19.2 10.6c.8.4.7 1.6-.2 1.8l-5.3 1.3-2.3 5.2c-.4.8-1.6.7-1.8-.2L4.2 5.1c-.2-.9.5-1.7 1.3-1.3Z"/>` +
    `</svg>`,
);

const SVG_GIT_MONO = svgUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">` +
    `<circle cx="7" cy="6" r="2.2"/><circle cx="7" cy="18" r="2.2"/><circle cx="17" cy="9" r="2.2"/>` +
    `<path d="M7 8.2v7.6M17 11.2c0 3-2.2 4.8-6.2 4.8H9.2"/>` +
    `</svg>`,
);

const SVG_EDITOR_MONO = svgUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">` +
    `<path d="M6.5 18.5V5.5l11 13V5.5"/>` +
    `</svg>`,
);

const AGENT_ACTIVITY_PRIORITY: Record<Activity, number> = {
  Blocked: 4,
  Error: 3,
  Working: 2,
  Done: 1,
  Idle: 0,
};

/** Whether a classified program kind is a recognized AI coding agent. */
export function isAgentProgram(kind: ProgramKind): boolean {
  return kind === "agent" || kind in agentNames;
}

/** Resolves a pane's visible program kind, accounting for in-pane views
 * such as ACP Agent Sessions. */
export function paneProgramKind(pane?: ProgramPane): ProgramKind {
  return (pane?.id != null ? visibleView(pane.id)?.program() : undefined) ?? identifyProgram(pane);
}

function findPrimaryAgentIndex<T extends ProgramPane | undefined>(ordered: readonly T[], start: number): number {
  let bestIndex = -1;
  let bestScore = -1;
  for (let i = start; i < ordered.length; i++) {
    const pane = ordered[i];
    if (!isAgentProgram(paneProgramKind(pane))) continue;
    const activity = pane?.id != null ? paneTabActivity(pane.id, pane.activity) : pane?.activity ?? "Idle";
    const score = AGENT_ACTIVITY_PRIORITY[activity] ?? 0;
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }
  return bestIndex;
}

/** Orders candidate panes (focused first) for icon presentation, promoting
 * the primary AI agent pane to the front when the focused pane is only a
 * generic shell so Codex/Claude/Gemini/ACP tabs stay unmistakable at a glance. */
export function prioritizeStackPanes<T extends ProgramPane | undefined>(
  ordered: readonly T[],
  maxCount = settings().tabIconCount,
): T[] {
  const limit = Math.max(1, Math.min(3, Math.round(maxCount)));
  if (ordered.length <= 1) return ordered.slice(0, limit);
  if (paneProgramKind(ordered[0]) === "shell") {
    const agentIndex = findPrimaryAgentIndex(ordered, 1);
    if (agentIndex > 0) {
      const promoted = [
        ordered[agentIndex],
        ...ordered.slice(0, agentIndex),
        ...ordered.slice(agentIndex + 1),
      ];
      return promoted.slice(0, limit);
    }
  }
  return ordered.slice(0, limit);
}

/** Selects the primary pane and program kind to represent a tab's icon:
 * respects the focused pane when it is an agent or non-shell tool, and
 * surfaces a sibling AI agent when the focused pane is only a plain shell. */
export function primaryTabProgram<T extends ProgramPane | undefined>(
  ordered: readonly T[],
): { pane: T | undefined; kind: ProgramKind } {
  const [front] = prioritizeStackPanes(ordered, 1);
  return { pane: front, kind: paneProgramKind(front) };
}

/** Orders the panes of a tab for the icon stack: focused pane first (front),
 * promoting a sibling AI agent when the focused pane is a generic shell,
 * then remaining panes in layout order, capped to `maxCount` (1–3). */
export function tabStackPanes(
  tab: TabInfo,
  maxCount = settings().tabIconCount,
  lookup: (id: number) => PaneInfo | undefined = paneInfo,
): (PaneInfo | undefined)[] {
  const ids = layoutPanes(tab.layout);
  const floatIds = (tab.floats ?? []).map((f) => f.pane).filter((id) => !ids.includes(id));
  const all = [...ids, ...floatIds];
  const orderedIds = all.includes(tab.focused)
    ? [tab.focused, ...all.filter((id) => id !== tab.focused)]
    : all.length > 0
      ? all
      : [tab.focused];
  return prioritizeStackPanes(orderedIds.map((id) => lookup(id)), maxCount);
}

interface TileVisual {
  bg?: string;
  fg?: string;
  svgColor?: string;
  svgMono?: string;
  icon?: IconName;
  lightTile?: boolean;
}

const VISUALS: Partial<Record<ProgramKind, TileVisual>> = {
  antigravity: {
    bg: "linear-gradient(180deg, #ffffff 0%, #f5f6f8 100%)",
    fg: "#1f2328",
    svgColor: SVG_ANTIGRAVITY_COLOR,
    svgMono: SVG_ANTIGRAVITY_MONO,
    lightTile: true,
  },
  claude: {
    bg: "linear-gradient(180deg, #e2825e 0%, #c86442 100%)",
    fg: "#ffffff",
    svgMono: SVG_CLAUDE_MONO,
  },
  agent: {
    get bg() { return "linear-gradient(180deg, " + color("link") + ", " + color("selection-row") + ")"; },
    get fg() { return color("selection-row-foreground"); },
    icon: "sparkles",
  },
  codex: {
    bg: "linear-gradient(180deg, #2d333d 0%, #14171d 100%)",
    fg: "#ffffff",
    svgMono: SVG_CODEX_MONO,
  },
  gemini: {
    bg: "linear-gradient(180deg, #4b8bff 0%, #5b5ef7 100%)",
    fg: "#ffffff",
    svgMono: SVG_GEMINI_MONO,
  },
  cursor: {
    bg: "linear-gradient(180deg, #32363e 0%, #14161a 100%)",
    fg: "#ffffff",
    svgMono: SVG_CURSOR_MONO,
  },
  editor: {
    bg: "linear-gradient(180deg, #2fb468 0%, #1b8749 100%)",
    fg: "#ffffff",
    svgMono: SVG_EDITOR_MONO,
  },
  git: {
    bg: "linear-gradient(180deg, #f06a45 0%, #d44824 100%)",
    fg: "#ffffff",
    svgMono: SVG_GIT_MONO,
  },
  docker: {
    bg: "linear-gradient(180deg, #2c96f4 0%, #156ec9 100%)",
    fg: "#ffffff",
    icon: "layers",
  },
  ssh: {
    bg: "linear-gradient(180deg, #6b72e8 0%, #484dc4 100%)",
    fg: "#ffffff",
    icon: "server",
  },
  build: {
    bg: "linear-gradient(180deg, #e88f38 0%, #c26a19 100%)",
    fg: "#ffffff",
    icon: "hammer",
  },
  runtime: {
    bg: "linear-gradient(180deg, #27a898 0%, #177d72 100%)",
    fg: "#ffffff",
    icon: "play",
  },
};

// Agents added after Nex's original set have no colored card of their
// own. They share a neutral surface and keep their individual mark.
const genericAgent: TileVisual = { icon: "sparkles" };
function visual(kind: ProgramKind) {
  return VISUALS[kind] ?? genericAgent;
}

export function agentMark(kind: ProgramKind, theme = currentAgentIcons()): string | undefined {
  return kind in agentNames ? theme.marks[kind as AgentKind]?.url : undefined;
}

function shellStyle(colored: boolean, depth: number): { backgroundImage?: string; backgroundColor?: string; glyphColor: string } {
  if (!colored) return { backgroundColor: color("tab-icon"), glyphColor: color("fg-secondary") };
  const mode = settings().shellIconTheme;
  if (mode === "useTheme") {
    const t = activeTheme();
    return { backgroundColor: t.background, glyphColor: t.foreground };
  }
  if (mode === "useThemeAccent") {
    const t = activeTheme();
    return { backgroundColor: t.background, glyphColor: t.cursor };
  }
  // Back shell cards carry a softer center-lit metallic highlight across their
  // peeking top edge, matching Rex's ceramic depth separation.
  if (depth === 1) {
    return {
      backgroundImage: "linear-gradient(90deg, #4b4f56 0%, #7d8187 50%, #4b4f56 100%)",
      glyphColor: "#5ad267",
    };
  }
  if (depth >= 2) {
    return {
      backgroundImage: "linear-gradient(90deg, #62666d 0%, #8f939a 50%, #62666d 100%)",
      glyphColor: "#5ad267",
    };
  }
  return {
    backgroundImage: "linear-gradient(180deg, #464a51 0%, #26292f 100%)",
    glyphColor: "#63d86e",
  };
}

/** Whether tile at `depth` (0 = front/focused) in a tab renders in colour
 * under `settings().tabIconColor`. */
export function tileColored(depth: number, tabActive: boolean): boolean {
  const mode = settings().tabIconColor;
  if (mode === "never") return false;
  if (mode === "forActiveTabs") return tabActive;
  if (mode === "forActivePanes") return tabActive && depth === 0;
  return true;
}

/** One shared glyph for pane headers, the quota panel and pane maps. */
export function ProgramGlyph(props: { pane?: ProgramPane; kind?: ProgramKind; size?: number; tone?: IconTone; theme?: AgentIconTheme }) {
  const render = () => {
    const k = props.kind ?? identifyProgram(props.pane);
    const s = props.size ?? 13;
    const tone = props.tone ?? "foreground";
    if (k === "shell") return <Icon name="terminal" size={s} tone={tone} />;
    const v = visual(k);
    const mark = agentMark(k, props.theme);
    const svg = mark ?? v.svgMono;
    if (svg) return <NshIcon testID={mark ? "agent-logo-" + k : "program-glyph-" + k} icon={svg} size={s} class={`text-${tone}`} />;
    return <Icon name={v.icon ?? "terminal"} size={s} tone={tone} />;
  };
  return <>{render()}</>;
}

/** One framed tile for a pane or program kind. Supports separate `width` and
 * `height` so stacked cards are wider than they are tall and the whole stack
 * reads as a balanced square. */
export function ProgramTile(props: {
  pane?: ProgramPane;
  kind?: ProgramKind;
  size?: number;
  width?: number;
  height?: number;
  radius?: number;
  depth?: number;
  colored?: boolean;
}) {
  const w = () => props.width ?? props.size ?? 22;
  const h = () => props.height ?? props.size ?? 22;
  const depth = () => props.depth ?? 0;
  const colored = () => props.colored ?? true;
  const kind = () => props.kind ?? identifyProgram(props.pane);
  const dark = () => appearance() === "dark";
  const r = () => props.radius ?? Math.max(4, Math.round(Math.min(w(), h()) * 0.34));
  const glyphSize = () => Math.max(9, Math.round(Math.min(w(), h()) * 0.74));

  const boxStyle = () => {
    const k = kind();
    const d = depth();
    const useColor = colored();
    const isLight = k !== "shell" && !!visual(k).lightTile && useColor;
    const fill =
      k === "shell"
        ? shellStyle(useColor, d)
        : useColor && visual(k).bg
          ? { backgroundImage: visual(k).bg }
          : { backgroundColor: color("tab-icon") };

    return {
      width: w(),
      height: h(),
      borderRadius: r(),
      borderWidth: dark() ? 1 : d === 0 ? 1.5 : 1.25,
      borderColor: dark()
        ? d === 0
          ? "rgba(255,255,255,0.28)"
          : d === 1
            ? "rgba(255,255,255,0.18)"
            : "rgba(255,255,255,0.12)"
        : "#ffffff",
      // No shadow, as in Rex: a hairline sets the rim off its ground, and a
      // light tile off its rim.
      boxShadow: dark() ? "0 0 0 0.5px rgba(0,0,0,0.5)" : `0 0 0 0.5px rgba(0,0,0,0.16)${isLight ? ", inset 0 0 0 0.5px rgba(0,0,0,0.14)" : ""}`,
      backgroundImage: fill.backgroundImage,
      backgroundColor: fill.backgroundColor,
    };
  };

  const glyph = () => {
    // Only the front layer shows its inner glyph; back layers peek only their
    // top lip so drawing a glyph on them adds visual noise.
    if (depth() > 0) return null;
    const k = kind();
    const useColor = colored();
    const gs = glyphSize();
    if (k === "shell") {
      const sh = shellStyle(useColor, 0);
      return <Icon name="terminal" size={gs} color={sh.glyphColor} strokeWidth={2.2} />;
    }
    const v = visual(k);
    const mark = agentMark(k);
    if (useColor && !mark && v.svgColor) {
      return <Image src={v.svgColor} style={{ width: gs, height: gs }} />;
    }
    const svg = mark ?? v.svgMono;
    const fg = useColor ? (v.fg ?? color("foreground")) : color("fg-secondary");
    if (svg) return <NshIcon testID={mark ? "agent-logo-" + k : "program-glyph-" + k} icon={svg} size={gs} class={`text-[${fg}]`} />;
    return <Icon name={v.icon ?? "terminal"} size={gs} color={fg} strokeWidth={2.1} />;
  };

  return (
    <View testID={`pane-mark-${kind()}`} class="items-center justify-center overflow-hidden" style={boxStyle()}>
      {glyph()}
    </View>
  );
}

/** Geometry of each layer in a `TabIconStack` whose overall bounding box is
 * a square `size × size` (matching Rex: ~22 × 22 pt inside a 30 pt tab pill). */
export interface StackLayerGeom {
  depth: number;
  width: number;
  height: number;
  top: number;
  left: number;
  radius: number;
  opacity: number;
}

export function stackLayerGeometry(size: number, count: number): StackLayerGeom[] {
  if (count <= 1) {
    // Rex's: a landscape card too, 20 × 16 pt at 22, in the middle.
    const width = Math.round(size * 0.9);
    const height = Math.round(size * 0.73);
    return [{ depth: 0, width, height, top: (size - height) / 2, left: (size - width) / 2, radius: Math.round(height * 0.36), opacity: 1 }];
  }
  if (count === 2) {
    const step = Math.round(size * 0.16); // ~3.5 pt at 22
    const frontH = size - step; // ~18.5 pt
    const backW = Math.round(size * 0.86);
    const backH = Math.round(frontH * 0.86);
    return [
      { depth: 0, width: size, height: frontH, top: step, left: 0, radius: Math.round(frontH * 0.34), opacity: 1 },
      { depth: 1, width: backW, height: backH, top: 0, left: (size - backW) / 2, radius: Math.round(backH * 0.34), opacity: 0.96 },
    ];
  }
  // 3 layers inside a `size × size` square:
  // Front card is landscape (size × ~0.73*size, e.g. 22 × 16 pt),
  // Back 1 peeks ~3 pt above at 86% width, Back 2 peeks ~3 pt above at 74% width.
  const step = Math.round(size * 0.135); // 3 pt at 22
  const frontH = size - step * 2; // 16 pt at 22
  const midW = Math.round(size * 0.86); // 19 pt at 22
  const midH = Math.round(frontH * 0.92);
  const farW = Math.round(size * 0.74); // 16 pt at 22
  const farH = Math.round(frontH * 0.84);
  return [
    { depth: 0, width: size, height: frontH, top: step * 2, left: 0, radius: Math.round(frontH * 0.36), opacity: 1 },
    { depth: 1, width: midW, height: midH, top: step, left: (size - midW) / 2, radius: Math.round(midH * 0.36), opacity: 0.96 },
    { depth: 2, width: farW, height: farH, top: 0, left: (size - farW) / 2, radius: Math.round(farH * 0.36), opacity: 0.88 },
  ];
}

/** Stacked tab icon showing up to `tabIconCount` (1–3) panes inside a
 * square bounding box (`size × size`), with the focused pane as a wider
 * landscape front tile and background panes stepping cleanly upward. */
export function TabIconStack(props: {
  tab?: TabInfo;
  /** Explicit panes (used by Settings ▸ Tabs live previews). */
  panes?: (ProgramPane | undefined)[];
  active?: boolean;
  size?: number;
}) {
  const s = () => props.size ?? 22;
  const active = () => props.active ?? true;
  const list = () => {
    if (props.panes) return prioritizeStackPanes(props.panes);
    if (props.tab) return tabStackPanes(props.tab);
    return [undefined];
  };

  const render = () => {
    const panes = list();
    const size = s();
    const geom = stackLayerGeometry(size, panes.length);
    const trans = {
      transitionProperty: "transform, opacity" as const,
      transitionDuration: duration(motion.popover),
      transitionTimingFunction: motion.easeOut,
    };
    // Render back-to-front so depth 0 (focused pane) paints on top.
    const layers = geom
      .map((g) => ({ g, pane: panes[g.depth] }))
      .reverse();

    return (
      <View testID="tab-icon-stack" style={{ width: size, height: size }}>
        {layers.map(({ g, pane }) => (
          <View
            class="absolute"
            style={{
              top: g.top,
              left: g.left,
              opacity: g.opacity,
              ...trans,
            }}
          >
            <ProgramTile
              pane={pane}
              kind={pane?.id != null ? visibleView(pane.id)?.program() : undefined}
              width={g.width}
              height={g.height}
              radius={g.radius}
              depth={g.depth}
              colored={tileColored(g.depth, active())}
            />
          </View>
        ))}
      </View>
    );
  };

  return <>{render()}</>;
}
