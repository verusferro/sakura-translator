// Cutting long webtoon strips into chunks without slicing through speech bubbles.
// Works on raw RGBA (ImageData.data in the extension, sharp raw output in the spike).

type Pixels = Uint8Array | Uint8ClampedArray;

/** Middle rows of runs of visually flat rows (panel gutters). */
export function gutterRows(rgba: Pixels, width: number, height: number, minRun = 8, tol = 12): number[] {
  const out: number[] = [];
  let runStart = -1;
  for (let y = 0; y <= height; y++) {
    let flat = false;
    if (y < height) {
      let lo = 255, hi = 0;
      for (let x = 0, i = y * width * 4; x < width; x += 2, i += 8) {
        const l = (rgba[i]! * 77 + rgba[i + 1]! * 150 + rgba[i + 2]! * 29) >> 8;
        if (l < lo) lo = l;
        if (l > hi) hi = l;
      }
      flat = hi - lo <= tol;
    }
    if (flat && runStart < 0) runStart = y;
    if (!flat && runStart >= 0) {
      if (y - runStart >= minRun) out.push((runStart + y) >> 1);
      runStart = -1;
    }
  }
  return out;
}

/**
 * The row of [from, to) least likely to slice a bubble, nearest `want` on a tie. A row inside a bubble is nearly as quiet
 * as a gutter, so quiet alone picks it; what marks it is a stretch of mostly white between dark walls (the outline, or
 * the lettering of a row through a line of text) or a long dark run (an outline's own row): such rows lose to any row without one, art included, then rows with
 * fewer strong edges win. A true gutter has neither.
 */
export function quietRow(rgba: Pixels, width: number, from: number, to: number, want: number, margin = 6): number {
  const height = rgba.length / 4 / width, lo = Math.max(0, from - margin), hi = Math.min(height, to + margin), walled: number[] = [], edges: number[] = [];
  const lum = new Uint8Array(width);
  for (let y = lo; y < hi; y++) {
    let first = -1, last = -1, e = 0, run = 0, longest = 0;
    for (let x = 0, i = y * width * 4; x < width; x++, i += 4) {
      lum[x] = (rgba[i]! * 77 + rgba[i + 1]! * 150 + rgba[i + 2]! * 29) >> 8;
      if (lum[x]! < 100) { if (first < 0) first = x; last = x; longest = Math.max(longest, ++run); } else run = 0;
      if (x && Math.abs(lum[x]! - lum[x - 1]!) > 60) e++;
    }
    let white = 0;
    for (let x = Math.max(first, 0); x <= last; x++) white += +(lum[x]! >= 200);
    walled.push(longest >= 0.2 * width || (last - first >= 60 && white >= 0.5 * (last - first + 1)) ? 1 : 0);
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
 * Chunk boundaries [0, c1, ..., height]: cut at the gutter nearest `target` px after the previous cut; where there is none
 * within ±slack, at `quiet(from, to, target)` (the row least likely to slice a bubble) or else at `target` itself.
 */
export function planCuts(gutters: number[], height: number, target = 2500, slack = 600, quiet?: (from: number, to: number, want: number) => number): number[] {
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
