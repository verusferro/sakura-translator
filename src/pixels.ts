// Per-box pixel pass: sample the surface under the text, erase the text in place, report the ink color.
// Works on RGBA (ImageData.data). Boxes are pixel coords, x2/y2 exclusive.

type Pixels = Uint8Array | Uint8ClampedArray;
export type Rgb = [number, number, number];
export type Box = { x1: number; y1: number; x2: number; y2: number };

const dist = (p: Pixels, i: number, c: Rgb) => Math.abs(p[i]! - c[0]) + Math.abs(p[i + 1]! - c[1]) + Math.abs(p[i + 2]! - c[2]);
const median = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1] ?? 0;
/** Known watermark stamps: excluded from surface sampling, ink detection and erasing. */
const inAny = (x: number, y: number, boxes: Box[]) => boxes.some((g) => x >= g.x1 && x < g.x2 && y >= g.y1 && y < g.y2);

/**
 * Median color of a thin ring just outside the text box (the surface the text sits on), and `flat`:
 * the share of ring pixels within `tol` of that color. Share, not std-dev, so a few bubble-outline
 * pixels crossing the ring don't disqualify an otherwise flat bubble. `ignore` pixels (watermarks) are skipped:
 * full-width narration boxes touch the edge stamps, which otherwise sank `flat` to ~0.8.
 */
export function ringStats(px: Pixels, w: number, h: number, b: Box, ignore: Box[] = [], ring = 4, tol = 40): { bg: Rgb; flat: number } {
  const r: number[] = [], g: number[] = [], bl: number[] = [], idx: number[] = [];
  for (let y = Math.max(0, b.y1 - ring); y < Math.min(h, b.y2 + ring); y++)
    for (let x = Math.max(0, b.x1 - ring); x < Math.min(w, b.x2 + ring); x++) {
      if ((x >= b.x1 && x < b.x2 && y >= b.y1 && y < b.y2) || inAny(x, y, ignore)) continue;
      const i = (y * w + x) * 4;
      r.push(px[i]!); g.push(px[i + 1]!); bl.push(px[i + 2]!); idx.push(i);
    }
  const bg: Rgb = [median(r), median(g), median(bl)];
  const near = idx.filter((i) => dist(px, i, bg) <= tol).length;
  return { bg, flat: near / (idx.length || 1) };
}

/**
 * Erase text inside `b` by painting every pixel that differs from `bg` (dilated by `grow` px) with `bg`.
 * Only valid on flat surfaces (high ring `flat` share); the caller decides.
 * Returns the ink color and `lineH`, the median height of the text's ink rows (≈ original glyph height), or null
 * (nothing painted) if there's no ink or most of the box isn't `bg`.
 */
export function cleanBox(px: Pixels, w: number, h: number, b: Box, bg: Rgb, ignore: Box[] = [], tol = 60, grow = 3): { ink: Rgb; lineH: number } | null {
  const x1 = Math.max(0, b.x1), y1 = Math.max(0, b.y1), x2 = Math.min(w, b.x2), y2 = Math.min(h, b.y2);
  const bw = x2 - x1, bh = y2 - y1;
  if (bw <= 0 || bh <= 0) return null;
  const ink = new Uint8Array(bw * bh);
  let maxD = 0, inked = 0;
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++) {
      if (inAny(x1 + x, y1 + y, ignore)) continue;
      const d = dist(px, ((y1 + y) * w + x1 + x) * 4, bg);
      if (d > tol) { ink[y * bw + x] = 1; inked++; if (d > maxD) maxD = d; }
    }
  // glyphs are a minority of their padded box; mostly "ink" means `bg` came from outside a differently coloured panel
  // (a dark game-UI box on a pink gradient: nothing was erased and the English was drawn over the original)
  if (inked > bw * bh * 0.5) return null;
  // ink connected to the box edge is a bubble outline, panel border or art crossing in, never a glyph (the box is the
  // text plus padding): keep it, or the patch visibly cut gaps into the bubble outline
  const stack: number[] = [];
  for (let x = 0; x < bw; x++) stack.push(x, (bh - 1) * bw + x);
  for (let y = 0; y < bh; y++) stack.push(y * bw, y * bw + bw - 1);
  while (stack.length) {
    const p = stack.pop()!;
    if (!ink[p]) continue;
    ink[p] = 0;
    const x = p % bw, y = (p - x) / bw;
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx >= 0 && nx < bw && ny >= 0 && ny < bh && ink[ny * bw + nx]) stack.push(ny * bw + nx);
      }
  }
  // ink color: the most distinct ink pixels, so anti-aliased edges don't wash it out
  const r: number[] = [], g: number[] = [], bl: number[] = [];
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++) {
      const i = ((y1 + y) * w + x1 + x) * 4;
      if (ink[y * bw + x] && dist(px, i, bg) >= maxD * 0.75) { r.push(px[i]!); g.push(px[i + 1]!); bl.push(px[i + 2]!); }
    }
  if (!r.length) return null;
  // line height from the row projection: each run of inked rows is one text line. A row counts as a gap when its
  // ink is under 15% of the busiest row's, not a fixed share of the width: dense chat lines touch (ascenders,
  // descenders, JPEG noise), and with a fixed threshold the whole block read as one giant line.
  const rowInk = new Array<number>(bh).fill(0);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) rowInk[y]! += ink[y * bw + x]!;
  const rowMin = Math.max(2, Math.max(...rowInk) * 0.15);
  const runs: number[] = [];
  let run = 0;
  for (let y = 0; y <= bh; y++) {
    if (y < bh && rowInk[y]! >= rowMin) run++;
    else { if (run >= 3) runs.push(run); run = 0; }
  }
  // separable max-filter dilation, then paint
  const tmp = new Uint8Array(bw * bh), mask = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++)
      for (let k = -grow; k <= grow; k++) if (ink[y * bw + Math.min(bw - 1, Math.max(0, x + k))]) { tmp[y * bw + x] = 1; break; }
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++)
      for (let k = -grow; k <= grow; k++) if (tmp[Math.min(bh - 1, Math.max(0, y + k)) * bw + x]) { mask[y * bw + x] = 1; break; }
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++)
      if (mask[y * bw + x]) {
        const i = ((y1 + y) * w + x1 + x) * 4;
        px[i] = bg[0]; px[i + 1] = bg[1]; px[i + 2] = bg[2];
      }
  return { ink: [median(r), median(g), median(bl)], lineH: median(runs) || bh };
}

