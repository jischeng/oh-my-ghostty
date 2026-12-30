// Terminal themes: built-in Rex themes (SuperDesignTokens format in
// `rex-themes.json`) plus the user's own. A theme colours the terminal and,
// with "Tint with theme", the window's chrome.
//
// Attribution: Built-in theme palettes and `--super-*` design tokens in
// `rex-themes.json` are Copyright © Superlogical (https://www.superlogical.com/rex),
// included for theme compatibility with Rex. See THIRD_PARTY_NOTICES.md.

import rexThemesData from "./rex-themes.json";

/** Normalized Rex `--super-*` semantic design tokens (`#rrggbb` or `#rrggbbaa`). */
export type RexTokens = Record<string, string>;

export interface TerminalTheme {
  id: string;
  name: string;
  appearance: "light" | "dark";
  background: string;
  foreground: string;
  cursor: string;
  cursorText: string;
  selection: string;
  selectionText: string;
  /** 16 colours: 0–7 standard, 8–15 bright. */
  ansi: string[];
  builtIn: boolean;
  /** Rex `--super-*` semantic tokens when supplied by Rex's theme format
   * (`cssVariables` or `semantic`). Used directly by `chromeTokens`. */
  tokens?: RexTokens;
}

/** A Rex `themes.json` entry (full or compacted). */
export interface RexThemeEntry {
  id?: string;
  name?: string;
  appearance?: string;
  source?: {
    background?: string;
    foreground?: string;
    cursor?: string;
    cursorText?: string;
    selectionBackground?: string;
    selectionForeground?: string;
    ansi?: string[];
  };
  cssVariables?: Record<string, unknown>;
  semantic?: Record<string, unknown>;
}

/** Semantic key → `--super-*` CSS variable name for Rex's `semantic` map. */
const SEMANTIC_TO_CSS: Record<string, string> = {
  canvas: "--super-bg",
  surfaceSubtle: "--super-sidebar",
  surfaceRaised: "--super-raised",
  surface: "--super-pane",
  terminalBackground: "--super-term-bg",
  strokeSubtle: "--super-border",
  stroke: "--super-border-strong",
  scrollbarHover: "--super-scrollbar-hover",
  controlHover: "--super-hover",
  control: "--super-control",
  controlOnOverlay: "--super-control-on-overlay",
  controlPressed: "--super-selected",
  content: "--super-text",
  contentSecondary: "--super-text-secondary",
  contentTertiary: "--super-text-tertiary",
  accent: "--super-accent",
  accentSolid: "--super-accent-solid",
  accentOnSolid: "--super-accent-on-solid",
  accentContainer: "--super-accent-container",
  accentOnContainer: "--super-accent-on-container",
  accentBorder: "--super-accent-border",
  selection: "--super-selection",
  selectionForeground: "--super-selection-foreground",
  danger: "--super-danger",
  dangerSolid: "--super-danger-solid",
  dangerOnSolid: "--super-danger-on-solid",
  dangerContainer: "--super-danger-container",
  dangerOnContainer: "--super-danger-on-container",
  dangerBorder: "--super-danger-border",
  success: "--super-success",
  successSolid: "--super-success-solid",
  successOnSolid: "--super-success-on-solid",
  successContainer: "--super-success-container",
  successOnContainer: "--super-success-on-container",
  successBorder: "--super-success-border",
  warning: "--super-warning",
  warningSolid: "--super-warning-solid",
  warningOnSolid: "--super-warning-on-solid",
  warningContainer: "--super-warning-container",
  warningOnContainer: "--super-warning-on-container",
  warningBorder: "--super-warning-border",
  info: "--super-info",
  infoSolid: "--super-info-solid",
  infoOnSolid: "--super-info-on-solid",
  infoContainer: "--super-info-container",
  infoOnContainer: "--super-info-on-container",
  infoBorder: "--super-info-border",
};

function byteHex(x: number): string {
  return Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, "0");
}

