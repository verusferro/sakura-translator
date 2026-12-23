// Panel frames of a manga page, found from its gutters (the empty strips between panels), for the reading order of vertical Japanese and Chinese pages. One pass
// over a coarse sampled grid, then a recursive cut: every full-width horizontal gutter of a region splits it into rows, else every full-height vertical gutter
// splits it into columns, else the region is one panel. A page without gutters (a full-bleed spread, a coloured or toned page) gives []. Order result of the whole
// feature.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.

import { luma, type Box } from "./pixels";

/**
 * The grid has about this many cells across the page: a cell is `floor(width / PANEL_GRID)` px square (1 px under 1280 px wide, 2 px to 1919, 6 px at 4102; never
 * more than `3 * PANEL_GRID` cells down, so a 16384 px window of a strip stays near a million cells), so a gutter of 0.3% of the page's width is about two cells.
 * Cost per page: 30-95 ms for 1114-1280 px pages and 50 ms at 4102 px (Bun on a loaded 8-core box; the grid read is most of it, a phone is 2-4 times slower),
 * against 4-80 s of OCR for the same page.
 */
const PANEL_GRID = 640; // not tuned: sampling resolution (cell px by page width), ja-fix unchanged for 448-640
/**
 * A cell is sampled at this many pixels across and down (fewer when it is narrower): any sample off the page colour makes it ink, so a frame line a few px thick
 * is not stepped over.
 */
const CELL_SAMPLES = 3; // not tuned: samples per cell side; ja-fix cells are 2 px, only the 6 ja-b2 pages (6 px) see 3
/**
 * A white gutter: every sample of the cell is at least this light (luma). Separates the paper of a gutter (pure white, 255, in these scans) from light screentone
 * and grey page edges. THIN.
 */
const LIGHT_GUTTER = 235;
/** A black gutter (tried only when the white one finds no panels): every sample of the cell is at most this dark. THIN. */
const DARK_GUTTER = 20;
/**
 * A row or column of a region is gutter when at least this share of its cells is: a scan's edge shading and a tall ad strip along the margin are a few percent of
 * the width. THIN.
 */
const GUTTER_SHARE = 0.97;
/** A gutter is at least this many cells thick (a frame line is thinner; a cell is 2 px on the 1280 px pages, 1 px under 1280, 6 px at 4102). */
const GUTTER_CELLS = 2;
/**
 * A panel covers at least this share of the page's area: the gaps between the text columns of a balloon and the white inside a panel make pieces smaller than
 * this, and are not cut. THIN.
 */
const MIN_PANEL = 0.015;

/** A region of the grid, cells [x1, x2) × [y1, y2). */
type Region = { x1: number; y1: number; x2: number; y2: number };

/** The panels of a page (RGBA `px`, `w` × `h`) in vertical-manga reading order: rows top to bottom, within a row right to left (left to right when `!rtl`), nested layouts by the same rule. */
export function panelFrames(px: Uint8Array | Uint8ClampedArray, w: number, h: number, rtl = true): Box[] {
  const s = Math.max(1, Math.floor(w / PANEL_GRID), Math.floor(h / (3 * PANEL_GRID))), nx = Math.floor(w / s), ny = Math.floor(h / s), k = Math.min(s, CELL_SAMPLES);
  const lo = new Uint8Array(nx * ny).fill(255), hi = new Uint8Array(nx * ny); // each cell's darkest and lightest sample
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    for (let sy = 0; sy < k; sy++) for (let sx = 0; sx < k; sx++) {
      const i = ((y * s + Math.floor((sy * s) / k)) * w + x * s + Math.floor((sx * s) / k)) * 4, v = luma(px[i]!, px[i + 1]!, px[i + 2]!);
      lo[y * nx + x] = Math.min(lo[y * nx + x]!, v);
      hi[y * nx + x] = Math.max(hi[y * nx + x]!, v);
    }
  }
  for (const gutter of [lo.map((v) => +(v >= LIGHT_GUTTER)), hi.map((v) => +(v <= DARK_GUTTER))]) {
    /** Whether each line of `r` (a row, or a column when `!rows`) is gutter. */
    const lines = (r: Region, rows: boolean) => {
      const [from, to, cf, ct] = rows ? [r.y1, r.y2, r.x1, r.x2] : [r.x1, r.x2, r.y1, r.y2];
      return Array.from({ length: to - from }, (_, line) => {
        let n = 0;
        for (let c = cf; c < ct; c++) n += gutter[rows ? (from + line) * nx + c : c * nx + from + line]!;
        return n >= GUTTER_SHARE * (ct - cf);
      });
    };
    const leaves: Region[] = [];
    const cut = (r: Region) => {
      for (let changed = true; changed;) { // the margins off, both axes, until nothing moves
        changed = false;
        for (const rows of [true, false]) {
          const g = lines(r, rows), lead = g.indexOf(false), trail = g.length - 1 - g.lastIndexOf(false);
          if (lead < 0) return; // all gutter: nothing here
          if (lead || trail) { changed = true; r = rows ? { ...r, y1: r.y1 + lead, y2: r.y2 - trail } : { ...r, x1: r.x1 + lead, x2: r.x2 - trail }; }
        }
      }
      for (const rows of [true, false]) {
        const g = lines(r, rows), base = rows ? r.y1 : r.x1, min = MIN_PANEL * nx * ny / (rows ? r.x2 - r.x1 : r.y2 - r.y1); // the least a piece may span along this axis
        const cuts: [number, number][] = [];
        for (let i = 0, j = 0; i < g.length; i = j + 1) {
          for (j = i; j < g.length && g[j]; j++);
          if (j - i >= GUTTER_CELLS) cuts.push([i, j]);
        }
        const pieces = () => { const e = [0, ...cuts.flat(), g.length]; return Array.from({ length: cuts.length + 1 }, (_, p) => [e[2 * p]!, e[2 * p + 1]!] as const); };
        for (let small = -1; cuts.length && (small = pieces().findIndex(([a, b]) => b - a < min)) >= 0;) cuts.splice(Math.min(small, cuts.length - 1), 1); // a piece too small joins its neighbour
        if (!cuts.length) continue;
        for (const [a, b] of rows || !rtl ? pieces() : pieces().reverse()) cut(rows ? { ...r, y1: base + a, y2: base + b } : { ...r, x1: base + a, x2: base + b });
        return;
      }
      leaves.push(r);
    };
    cut({ x1: 0, y1: 0, x2: nx, y2: ny });
    if (leaves.length > 1) return leaves.map((r) => ({ x1: r.x1 * s, y1: r.y1 * s, x2: r.x2 * s, y2: r.y2 * s }));
  }
  return [];
}