/**
 * Snap a coarse box (e.g. a VLM's guess for text the detector missed) onto the actual ink: expand it
 * (VLM narration boxes sat about one line off), take the surface color from the expanded box's ring, and
 * return the bounding box of pixels that differ from it. Pixels inside `ignore` (known watermarks) never count as
 * ink: a stamp at the page edge otherwise stretched the box to the edge and made every row look inked.
 * Null when there's no ink or the "ink" is really art (a result far bigger than the guess).
 */
export function snapBox(px: Pixels, w: number, h: number, b: Box, ignore: Box[] = [], tol = 60): Box | null {
  const bw = b.x2 - b.x1, bh = b.y2 - b.y1;
  const e: Box = {
    x1: Math.max(0, Math.round(b.x1 - bw * 0.15)), x2: Math.min(w, Math.round(b.x2 + bw * 0.15)),
    y1: Math.max(0, Math.round(b.y1 - bh * 0.5)), y2: Math.min(h, Math.round(b.y2 + bh * 0.5)),
  };
  const { bg, flat } = ringStats(px, w, h, e, ignore);
  // lower bar than cleaning (which re-checks its own box): the expanded search area often clips a panel edge or stamp
  if (flat < 0.6) return null;
  let x1 = w, y1 = h, x2 = -1, y2 = -1;
  for (let y = e.y1; y < e.y2; y++)
    for (let x = e.x1; x < e.x2; x++)
      if (dist(px, (y * w + x) * 4, bg) > tol && !inAny(x, y, ignore)) {
        if (x < x1) x1 = x;
        if (x > x2) x2 = x;
        if (y < y1) y1 = y;
        if (y > y2) y2 = y;
      }
  if (x2 < 0 || (x2 - x1) * (y2 - y1) > bw * bh * 4) return null;
  return { x1, y1, x2: x2 + 1, y2: y2 + 1 };
}

/**
 * Extend a free-text box over adjacent ink lines of the same block. Detector/snap boxes sometimes cover one line of
 * a two-line narration: the other line stayed unerased and its glyphs in the sampling ring sank `flat` to ~0.8.
 * Grows up/down across gaps under 1.2× the glyph line height (narration line spacing runs ~1×; separate blocks sit
 * a panel apart), stopping at anything taller than 1.6× (art, not a line), then widens to the ink's horizontal extent.
 * The line height is measured inside the box, not taken as the box height: for a multi-line chat block the box
 * height allowed 360 px gaps and the box swallowed the neighbouring blocks.
 * Known watermark boxes are ignored, so the scan can safely include text near either page edge.
 */