function rgb(hexStr: string): [number, number, number] {
  const s = hexStr.replace("#", "").slice(0, 6);
  const v = parseInt(s, 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function hex([r, g, b]: [number, number, number]): string {
  return `#${byteHex(r)}${byteHex(g)}${byteHex(b)}`;
}

function hexWithAlpha(r: number, g: number, b: number, a?: number): string {
  const base = `#${byteHex(r)}${byteHex(g)}${byteHex(b)}`;
  if (a == null || a >= 0.999) return base;
  return `${base}${byteHex(a * 255)}`;
}

/** Parses any Rex color representation (`#rgb`, `#rrggbb`, `#rrggbbaa`,
 * `"r g b"`, `"rgb(r g b / a)"`, `"rgba(r, g, b, a)"`, or a Rex `semantic`
 * `{ red, green, blue, alpha }` object) into `#rrggbb` or `#rrggbbaa`. */
export function parseRexColor(value: unknown): string | null {
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return null;
    if (s.startsWith("#")) {
      let h = s.slice(1);
      if (/^[0-9a-f]{3}$/i.test(h)) h = h.replace(/./g, (c) => c + c);
      if (/^[0-9a-f]{6}$/i.test(h)) return `#${h.toLowerCase()}`;
      if (/^[0-9a-f]{8}$/i.test(h)) {
        const lower = h.toLowerCase();
        return lower.endsWith("ff") ? `#${lower.slice(0, 6)}` : `#${lower}`;
      }
      return null;
    }
    // Space-separated RGB triplet: "246 247 249"
    const triplet = /^(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})$/.exec(s);
    if (triplet) {
      return hexWithAlpha(Number(triplet[1]), Number(triplet[2]), Number(triplet[3]));
    }
    // CSS rgb(...) / rgba(...): "rgb(31 35 40 / 0.041)" or "rgba(31, 35, 40, 0.5)"
    const fn = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[/,]\s*([0-9.]+)(%?))?\s*\)$/i.exec(s);
    if (fn) {
      const a = fn[4] != null ? (fn[5] === "%" ? Number(fn[4]) / 100 : Number(fn[4])) : undefined;
      return hexWithAlpha(Number(fn[1]), Number(fn[2]), Number(fn[3]), a);
    }
    return null;
  }
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.red === "number" && typeof o.green === "number" && typeof o.blue === "number") {
      const a = typeof o.alpha === "number" ? o.alpha : 1;
      return hexWithAlpha(o.red * 255, o.green * 255, o.blue * 255, a);
    }
  }
  return null;
}

/** Extracts normalized `--super-*` tokens from a Rex theme's `cssVariables`
 * and/or `semantic` fields, or `undefined` if neither carries any tokens. */
export function parseRexTokens(cssVariables?: Record<string, unknown>, semantic?: Record<string, unknown>): RexTokens | undefined {
  const out: RexTokens = {};
  let count = 0;
  if (semantic && typeof semantic === "object") {
    for (const [key, raw] of Object.entries(semantic)) {
      const cssKey = SEMANTIC_TO_CSS[key];
      if (!cssKey) continue;
      const c = parseRexColor(raw);
      if (c) {
        out[cssKey] = c;
        count++;
      }
    }
  }
  if (cssVariables && typeof cssVariables === "object") {
    for (const [key, raw] of Object.entries(cssVariables)) {
      if (!key.startsWith("--super-") || key.startsWith("--super-tt-")) continue;
      const c = parseRexColor(raw);
      if (c) {
        if (!(key in out)) count++;
        out[key] = c;
      }
    }
  }
  return count > 0 ? out : undefined;
}

/** Alpha-composites a `#rrggbbaa` foreground over an opaque `#rrggbb`
 * background, returning `#rrggbb`. Opaque inputs come back as `#rrggbb`. */
export function compositeOver(fg: string, bg: string): string {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(fg.trim());
  if (!m) return fg;
  if (!m[2]) return `#${m[1].toLowerCase()}`;
  const a = parseInt(m[2], 16) / 255;
  if (a >= 0.999) return `#${m[1].toLowerCase()}`;
  const f = rgb(m[1]);
  const b = rgb(bg);
  return hex([b[0] + (f[0] - b[0]) * a, b[1] + (f[1] - b[1]) * a, b[2] + (f[2] - b[2]) * a]);
}

