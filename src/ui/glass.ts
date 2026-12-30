// Settings ▸ Interface ▸ Interface style: Classic draws Rex's opaque
// chrome; Glass puts the window on the system's see-through material and
// floats the toolbar's controls and the popovers on glass:
//
// - macOS 26 and later: Liquid Glass (`glassEffect`) over a transparent
//   window.
// - Earlier macOS: no Liquid Glass (`glassEffect` and `glassTintColor` draw
//   nothing), so the grounds lie on a blur of what is behind the window
//   (`glassBackdrop`) under a wash of their own colour.
// - Windows 11: Acrylic, the desktop behind blurred by the compositor, as
//   an accent: the window and its panes keep nearly all of their colour,
//   and what is behind only tints them.
// - Elsewhere: the same tints over an opaque window.
//
// Colours stay theme tokens: glass only lowers their opacity.

import { computed, platform, type MacOsBackdrop } from "nsh";
import { settings } from "../state/settings";
import { mix } from "../state/themes";

/** Whether the interface is Glass. */
export const glassOn = computed(() => settings().interfaceStyle === "glass");

const mac = platform.os === "macos";
const windows = platform.os === "windows";
/** A Mac before Liquid Glass (macOS 26): the window is transparent all the
 * same, and a ground left to `glassTintColor` shows what is behind it
 * unblurred. */
const preLiquidMac = mac && parseInt(platform.version, 10) < 26;

/** How much of each surface's own colour stays over the glass. */
export const glassAlpha = {
  /** The window ground around the panes: a wash of the theme over the
   * material. On Windows the same as the panes': Acrylic's own grey makes a
   * thinner wash read lighter than the panes, so the window and its panes
   * would look like two materials; at one opacity they are one sheet of
   * glass, the panes told apart by the theme's step and their hairline. */
  ground: mac ? 0.8 : 0.84,
  /** How much `glassTintColor` alpha macOS's `NSGlassEffectView` gets on a
   * light tinted surface (gentle hue tint without turning Liquid Glass muddy). */
  tintLight: 0.28,
  /** A colour wash painted over macOS's Liquid Glass ground: dense enough to
   * keep desktop wallpaper highlights softly diffused (as Rex's sidebar does)
   * while letting ambient colour and depth show through. */
  groundWashDark: 0.66,
  groundWashLight: 0.82,
  /** A pane's terminal ground stays opaque (Rex keeps Liquid Glass on the
   * sidebar, toolbar, pane gaps and overlays, never washing out a terminal
   * theme's background behind the text). */
  pane: 1,
  /** The same in a light theme. */
  paneLight: 1,
  /** Popovers over glass. Off macOS there is no blur to lean on (see
   * `frosted`), so they keep nearly all of their colour. On macOS the wash
   * keeps the list crisp over bright or busy terminals while still breathing. */
  panel: mac ? 0.72 : 1,
  /** In-app notices: a few words over a terminal, so they can be clearer
   * than a popover's list. */
  toast: mac ? 0.48 : 1,
  /** Popovers in Classic. */
  panelClassic: mac ? 0.97 : 1,
  /** Dialogs, over terminals that recede behind them. */
  dialog: mac ? 0.72 : 0.92,
  dialogClassic: 0.92,
} as const;

