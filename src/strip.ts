// Cutting long webtoon strips into chunks without slicing through speech bubbles.
// Works on raw RGBA (ImageData.data in the extension, sharp raw output in the spike).
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import { luma } from "./pixels";

type Pixels = Uint8Array | Uint8ClampedArray;

/**
 * A row is flat, part of a gutter, when its luminance spread (max - min over every 2nd pixel) is at most this: it tolerates JPEG ringing and a faint gradient, not
 * art. THIN.
 */
const GUTTER_TOL = 12;
/** A flat run is a gutter from this many rows: a thin white rule or an outline's own rows are not. THIN. */
const GUTTER_MIN_RUN = 8;

/** Whether row `y` is visually flat: nothing is drawn across it. */
export function flatRow(rgba: Pixels, width: number, y: number, tol = GUTTER_TOL): boolean {
  let lo = 255, hi = 0;
  for (let x = 0, i = y * width * 4; x < width; x += 2, i += 8) {
    const l = luma(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!);
    if (l < lo) lo = l;
    if (l > hi) hi = l;
  }
  return hi - lo <= tol;
}

/** Middle rows of runs of visually flat rows (panel gutters). */
export function gutterRows(rgba: Pixels, width: number, height: number, minRun = GUTTER_MIN_RUN, tol = GUTTER_TOL): number[] {
  const out: number[] = [];
  let runStart = -1;
  for (let y = 0; y <= height; y++) {
    const flat = y < height && flatRow(rgba, width, y, tol);
    if (flat && runStart < 0) runStart = y;
    if (!flat && runStart >= 0) {
      if (y - runStart >= minRun) out.push((runStart + y) >> 1);
      runStart = -1;
    }
  }
  return out;
}

/** A pixel is dark, an outline or lettering stroke, below this luminance: it makes the dark run and the walls of the two tests below. THIN. */
const WALL_DARK = 100;
/**
 * A luminance step above this between neighbours in a row is an edge; among rows that are not walled the one with fewer edges is the cut. It is a tie-break, never
 * a veto. THIN.
 */
const EDGE_STEP = 60;
/**
 * A row whose longest dark run is at least this share of the page width is an outline's own row (the top or bottom of a balloon, a panel border) and is walled:
 * never a cut. THIN.
 */
const WALL_RUN = 0.2;
/**
 * A row between its first and last dark pixel is a balloon interior only if that stretch is at least this many px wide (see WALL_WHITE_SHARE); a narrower one is a
 * gap between two marks. THIN.
 */
const WALL_SPAN = 60;
/** A pixel is white, paper, at or above this luminance. THIN. */
const WALL_WHITE = 200;
/**
 * The stretch between the first and last dark pixel of a row is a balloon interior, and the row walled, when at least this share of it is white (the outline or
 * the lettering stands on both sides of paper). THIN.
 */
const WALL_WHITE_SHARE = 0.5;
/** A row within this many rows of a walled row is never a cut, so the cut never grazes an outline; it is also the margin quietRow scans beyond [from, to. THIN. */
const CUT_MARGIN = 6;

/**
 * The row of [from, to) least likely to slice a bubble, nearest `want` on a tie. A row inside a bubble is nearly as quiet
 * as a gutter, so quiet alone picks it; what marks it is a stretch of mostly white between dark walls (the outline, or
 * the lettering of a row through a line of text) or a long dark run (an outline's own row): such rows lose to any row without one, art included, then rows with
 * fewer strong edges win. A true gutter has neither.
 */
export function quietRow(rgba: Pixels, width: number, from: number, to: number, want: number, margin = CUT_MARGIN): number {
  const height = rgba.length / 4 / width, lo = Math.max(0, from - margin), hi = Math.min(height, to + margin), walled: number[] = [], edges: number[] = [];
  const lum = new Uint8Array(width);
  for (let y = lo; y < hi; y++) {
    let first = -1, last = -1, e = 0, run = 0, longest = 0;
    for (let x = 0, i = y * width * 4; x < width; x++, i += 4) {
      lum[x] = luma(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!);
      if (lum[x]! < WALL_DARK) { if (first < 0) first = x; last = x; longest = Math.max(longest, ++run); } else run = 0;
      if (x && Math.abs(lum[x]! - lum[x - 1]!) > EDGE_STEP) e++;
    }
    let white = 0;
    for (let x = Math.max(first, 0); x <= last; x++) white += +(lum[x]! >= WALL_WHITE);
    walled.push(longest >= WALL_RUN * width || (last - first >= WALL_SPAN && white >= WALL_WHITE_SHARE * (last - first + 1)) ? 1 : 0);
    edges.push(e);
  }
  // a cut row must also keep `margin` px clear of such rows, so it never grazes an outline
  let best = want, bestCost: [number, number] = [Infinity, Infinity];
  for (let y = from; y < to; y++) {
    let w = 0, e = 0;
    for (let k = Math.max(lo, y - margin); k <= Math.min(hi - 1, y + margin); k++) { w = Math.max(w, walled[k - lo]!); if (k === y) e = edges[k - lo]!; }
    if (w < bestCost[0] || (w === bestCost[0] && (e < bestCost[1] || (e === bestCost[1] && Math.abs(y - want) < Math.abs(best - want))))) { best = y; bestCost = [w, e]; }
  }
  return best;
}

/**
 * Height of a chunk, the unit `detectChunk` tiles. It matches the 2500 px slices of the spike's source site; no measurement found a better one. It is unrelated to
 * background.ts `WINDOW` (how much of the image one canvas decodes and one analysis takes) and `OVERLAP`: every window is chunked on its own from row 0.
 */
const CHUNK_TARGET = 2500;
/**
 * How far from the target a gutter may lie to be used, exclusive: a strip at most CHUNK_TARGET + this tall is not cut. A gutter inside it wins over any quiet row;
 * none inside, the cut is the quietest row of the window. THIN.
 */
const CHUNK_SLACK = 600;

/**
 * Chunk boundaries [0, c1, ..., height]: cut at the gutter nearest `target` px after the previous cut; where there is none
 * within ±slack, at `quiet(from, to, target)` (the row least likely to slice a bubble) or else at `target` itself.
 */
export function planCuts(gutters: number[], height: number, target = CHUNK_TARGET, slack = CHUNK_SLACK, quiet?: (from: number, to: number, want: number) => number): number[] {
  const cuts = [0];
  let last = 0;
  while (height - last > target + slack) {
    const want = last + target;
    let best = -1;
    for (const g of gutters) {
      if (g > want - slack && g < want + slack && (best < 0 || Math.abs(g - want) < Math.abs(best - want))) best = g;
    }
    last = best < 0 ? quiet?.(want - slack + 1, want + slack, want) ?? want : best;
    cuts.push(last);
  }
  cuts.push(height);
  return cuts;
}