/** `a` moved toward `b` by `t` (0–1). */
export function mix(a: string, b: string, t: number): string {
  const [x, y] = [rgb(a), rgb(b)];
  return hex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

/** A terminal ground darkened behind an overlay (Find). */
export function shaded(background: string): string {
  return mix(background, "#000000", luminance(background) > 0.45 ? 0.055 : 0.3);
}

export function luminance(c: string): number {
  const [r, g, b] = rgb(c).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function builtInFromRex(entry: RexThemeEntry): TerminalTheme {
  const src = entry.source!;
  const appearance: "light" | "dark" = entry.appearance === "light" ? "light" : "dark";
  const tokens = parseRexTokens(entry.cssVariables, entry.semantic);
  return {
    id: entry.id!,
    name: entry.name!,
    appearance,
    background: src.background!.toLowerCase(),
    foreground: src.foreground!.toLowerCase(),
    cursor: src.cursor!.toLowerCase(),
    cursorText: (src.cursorText ?? src.background!).toLowerCase(),
    selection: (src.selectionBackground ?? src.foreground!).toLowerCase(),
    selectionText: (src.selectionForeground ?? src.background!).toLowerCase(),
    ansi: src.ansi!.map((c) => c.toLowerCase()),
    builtIn: true,
    tokens,
  };
}

export const builtInThemes: TerminalTheme[] = (rexThemesData.themes as RexThemeEntry[]).map(builtInFromRex);

/** Backwards-compatible aliases for earlier Nex placeholder IDs that have
 * canonical names in Rex's `themes.json`. */
const LEGACY_THEME_IDS: Record<string, string> = {
  "glacier-mist": "glacier-mint",
  "paper-lantern": "sunlit-parchment",
  "sage-orchard": "orchard-breeze",
  "porcelain-sky": "porcelain-morning",
  "obsidian-tide": "petrol-lagoon",
  "slate-harbor": "merino-dark",
};

export function findTheme(id: string, custom: TerminalTheme[] = []): TerminalTheme | undefined {
  const list = [...custom, ...builtInThemes];
  const exact = list.find((t) => t.id === id);
  if (exact) return exact;
  const alias = LEGACY_THEME_IDS[id];
  return alias ? list.find((t) => t.id === alias) : undefined;
}

/** What `NexTerminal`'s `theme` prop takes. Uses Rex's `--super-term-bg`
 * when present so the rendered terminal background matches Rex exactly. */
export function terminalThemeJson(
  t: TerminalTheme,
  opts: { improveContrast: boolean; forceThemePalette?: boolean; boldBrightColors?: "off" | "ansi" | "always" },
) {
  const termBg = t.tokens?.["--super-term-bg"] ? compositeOver(t.tokens["--super-term-bg"], t.background) : t.background;
  const boldBright = opts.boldBrightColors ?? "off";
  return {
    foreground: t.foreground,
    background: termBg,
    cursor: t.cursor,
    cursorText: t.cursorText,
    selectionBackground: t.selection,
    selectionForeground: t.selectionText,
    ansi: t.ansi,
    boldIsBright: boldBright !== "off",
    boldBrightColors: boldBright,
    forceThemePalette: !!opts.forceThemePalette,
    minimumContrast: opts.improveContrast ? 1.6 : 1,
    matchBackground: t.appearance === "dark" ? "#5c4f12" : "#fde68a",
    currentMatchBackground: "#f4d722",
  };
}

/** WCAG relative luminance (0–1) of a `#rrggbb` hex colour. */
function relativeLuminance(hex: string): number {
  const m = /^#([0-9a-f]{6})/i.exec(hex.trim());
  if (!m) return 0;
  const v = parseInt(m[1], 16);
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((v >> 16) & 255) + 0.7152 * lin((v >> 8) & 255) + 0.0722 * lin(v & 255);
}

/** Foreground on a solid accent or danger fill: macOS uses white on saturated
 * accents (including blue `#2f81f7`), switching to dark text only when the
 * fill itself is bright pastel/neon so white would lose contrast. */
function onSolidForeground(solid: string, fallback?: string): string {
  return relativeLuminance(solid) < 0.48 ? "#ffffff" : (fallback ?? "#14161a");
}

/** Derive sidebar roles once per theme. Account for the selected background
 * when choosing secondary text. Leave terminal and global muted colors alone. */
function sidebarRoles(ground: string, fg: string, dark: boolean) {
  const readable = (amount: number, surface: string) => {
    const base = relativeLuminance(surface) + 0.05;
    for (let step = 0; step <= 10; step++) {
      const text = mix(ground, fg, Math.min(1, amount + step * 0.05));
      const ratio = (relativeLuminance(text) + 0.05) / base;
      if (ratio >= 4.5 || ratio <= 1 / 4.5) return text;
      if (amount + step * 0.05 >= 1) break;
    }
    return base < 0.23 ? "#ffffff" : "#000000";
  };
  const selected = mix(ground, fg, dark ? 0.12 : 0.085);
  return {
    "sidebar-item": readable(0.9, ground),
    "sidebar-label": readable(dark ? 0.62 : 0.72, mix(ground, fg, 0.06)),
    "sidebar-label-selected": readable(dark ? 0.72 : 0.8, selected),
    "sidebar-control": readable(0.72, mix(ground, fg, 0.05)),
  };
}

/** Maps Rex's `--super-*` semantic tokens directly onto Nex's `cssVars`. */
function chromeTokensFromRex(t: TerminalTheme, rt: RexTokens): Record<string, string> {
  const dark = t.appearance === "dark";
  const opaque = (key: string, fallback: string, under = t.background) => {
    const v = rt[key];
    return v ? compositeOver(v, under) : fallback;
  };
  const bg = opaque("--super-bg", t.background);
  const sidebarSubtle = opaque("--super-sidebar", dark ? t.background : mix(bg, "#000000", 0.05), bg);
  const raised = opaque("--super-raised", dark ? mix(bg, t.foreground, 0.06) : mix(bg, "#ffffff", 0.65), bg);
  const pane = opaque("--super-term-bg", opaque("--super-pane", t.background, bg), bg);
  // Rex's macOS Settings window (NavigationSplitView + Form.grouped):
  // - Dark mode: sidebar (--super-sidebar) > detail (--super-bg), lifted card (--super-raised)
  // - Light mode: luminous sidebar (--super-bg) > softer detail (mid step) > gently recessed grouped card (--super-sidebar)
  const sidebar = dark ? sidebarSubtle : bg;
  const settingsDetail = dark ? bg : mix(bg, sidebarSubtle, 0.45);
  const card = dark ? raised : sidebarSubtle;
  const border = opaque("--super-border", mix(bg, t.foreground, dark ? 0.1 : 0.12), bg);
  const borderStrong = opaque("--super-border-strong", mix(bg, t.foreground, dark ? 0.18 : 0.2), bg);
  const controlOverlay = opaque("--super-control-on-overlay", raised, bg);
  const hover = rt["--super-hover"] ? compositeOver(rt["--super-hover"], bg) : mix(bg, t.foreground, 0.05);
  const selectedOnBg = rt["--super-selected"] ? compositeOver(rt["--super-selected"], bg) : mix(bg, t.foreground, 0.09);
  const selectedOnRaised = rt["--super-selected"] ? compositeOver(rt["--super-selected"], raised) : mix(raised, t.foreground, 0.09);
  const text = opaque("--super-text", t.foreground, bg);
  const textSecondary = opaque("--super-text-secondary", mix(text, bg, 0.35), bg);
  const textTertiary = opaque("--super-text-tertiary", mix(text, bg, 0.5), bg);

  const out: Record<string, string> = {
    chrome: bg,
    background: bg,
    "settings-detail": settingsDetail,
    "preview-well": bg,
    sidebar,
    pane,
    card,
    popover: raised,
    panel: raised,
    menu: raised,
    tab: raised,
    field: dark ? controlOverlay : raised,
    "field-border": border,
    "pane-border": border,
    "pane-border-active": borderStrong,
    "sidebar-border": border,
    "chrome-border": border,
    "preview-border": border,
    border,
    separator: border,
    "panel-border": border,
    "panel-border-step": border,
    "panel-separator": border,
    "tab-border": borderStrong,
    "menu-border": borderStrong,
    "nav-pill-border": borderStrong,
    "keycap-border": borderStrong,
    "tab-hover": hover,
    "panel-hover": dark ? selectedOnRaised : hover,
    "toolbar-pressed": selectedOnBg,
    "session-pill": selectedOnBg,
    "sidebar-primary": dark ? selectedOnBg : hover,
    "sidebar-accent": dark ? selectedOnBg : hover,
    "tab-icon": selectedOnBg,
    "nav-pill": dark ? selectedOnRaised : selectedOnBg,
    secondary: dark ? selectedOnRaised : selectedOnBg,
    button: dark ? selectedOnRaised : selectedOnBg,
    "segment-track": dark ? selectedOnRaised : selectedOnBg,
    "segment-selected": dark ? borderStrong : raised,
    "search-field": dark ? controlOverlay : selectedOnBg,
    "popup-badge": dark ? selectedOnRaised : selectedOnBg,
    "panel-field": dark ? selectedOnRaised : selectedOnBg,
    "panel-field-alt": controlOverlay,
    muted: controlOverlay,
    keycap: controlOverlay,
    input: border,
    "toggle-off": dark ? border : borderStrong,
    foreground: text,
    "card-foreground": text,
    "popover-foreground": text,
    "secondary-foreground": text,
    ...sidebarRoles(sidebar, text, dark),
    "sidebar-foreground": text,
    "sidebar-primary-foreground": text,
    "sidebar-accent-foreground": text,
    "tab-foreground": text,
    "pane-icon-hover": text,
    "nav-pill-icon": text,
    "fg-secondary": textSecondary,
    "tab-foreground-inactive": textSecondary,
    "toolbar-icon": textSecondary,
    "pane-icon": textSecondary,
    "pane-icon-disabled": mix(bg, text, dark ? 0.22 : 0.22),
    "muted-foreground": textTertiary,
    "fg-muted": textTertiary,
    "fg-tertiary": textTertiary,
    "fg-placeholder": textTertiary,
    "panel-placeholder": textTertiary,
    "panel-glyph": textTertiary,
    shortcut: textTertiary,
  };

  if (rt["--super-control"]) out["button-quiet"] = rt["--super-control"];
  if (rt["--super-hover"]) out["button-quiet-hover"] = rt["--super-hover"];
  if (rt["--super-hover"]) out["glass-hover"] = rt["--super-hover"];
  if (rt["--super-selected"]) out["glass-pressed"] = rt["--super-selected"];

  const accentSolid = rt["--super-accent-solid"] ? compositeOver(rt["--super-accent-solid"], bg) : undefined;
  const accent = rt["--super-accent"] ? compositeOver(rt["--super-accent"], bg) : accentSolid;
  const accentOnSolid = rt["--super-accent-on-solid"] ? compositeOver(rt["--super-accent-on-solid"], bg) : undefined;
  const accentContainer = rt["--super-accent-container"] ? compositeOver(rt["--super-accent-container"], bg) : undefined;
  if (accentSolid) {
    out.primary = accentSolid;
    out.accent = accentSolid;
    out.ring = accentSolid;
    out["sidebar-ring"] = accentSolid;
    out["toggle-on"] = accentSolid;
    out["selection-row"] = accentSolid;
    out["menu-highlight"] = accentSolid;
  }
  if (accent) out.link = accent;
  const selectionFg = accentSolid ? onSolidForeground(accentSolid, accentOnSolid) : accentOnSolid;
  if (selectionFg) {
    out["primary-foreground"] = selectionFg;
    out["accent-foreground"] = selectionFg;
    out["selection-row-foreground"] = selectionFg;
    if (accentSolid) out["shortcut-selected"] = mix(selectionFg, accentSolid, 0.28);
  }
  if (accentContainer) {
    out["button-tinted"] = accentContainer;
    out["button-tinted-hover"] = accentSolid ? mix(accentContainer, accentSolid, 0.12) : accentContainer;
  }

  const dangerSolid = rt["--super-danger-solid"]
    ? compositeOver(rt["--super-danger-solid"], bg)
    : rt["--super-danger"]
      ? compositeOver(rt["--super-danger"], bg)
      : undefined;
  const dangerOnSolid = rt["--super-danger-on-solid"] ? compositeOver(rt["--super-danger-on-solid"], bg) : undefined;
  const dangerContainer = rt["--super-danger-container"]
    ? compositeOver(rt["--super-danger-container"], bg)
    : rt["--super-danger-bg"]
      ? compositeOver(rt["--super-danger-bg"], bg)
      : undefined;
  if (dangerSolid) {
    out.destructive = dangerSolid;
    out.danger = dangerSolid;
    out["danger-hover"] = mix(dangerSolid, dark ? "#ffffff" : "#000000", 0.08);
    out["status-error"] = dangerSolid;
  }
  const dangerFg = dangerSolid ? onSolidForeground(dangerSolid, dangerOnSolid) : dangerOnSolid;
  if (dangerFg) out["danger-foreground"] = dangerFg;
  if (dangerContainer) out["destructive-bg"] = dangerContainer;

  const successSolid = rt["--super-success-solid"]
    ? compositeOver(rt["--super-success-solid"], bg)
    : rt["--super-success"]
      ? compositeOver(rt["--super-success"], bg)
      : undefined;
  if (successSolid) {
    out.success = successSolid;
    out["status-done"] = successSolid;
  }

  const warningSolid = rt["--super-warning-solid"]
    ? compositeOver(rt["--super-warning-solid"], bg)
    : rt["--super-warning"]
      ? compositeOver(rt["--super-warning"], bg)
      : undefined;
  if (warningSolid) out["status-blocked"] = warningSolid;

  const infoSolid = rt["--super-info-solid"]
    ? compositeOver(rt["--super-info-solid"], bg)
    : rt["--super-info"]
      ? compositeOver(rt["--super-info"], bg)
      : undefined;
  if (infoSolid) out["status-working"] = infoSolid;

  return out;
}

/** Chrome colours tinted by a theme ("Tint with theme"). When the theme carries
 * Rex's `--super-*` tokens, maps them directly; otherwise derives a matching
 * chrome ladder from the terminal palette (Ghostty / iTerm2 / custom themes). */
export function chromeTokens(t: TerminalTheme): Record<string, string> {
  if (t.tokens) return chromeTokensFromRex(t, t.tokens);
  const dark = t.appearance === "dark";
  const bg = t.background;
  const fg = t.foreground;
  const ground = dark ? mix(bg, "#000000", 0.28) : mix(bg, "#000000", 0.05);
  const sidebar = dark ? mix(ground, fg, 0.04) : ground;
  const raised = dark ? mix(ground, fg, 0.1) : mix(bg, "#ffffff", 0.65);
  const border = mix(bg, fg, dark ? 0.1 : 0.12);
  const borderStrong = mix(bg, fg, dark ? 0.18 : 0.2);
  const hover = mix(ground, fg, dark ? 0.07 : 0.06);
  const pressed = mix(ground, fg, dark ? 0.11 : 0.09);
  const controlOverlay = dark ? mix(ground, fg, 0.08) : mix(bg, "#000000", 0.03);
  const textSecondary = mix(fg, ground, 0.35);
  const textTertiary = mix(fg, ground, 0.5);
  const [fr, fgG, fb] = rgb(fg);
  const ansiRed = t.ansi[1] ?? (dark ? "#ff7b72" : "#cf222e");
  const ansiGreen = t.ansi[2] ?? (dark ? "#3fb950" : "#116329");
  const ansiYellow = t.ansi[3] ?? (dark ? "#d29922" : "#9d5c00");
  const ansiBlue = t.ansi[4] ?? (dark ? "#58a6ff" : "#0969da");
  const [gr, gg, gb] = rgb(ansiGreen);
  return {
    chrome: ground,
    background: ground,
    pane: bg,
    "pane-border": border,
    "pane-border-active": borderStrong,
    tab: mix(ground, fg, dark ? 0.13 : 0.0),
    "tab-border": mix(ground, fg, dark ? 0.2 : 0.14),
    "tab-hover": hover,
    "tab-icon": mix(ground, fg, dark ? 0.18 : 0.1),
    "toolbar-pressed": pressed,
    "session-pill": pressed,
    "settings-detail": dark ? ground : mix(bg, "#000000", 0.03),
    card: dark ? mix(bg, fg, 0.04) : mix(bg, "#000000", 0.055),
    popover: raised,
    panel: raised,
    menu: raised,
    "panel-hover": dark ? mix(raised, fg, 0.08) : hover,
    "panel-border": border,
    "panel-border-step": border,
    "panel-separator": border,
    "panel-field": dark ? mix(raised, fg, 0.08) : pressed,
    "panel-field-alt": controlOverlay,
    "menu-border": borderStrong,
    "nav-pill": dark ? mix(raised, fg, 0.08) : pressed,
    "nav-pill-border": borderStrong,
    secondary: dark ? mix(raised, fg, 0.08) : pressed,
    muted: controlOverlay,
    keycap: controlOverlay,
    "keycap-border": borderStrong,
    field: dark ? mix(bg, fg, 0.06) : mix(bg, "#ffffff", 0.35),
    "field-border": mix(bg, fg, dark ? 0.14 : 0.12),
    "search-field": mix(bg, fg, dark ? 0.08 : 0.07),
    button: mix(bg, fg, dark ? 0.1 : 0.09),
    "button-quiet": hexWithAlpha(fr, fgG, fb, 0.025),
    "button-quiet-hover": hexWithAlpha(fr, fgG, fb, 0.05),
    "glass-hover": hexWithAlpha(fr, fgG, fb, dark ? 0.05 : 0.045),
    "glass-pressed": hexWithAlpha(fr, fgG, fb, dark ? 0.09 : 0.08),
    "segment-track": mix(bg, fg, dark ? 0.1 : 0.09),
    "segment-selected": dark ? mix(bg, fg, 0.22) : mix(bg, "#ffffff", 0.45),
    "popup-badge": mix(bg, fg, dark ? 0.12 : 0.09),
    "toggle-off": mix(bg, fg, 0.14),
    separator: mix(bg, fg, 0.1),
    border,
    "chrome-border": border,
    input: border,
    "preview-border": mix(bg, fg, dark ? 0.09 : 0.11),
    sidebar,
    "sidebar-primary": pressed,
    "sidebar-accent": pressed,
    "sidebar-border": border,
    "preview-well": ground,
    foreground: fg,
    "card-foreground": fg,
    "popover-foreground": fg,
    "secondary-foreground": fg,
    ...sidebarRoles(sidebar, fg, dark),
    "sidebar-foreground": fg,
    "sidebar-primary-foreground": fg,
    "sidebar-accent-foreground": fg,
    "tab-foreground": fg,
    "pane-icon-hover": fg,
    "nav-pill-icon": fg,
    "fg-secondary": textSecondary,
    "tab-foreground-inactive": textSecondary,
    "toolbar-icon": textSecondary,
    "pane-icon": textSecondary,
    "pane-icon-disabled": mix(ground, fg, dark ? 0.22 : 0.22),
    "muted-foreground": textTertiary,
    "fg-muted": textTertiary,
    "fg-tertiary": textTertiary,
    "fg-placeholder": textTertiary,
    "panel-placeholder": textTertiary,
    "panel-glyph": textTertiary,
    shortcut: textTertiary,
    link: ansiBlue,
    "button-tinted": mix(bg, ansiBlue, dark ? 0.16 : 0.1),
    "button-tinted-hover": mix(bg, ansiBlue, dark ? 0.24 : 0.16),
    "destructive-bg": mix(bg, ansiRed, dark ? 0.18 : 0.1),
    "success-tint": hexWithAlpha(gr, gg, gb, dark ? 0.2 : 0.18),
    success: ansiGreen,
    destructive: ansiRed,
    danger: ansiRed,
    "danger-hover": mix(ansiRed, dark ? "#ffffff" : "#000000", 0.08),
    "status-working": ansiBlue,
    "status-blocked": ansiYellow,
    "status-error": ansiRed,
    "status-done": ansiGreen,
  };
}