/** Whether a `#rrggbb` colour is light (relative luminance >= 0.5). */
function isLight(c: string): boolean {
  const m = /^#([0-9a-f]{6})/i.exec(c.trim());
  if (!m) return false;
  const v = parseInt(m[1], 16);
  const [r, g, b] = [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b >= 128;
}

/** `#rrggbb` (or `#rrggbbaa`) at opacity `a`; other forms come back as they are. */
export function translucent(c: string, a: number): string {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(c.trim());
  if (!m) return c;
  const v = parseInt(m[1], 16);
  const base = m[2] ? parseInt(m[2], 16) / 255 : 1;
  return `rgba(${(v >> 16) & 255}, ${(v >> 8) & 255}, ${v & 255}, ${+(base * a).toFixed(3)})`;
}

/** The main window's attributes. Whether a window can show its material is
 * fixed when it opens (before the settings load), and the style can change
 * while it is open, so the window always has it: transparent on macOS, on
 * Acrylic on Windows. Classic paints an opaque ground over it. */
export function windowMaterial(): { transparent: boolean; backdrop: "none" | "popover" } {
  return { transparent: mac, backdrop: windows ? "popover" : "none" };
}

/** The style of the window's ground under Glass: Liquid Glass tinted with
 * the chrome on macOS, a wash of the chrome over Acrylic on Windows. A
 * window in the background is opaque, in both: what is behind it would
 * only muddy it. */
export function glassGround(chrome: string, active: boolean) {
  if (!active) return { backgroundColor: chrome };
  if (preLiquidMac) return { backgroundColor: translucent(chrome, glassAlpha.ground) };
  if (mac) {
    const light = isLight(chrome);
    if (!settings().tintWithTheme) {
      return light
        ? {
            glassEffect: "regular" as const,
            glassTintColor: "rgba(255, 255, 255, 0.42)",
            backgroundColor: translucent(chrome, glassAlpha.groundWashLight),
          }
        : {
            glassEffect: "regular" as const,
            glassTintColor: "rgba(0, 0, 0, 0.62)",
            backgroundColor: "rgba(0, 0, 0, 0.56)",
          };
    }
    return light
      ? {
          glassEffect: "regular" as const,
          glassTintColor: translucent(chrome, glassAlpha.tintLight),
          backgroundColor: translucent(mix(chrome, "#ffffff", 0.55), glassAlpha.groundWashLight),
        }
      : {
          glassEffect: "regular" as const,
          glassTintColor: translucent(chrome, 0.65),
          backgroundColor: translucent(chrome, glassAlpha.groundWashDark),
        };
  }
  return { backgroundColor: translucent(chrome, glassAlpha.ground) };
}

/** The style of a control floating on glass: the material, a blur to fall
 * back to, and no fill of its own (a fill hides the glass). */
export function glassControl(interactive = true) {
  return {
    glassEffect: (interactive ? "regular interactive" : "regular") as "regular interactive" | "regular",
    backdropFilter: "blur(24px) saturate(1.6)",
  };
}

/** A popover's, toast's or dialog's fill. On macOS: Liquid Glass under
 * Glass, a frosted blur in Classic, under a wash of the panel colour.
 * Elsewhere the panel colour alone, all but opaque: Windows' backdrop
 * blur does not reach the terminals' canvases and, on a partial redraw,
 * reads the view's own last frame, leaving a ghost of its text. */
export function frosted(panel: string, kind: "popover" | "dialog" | "toast" = "popover") {
  const glass = glassOn();
  const alpha = kind === "dialog" ? (glass ? glassAlpha.dialog : glassAlpha.dialogClassic) : glass ? glassAlpha[kind === "toast" ? "toast" : "panel"] : glassAlpha.panelClassic;
  if (!mac) return { backgroundColor: translucent(panel, alpha) };
  return {
    ...(glass ? { glassEffect: "regular" as const } : {}),
    backdropFilter: glass ? "blur(28px) saturate(1.7)" : "blur(24px) saturate(1.4)",
    backgroundColor: translucent(panel, alpha),
  };
}

/** A capsule on glass (the active tab): Liquid Glass on macOS; elsewhere,
 * where a blur of the window's own ground shows nothing, a wash of its
 * Classic fill so it still reads as raised. */
export function glassPill(fill: string) {
  return mac ? glassControl(false) : { backgroundColor: translucent(fill, 0.55) };
}

/** A window of the app's own beside the main one (Settings): on Windows it
 * always opens on Mica Alt, which Classic paints over, since a window's
 * material is fixed when it opens and the style can change while it is
 * open; on macOS it is transparent for the same reason. */
export function secondaryWindowMaterial(): { transparent: boolean; backdrop: "none" | "sidebar" } {
  return { transparent: mac, backdrop: windows ? "sidebar" : "none" };
}

/** The ground of a surface of a secondary window under Glass: the
 * material shows through a wash of `fill` (Liquid Glass on macOS); opaque
 * when the window is in the background, as `glassGround`. */
export function glassSurface(fill: string, alpha: number, active: boolean) {
  if (!active) return { backgroundColor: fill };
  if (mac && !preLiquidMac) {
    const light = isLight(fill);
    const tint = light ? Math.min(alpha, glassAlpha.tintLight) : alpha;
    const wash = light ? Math.min(0.95, alpha + 0.06) : Math.min(0.86, alpha * 0.88);
    return { glassEffect: "regular" as const, glassTintColor: translucent(fill, tint), backgroundColor: translucent(fill, +wash.toFixed(3)) };
  }
  return { backgroundColor: translucent(fill, alpha) };
}

/** The material under a glass ground before macOS 26: a blur of what is
 * behind the window, which Liquid Glass would have drawn. `undefined`
 * elsewhere: an explicit backdrop wins over `glassEffect`. Goes in the
 * `macos={{ backdrop }}` of the views styled by `glassGround` /
 * `glassSurface`. */
export function glassBackdrop(): MacOsBackdrop | undefined {
  return preLiquidMac ? { material: "underWindowBackground", blending: "behindWindow", state: "active" } : undefined;
}
