// Left/Right session sidebar state, width resizing, and shared drawer motion.
// Re-exported from `src/workspace/Sidebar.tsx` for existing consumers.

import { computed, context, platform, signal } from "nsh";
import { titleBar } from "nsh/desktop";
import { setSetting, settings } from "./settings";
import { shellChoices } from "./shell";
import { mainWindow } from "./ui";
import { size } from "../ui";
import { anyDrawerSettling, createDrawerMotion } from "../ui/sidebar-drawer";

/** The sidebar's default width, and how narrow and wide its edge drags it. */
export const SIDEBAR_WIDTH = 260;
const MIN_WIDTH = 180;
const MAX_WIDTH = 420;
const clampWidth = (w: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w)));

/** Remaining horizontal room (in points) on Row 1 for an inline sidebarHeader
 * control (e.g. Tab Groups `Main ⌄`), provided by `SessionSidebar`. */
export const SidebarHeaderRoom = context<() => number>(() => 120);

/** While the edge is dragged, the width it is at (saved when let go). */
const liveWidth = signal<number | null>(null);
const resizingFlag = signal(false);
let resizing: { x: number; width: number } | null = null;

/** Which side the sidebar is on (Toolbar layout ▸ Left or Right). */
export const sidebarSide = computed<"left" | "right">(() =>
  settings().toolbarLayout === "right" ? "right" : "left",
);

/** Whether the sidebar is shown: a sidebar layout, and not hidden. */
export const sidebarOpen = computed(() => {
  const l = settings().toolbarLayout;
  return (l === "left" || l === "right") && settings().sidebarVisible;
});

/** The height of the bar at the window's top, the toolbar's and the sidebar's:
 * the traffic lights stay put as one gives way to the other. Lower where the
 * panes' headers are the window's top (Below, and Compact's sidebar). */
export const barHeight = computed(() => {
  const l = settings().toolbarLayout;
  return l === "below" || (settings().paneStyle === "compact" && l !== "above") ? 40 : size.toolbar;
});

/** How the pointer's travel widens the sidebar: rightward on the left,
 * leftward on the right. */
const widening = (dx: number) => (sidebarSide() === "right" ? -dx : dx);

/** Leave the terminal header and composer enough room at the window's
 * minimum size. Resizing the window never changes the saved preference. */
export const sidebarWidth = computed(() => {
  const preferred = liveWidth() ?? clampWidth(settings().sidebarWidth ?? SIDEBAR_WIDTH);
  const room = mainWindow()?.state()?.bounds.size.width;
  return room ? Math.min(preferred, Math.max(MIN_WIDTH, room - 320 - size.paneInset)) : preferred;
});

/** Shared drawer motion driving Left/Right `SessionSidebar`. */
export const leftSidebarDrawer = createDrawerMotion({
  open: sidebarOpen,
  targetWidth: sidebarWidth,
  resizing: resizingFlag,
  manual: true,
  onBeforeOpen() {
    const l = settings().toolbarLayout;
    if (l === "above" || l === "below") setSetting("toolbarLayout", "left");
    if (!settings().sidebarVisible) setSetting("sidebarVisible", true);
  },
  onAfterClose() {
    setSetting("sidebarVisible", false);
  },
});

/** Whether the sidebar is sliding: the tab bar it trades places with is
 * there too meanwhile, growing or shrinking with it. */
export const sidebarSliding = computed(() => leftSidebarDrawer.sliding());

/** Whether the panes are being resized by any sidebar slide (Left or Right):
 * stays true briefly after finish so native glass frames settle smoothly. */
export const panesSliding = computed(() => anyDrawerSettling());

/** Whether a sidebar layout has its sidebar hidden, or sliding: the tab bar
 * in its place has a button to show it again. */
export const sidebarHidden = computed(() => {
  const l = settings().toolbarLayout;
  return (l === "left" || l === "right") && (!settings().sidebarVisible || leftSidebarDrawer.sliding());
});

/** Whether the sidebar takes its room: false from the moment it starts to
 * slide out, and until it starts to slide in. */
export const sidebarRoom = computed(() => leftSidebarDrawer.expanded());

/** Current clipping width of the sidebar drawer (`0` when collapsed/closing). */
export const sidebarDrawerWidth = computed(() => leftSidebarDrawer.width());

/** Shows or hides the sidebar, sliding. Shown from a bar layout (Above or
 * Below), it comes in on the left. */
export function setSidebarVisible(visible: boolean): void {
  leftSidebarDrawer.slideTo(visible);
}

/** Shows the sidebar when it is hidden or sliding out, else hides it. */
export function toggleSidebar(): void {
  setSidebarVisible(!(leftSidebarDrawer.target() ?? sidebarOpen()));
}

/** What the panes lose as the sidebar takes its room: its width, less the
 * margin they had on that side; and what they gain (below 0) in height, the
 * tab bar's less the margin they get. (Compact: no margins, nor tab bar.) */
export function sidebarRoomTakes(): { w: number; h: number } {
  if (settings().paneStyle === "compact") return { w: sidebarWidth(), h: 0 };
  const bar = settings().toolbarBehavior === "hidden" ? 0 : Math.max(size.toolbar, titleBar().height);
  return { w: sidebarWidth() - size.paneInset, h: size.paneInset - bar };
}

/** Room available inside the sidebar's top title bar after macOS traffic
 * lights (when on the left and not fullscreen) and optional shell chevron. */
export const sidebarTitleRoom = computed(() => {
  const macInset =
    sidebarSide() === "left" && platform.os === "macos" && mainWindow()?.state()?.mode !== "fullScreen"
      ? titleBar().left || 80
      : 0;
  return sidebarWidth() - macInset - (shellChoices().length > 1 ? 16 : 0);
});

/** Starts dragging the sidebar's inner edge. */
export function sidebarResizeStart(x: number): void {
  resizing = { x, width: sidebarWidth() };
  resizingFlag.set(true);
}

/** The pointer moved over the window: follows it while the edge is dragged. */
export function sidebarResizeMove(e: any): void {
  const x = e?.pagePosition?.x;
  if (!resizing || x == null) return;
  liveWidth.set(clampWidth(resizing.width + widening(x - resizing.x)));
}

/** A pan gesture ended without window pointer-move events. */
export function sidebarResizePanEnd(dx: number, cancelled: boolean): void {
  if (resizing && !cancelled) liveWidth.set(clampWidth(resizing.width + widening(dx)));
  sidebarResizeEnd();
}

/** The button was let go: the width is kept. */
export function sidebarResizeEnd(): void {
  if (!resizing) return;
  resizing = null;
  resizingFlag.set(false);
  const w = liveWidth();
  liveWidth.set(null);
  if (w != null) setSetting("sidebarWidth", w);
}