export function growBlock(px: Pixels, w: number, h: number, b: Box, ignore: Box[] = [], tol = 60): Box {
  const { bg } = ringStats(px, w, h, b, ignore); // the median still lands on the surface: glyphs are the minority
  // the box may be a whole caption box (white panel on a black page): its interior, not the ring outside it, is the
  // surface. Return just the glyphs on it instead of "growing" across the page. Rows/columns that differ from the
  // interior almost end to end are the panel border or the page beyond it, not lettering.
  const r: number[] = [], g: number[] = [], bl: number[] = [];
  for (let y = b.y1; y < b.y2; y += 2) for (let x = b.x1; x < b.x2; x += 2) { const i = (y * w + x) * 4; r.push(px[i]!); g.push(px[i + 1]!); bl.push(px[i + 2]!); }
  const inner: Rgb = [median(r), median(g), median(bl)];
  // …and a real caption's colour also lines the inside of the box edge (a large bold glyph fills the middle instead)
  let edge = 0, edgeN = 0;
  for (let y = b.y1; y < b.y2; y += 2)
    for (let x = b.x1; x < b.x2; x += 2)
      if (x - b.x1 < 6 || b.x2 - x <= 6 || y - b.y1 < 6 || b.y2 - y <= 6) { edgeN++; if (dist(px, (y * w + x) * 4, inner) <= tol) edge++; }
  if (r.length && edge >= edgeN * 0.5 && Math.abs(inner[0] - bg[0]) + Math.abs(inner[1] - bg[1]) + Math.abs(inner[2] - bg[2]) > 3 * tol) {
    const bw = b.x2 - b.x1, bh = b.y2 - b.y1, col = new Array<number>(bw).fill(0), row = new Array<number>(bh).fill(0);
    for (let y = 0; y < bh; y++)
      for (let x = 0; x < bw; x++) if (dist(px, ((b.y1 + y) * w + b.x1 + x) * 4, inner) > tol) { col[x]!++; row[y]!++; }
    const xs = col.flatMap((n, x) => (n > 0 && n < bh * 0.9 ? [x] : [])), ys = row.flatMap((n, y) => (n > 0 && n < bw * 0.9 ? [y] : []));
    return xs.length && ys.length ? { x1: b.x1 + xs[0]!, y1: b.y1 + ys[0]!, x2: b.x1 + xs.at(-1)! + 1, y2: b.y1 + ys.at(-1)! + 1 } : b;
  }
  const sx1 = Math.max(0, Math.round(b.x1 - (b.x2 - b.x1) * 0.1));
  const sx2 = Math.min(w, Math.round(b.x2 + (b.x2 - b.x1) * 0.1));
  const rowInk = (y: number) => {
    let n = 0;
    for (let x = sx1; x < sx2; x++) if (!inAny(x, y, ignore) && dist(px, (y * w + x) * 4, bg) > tol) n++;
    return n;
  };
  const solid = (y: number) => {
    let n = 0, all = 0;
    for (let x = sx1; x < sx2; x++) if (!inAny(x, y, ignore)) { all++; if (dist(px, (y * w + x) * 4, bg) > tol) n++; }
    return all > 0 && n >= all * 0.9;
  };
  // glyph line height: median run of inked rows inside the box, gaps = rows under 15% of the busiest row (as cleanBox)
  const inside = Array.from({ length: Math.max(0, b.y2 - b.y1) }, (_, i) => rowInk(b.y1 + i));
  const minInk = Math.max(2, Math.max(0, ...inside) * 0.15);
  const runs: number[] = [];
  let run = 0;
  for (const n of [...inside, 0]) { if (n >= minInk) run++; else { if (run >= 3) runs.push(run); run = 0; } }
  const lh = runs.sort((a, c) => a - c)[runs.length >> 1] ?? b.y2 - b.y1;
  const inked = (y: number) => rowInk(y) >= minInk;
  let { y1, y2 } = b;
  for (const dir of [-1, 1]) {
    for (;;) {
      let y = dir < 0 ? y1 - 1 : y2, gap = 0;
      while (y >= 0 && y < h && gap <= lh * 1.2 && !inked(y)) { y += dir; gap++; }
      if (y < 0 || y >= h || gap > lh * 1.2) break;
      let edge = y;
      while (edge + dir >= 0 && edge + dir < h && inked(edge + dir)) edge += dir;
      // a band inked edge to edge is a panel border or the page outside a caption box, never a text line
      if (Math.abs(edge - y) + 1 > lh * 1.6 || solid(y)) break;
      if (dir < 0) y1 = edge; else y2 = edge + 1;
    }
  }
  // widen to the glyphs' horizontal extent; a column inked on (nearly) every row is a caption-box edge or the dark
  // page beyond it, not lettering — counting it stretched a white caption's box onto the black page, so its surface
  // sampled black and the caption was painted over
  let x1 = b.x1, x2 = b.x2;
  for (let x = sx1; x < sx2; x++) {
    let n = 0;
    for (let y = y1; y < y2; y++) if (!inAny(x, y, ignore) && dist(px, (y * w + x) * 4, bg) > tol) n++;
    if (n > 0 && n < (y2 - y1) * 0.9) { if (x < x1) x1 = x; if (x + 1 > x2) x2 = x + 1; }
  }
  return { x1, y1, x2, y2 };
}
