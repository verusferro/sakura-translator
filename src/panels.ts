// The reading order of a comic page's panels, as the panel net (panel-net.ts) finds their boxes: rows top to bottom, and where no row runs through
// (a tall panel beside a stack), columns from the reading side; a small panel laid over a big one is read right after it. Cut-offs: docs/cutoffs.md.

import type { Box } from "./pixels";

/** Two panels stand apart along an axis when they overlap there by at most this share of the shorter one: the boxes of slanted panels reach into each other. THIN. */
const PANEL_APART = 0.4;
/** A panel is laid over a bigger one when at least this share of it lies inside that one: it is read right after it. THIN. */
const PANEL_INSET = 0.8;
/** The panels of a page in reading order: rows top to bottom, and where no row runs through (a tall panel beside a stack), columns from the reading side. A small one laid over a big one follows it. */
export function orderPanels(panels: Box[], rtl = true): Box[] {
  const size = (b: Box) => (b.x2 - b.x1) * (b.y2 - b.y1), shared = (a: Box, b: Box) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
  const host = (b: Box) => panels.filter((o) => size(o) > size(b) && shared(o, b) >= PANEL_INSET * size(b)).sort((a, c) => size(a) - size(c))[0];
  const above = (a: Box, b: Box) => a.y2 - b.y1 <= PANEL_APART * Math.min(a.y2 - a.y1, b.y2 - b.y1) && a.y1 < b.y1;
  const before = (a: Box, b: Box) => (rtl ? b.x2 - a.x1 : a.x2 - b.x1) <= PANEL_APART * Math.min(a.x2 - a.x1, b.x2 - b.x1) && (rtl ? a.x1 > b.x1 : a.x1 < b.x1);
  const order = (list: Box[]): Box[] => {
    if (list.length < 2) return list;
    for (const [sorted, apart] of [[[...list].sort((a, b) => a.y1 + a.y2 - b.y1 - b.y2), above], [[...list].sort((a, b) => (rtl ? -1 : 1) * (a.x1 + a.x2 - b.x1 - b.x2)), before]] as const)
      for (let n = 1; n < sorted.length; n++) if (sorted.slice(0, n).every((a) => sorted.slice(n).every((b) => apart(a, b)))) return [...order(sorted.slice(0, n)), ...order(sorted.slice(n))];
    const first = [...list].sort((a, b) => a.y1 - b.y1 || (rtl ? b.x2 - a.x2 : a.x1 - b.x1))[0]!; // no clean cut: the topmost
    return [first, ...order(list.filter((b) => b !== first))];
  };
  const follow = (b: Box): Box[] => [b, ...order(panels.filter((o) => host(o) === b)).flatMap(follow)];
  return order(panels.filter((b) => !host(b))).flatMap(follow);
}
