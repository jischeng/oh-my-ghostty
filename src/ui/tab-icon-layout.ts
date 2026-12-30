// One slot per tiled pane. A thumbnail preserves the split tree, even when
// the actual dividers would squeeze a program mark down to a few pixels.
import type { Layout } from "../nex/types";

export interface IconSlot {
  id: number;
  left: number;
  top: number;
  size: number;
}

export interface WireframeCell {
  id: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export const WIREFRAME_WIDTH = 22;
export const WIREFRAME_HEIGHT = 20;

/** Fixed-footprint wireframe split cells inside a miniature window tile.
 * Preserves split axis, nesting and order without stretching the tab row
 * or cramming unreadable micro-glyphs into multi-pane tabs. */
export function paneWireframeCells(
  layout: Layout,
  width = WIREFRAME_WIDTH,
  height = WIREFRAME_HEIGHT,
  inset = 2.5,
  gap = 1,
): WireframeCell[] {
  const cells: WireframeCell[] = [];
  const innerW = Math.max(2, width - inset * 2);
  const innerH = Math.max(2, height - inset * 2);
  place(layout, inset, inset, innerW, innerH);
  return cells;

  function place(tree: Layout, x: number, y: number, w: number, h: number) {
    if ("Pane" in tree) {
      cells.push({
        id: tree.Pane,
        left: x,
        top: y,
        width: Math.max(1.5, w),
        height: Math.max(1.5, h),
      });
      return;
    }
    const { axis, children } = tree.Split;
    if (!children.length) return;
    const horizontal = axis === "Horizontal";
    const totalGap = gap * Math.max(0, children.length - 1);
    const span = (horizontal ? w : h) - totalGap;
    const sum = children.reduce((acc, [weight]) => acc + (weight > 0 ? weight : 0), 0);
    const minCell = Math.min(2, span / children.length);
    const weights = children.map(([weight]) => (sum > 0 ? (weight > 0 ? weight / sum : 0) : 1 / children.length));
    // Clamp extreme divider ratios so thin splits remain legible cells.
    const raw = weights.map((share) => Math.max(minCell, span * share));
    const scale = span / raw.reduce((a, b) => a + b, 0);
    let offset = 0;
    children.forEach(([, child], i) => {
      const length = i === children.length - 1
        ? Math.max(1.5, (horizontal ? w : h) - offset)
        : Math.max(1.5, Math.round((raw[i] * scale) * 2) / 2);
      if (horizontal) place(child, x + offset, y, length, h);
      else place(child, x, y + offset, w, length);
      offset += length + gap;
    });
  }
}

interface Grid {
  cols: number;
  rows: number;
  children: Grid[];
}

function grid(layout: Layout): Grid {
  if ("Pane" in layout) return { cols: 1, rows: 1, children: [] };
  const horizontal = layout.Split.axis === "Horizontal";
  const children = layout.Split.children.map(([, child]) => grid(child));
  let cols = 0, rows = 0;
  for (const c of children) {
    cols = horizontal ? cols + c.cols : Math.max(cols, c.cols);
    rows = horizontal ? Math.max(rows, c.rows) : rows + c.rows;
  }
  return { cols, rows, children };
}

export const MAP_HEIGHT = 26;
export const MAP_WIDTH = 40;

/** A shared column keeps titles aligned. Two columns need less
 * space than three side-by-side marks. */
export function paneMapWidth(layout: Layout): number {
  if ("Pane" in layout) return 22;
  const { cols, rows } = grid(layout);
  if (rows > 3 || cols > 2) return MAP_WIDTH;
  return cols === 2 ? 30 : 22;
}

/** Each child gets enough room for its marks first. Actual shares divide
 * the remaining space. A drag never changes the order or hides a mark.
 * When even the minimum cannot fit, use a counted summary instead. */
export function paneIconSlots(layout: Layout, width = MAP_WIDTH): IconSlot[] {
  const g = grid(layout);
  const slots: IconSlot[] = [];
  const min = g.rows === 3 ? 8 : 9;
  const gap = g.rows === 3 || g.cols >= 4 ? 1 : 2;
  const span = (n: number) => n * min + (n - 1) * gap;
  if (!g.rows || !g.cols || span(g.cols) > width || span(g.rows) > MAP_HEIGHT) return slots;
  const w = Math.min(width, g.cols === 2 ? 30 : MAP_WIDTH);
  place(layout, g, Math.floor((width - w) / 2), 0, w, MAP_HEIGHT);
  return slots;

  function place(tree: Layout, shape: Grid, x: number, y: number, w: number, h: number) {
    if ("Pane" in tree) {
      const size = Math.min(w, h, g.rows === 1 && g.cols === 1 ? 19 : 15);
      slots.push({ id: tree.Pane, left: x + Math.floor((w - size) / 2), top: y + Math.floor((h - size) / 2), size });
      return;
    }
    const { axis, children } = tree.Split;
    const horizontal = axis === "Horizontal";
    const extra = horizontal ? w - span(shape.cols) : h - span(shape.rows);
    let offset = 0, share = 0;
    children.forEach(([weight, child], i) => {
      const next = shape.children[i];
      // Round cumulative boundaries so adjacent cells never overlap.
      const previous = Math.round(extra * share);
      share += weight;
      const length = span(horizontal ? next.cols : next.rows) + Math.round(extra * share) - previous;
      if (horizontal) place(child, next, x + offset, y, length, h);
      else place(child, next, x, y + offset, w, length);
      offset += length + gap;
    });
  }
}
