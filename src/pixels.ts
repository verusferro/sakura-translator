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

/** Most frequent colour (32-level buckets) among the strong ink pixels `idx` (≥ 40% of the largest distance from the
 * surface `bg`; the weaker ones are anti-aliasing and glow), as its median. Lettering is a fill plus a thinner stroke or
 * decoration: "most distinct from the surface" picked the dark stroke and black tick marks of pink lettering. */
function commonColor(px: Pixels, idx: number[], bg: Rgb): Rgb | null {
  let maxD = 0;
  for (const i of idx) maxD = Math.max(maxD, dist(px, i, bg));
  const buckets = new Map<number, number[]>();
  for (const i of idx) {
    if (dist(px, i, bg) < maxD * 0.4) continue;
    const k = ((px[i]! >> 5) << 6) | ((px[i + 1]! >> 5) << 3) | (px[i + 2]! >> 5);
    (buckets.get(k) ?? buckets.set(k, []).get(k)!).push(i);
  }
  let best: number[] = [];
  for (const v of buckets.values()) if (v.length > best.length) best = v;
  if (!best.length) return null;
  return [median(best.map((i) => px[i]!)), median(best.map((i) => px[i + 1]!)), median(best.map((i) => px[i + 2]!))];
}

/** Text colour in `b` without erasing, for text cleanBox can't erase: the common strong colour among pixels unlike
 * the surface `bg`. Null if no ink. */
export function inkOf(px: Pixels, w: number, h: number, b: Box, bg: Rgb, tol = 60): Rgb | null {
  const idx: number[] = [];
  for (let y = Math.max(0, b.y1); y < Math.min(h, b.y2); y++)
    for (let x = Math.max(0, b.x1); x < Math.min(w, b.x2); x++) {
      const i = (y * w + x) * 4;
      if (dist(px, i, bg) > tol) idx.push(i);
    }
  return commonColor(px, idx, bg);
}

/**
 * Erase text inside `b`. Only valid on flat surfaces (high ring `flat` share); the caller decides.
 * Candidates are traced in `b` grown by `margin`: a component reaching that outer edge is an outline or art and stays;
 * one leaving `b` on two opposite sides is a small bubble's whole outline (it fits inside the margin; a glyph crosses at
 * most one side of a box that is merely offset); the rest is erased if it touches `b`, even where it pokes out of
 * `b` (detector boxes sat ~20 px off the glyphs of a 26k px page: "BIEN" counted as outline and stayed).
 * Two candidate masks: pixels far from `bg`, then pixels close to the found ink colour, for the part of a bubble drawn
 * over a panel edge (grey behind "TE?" of "¿LO VISTE?": the grey reached the panel border, so its glyphs stayed).
 * Erased pixels (dilated by `grow`) take the surface colour on either side of them in their row, so a two-tone
 * surface stays two-tone. Returns the ink colour, `lineH` (median height of the text's ink rows ≈ glyph height) and
 * `box`, `b` grown over what was erased; or null (nothing painted) if there's no ink or most of `b` isn't `bg`.
 */
export function cleanBox(px: Pixels, w: number, h: number, b: Box, bg: Rgb, ignore: Box[] = [], tol = 60, grow = 3, margin = 24): { ink: Rgb; lineH: number; box: Box } | null {
  const ix1 = Math.max(0, b.x1), iy1 = Math.max(0, b.y1), ix2 = Math.min(w, b.x2), iy2 = Math.min(h, b.y2);
  if (ix2 <= ix1 || iy2 <= iy1) return null;
  const x1 = Math.max(0, ix1 - margin), y1 = Math.max(0, iy1 - margin), x2 = Math.min(w, ix2 + margin), y2 = Math.min(h, iy2 + margin);
  const bw = x2 - x1, bh = y2 - y1, lx = ix1 - x1, ly = iy1 - y1, rx = ix2 - x1, ry = iy2 - y1;
  const at = (p: number) => ((y1 + ((p / bw) | 0)) * w + x1 + (p % bw)) * 4;
  const candidates = (test: (i: number) => boolean) => {
    const m = new Uint8Array(bw * bh);
    for (let p = 0; p < bw * bh; p++) if (!inAny(x1 + (p % bw), y1 + ((p / bw) | 0), ignore) && test(at(p))) m[p] = 1;
    return m;
  };
  // keep (2) the components of candidate mask `m` that are glyphs, per the rules above; everything else → 0.
  // `within`: only components lying inside the text box (±4 px) — the ink-colour pass matches the black bubble
  // outline too, whose anti-aliased stroke breaks into fragments that never reach the outer edge
  const glyphs = (m: Uint8Array, within = false) => {
    // 5×5 neighbourhood: bridges the 1 px gaps JPEG leaves in thin outline strokes, whose loose fragments otherwise
    // passed for glyphs and were cut out of the outline
    const flood = (p0: number, mark: number) => {
      const seen: number[] = [], stack = [p0];
      m[p0] = mark;
      while (stack.length) {
        const p = stack.pop()!;
        seen.push(p);
        const x = p % bw, y = (p - x) / bw;
        for (let dy = -2; dy <= 2; dy++)
          for (let dx = -2; dx <= 2; dx++) {
            const nx = x + dx, ny = y + dy, q = ny * bw + nx;
            if (nx >= 0 && nx < bw && ny >= 0 && ny < bh && m[q] === 1) { m[q] = mark; stack.push(q); }
          }
      }
      return seen;
    };
    for (let x = 0; x < bw; x++) for (const p of [x, (bh - 1) * bw + x]) if (m[p] === 1) flood(p, 0);
    for (let y = 0; y < bh; y++) for (const p of [y * bw, y * bw + bw - 1]) if (m[p] === 1) flood(p, 0);
    for (let y = ly; y < ry; y++)
      for (let x = lx; x < rx; x++) {
        if (m[y * bw + x] !== 1) continue;
        const comp = flood(y * bw + x, 2);
        let cx1 = bw, cy1 = bh, cx2 = 0, cy2 = 0;
        for (const p of comp) { const px_ = p % bw, py = (p - px_) / bw; cx1 = Math.min(cx1, px_); cx2 = Math.max(cx2, px_); cy1 = Math.min(cy1, py); cy2 = Math.max(cy2, py); }
        if ((cx1 < lx && cx2 >= rx) || (cy1 < ly && cy2 >= ry) || (within && (cx1 < lx - 4 || cx2 >= rx + 4 || cy1 < ly - 4 || cy2 >= ry + 4)))
          for (const p of comp) m[p] = 0;
      }
    // dots and accents float free of their letters ("¡¿" above the box): small compact leftovers near the glyphs go
    // too; hatching strokes and outline fragments are thin and elongated, and stay
    let gx1 = bw, gy1 = bh, gx2 = -1, gy2 = -1;
    for (let p = 0; p < m.length; p++) if (m[p] === 2) { const x = p % bw, y = (p - x) / bw; gx1 = Math.min(gx1, x); gx2 = Math.max(gx2, x); gy1 = Math.min(gy1, y); gy2 = Math.max(gy2, y); }
    for (let p = 0; gx2 >= 0 && p < m.length; p++) {
      if (m[p] !== 1) continue;
      const comp = flood(p, 3);
      let cx1 = bw, cy1 = bh, cx2 = 0, cy2 = 0;
      for (const q of comp) { const x = q % bw, y = (q - x) / bw; cx1 = Math.min(cx1, x); cx2 = Math.max(cx2, x); cy1 = Math.min(cy1, y); cy2 = Math.max(cy2, y); }
      const cw = cx2 - cx1 + 1, ch = cy2 - cy1 + 1;
      const dot = cw <= 10 && ch <= 10 && Math.max(cw, ch) <= 2.5 * Math.min(cw, ch) && comp.length >= cw * ch * 0.4;
      if (dot && cx2 >= gx1 - 12 && cx1 <= gx2 + 12 && cy2 >= gy1 - 12 && cy1 <= gy2 + 12) for (const q of comp) m[q] = 2;
    }
    for (let p = 0; p < m.length; p++) m[p] = m[p] === 2 ? 1 : 0;
    return m;
  };
  const ink = candidates((i) => dist(px, i, bg) > tol);
  let maxIn = 0, inner = 0;
  for (let y = ly; y < ry; y++) for (let x = lx; x < rx; x++) if (ink[y * bw + x]) maxIn = Math.max(maxIn, dist(px, at(y * bw + x), bg));
  for (let y = ly; y < ry; y++) for (let x = lx; x < rx; x++) if (ink[y * bw + x] && dist(px, at(y * bw + x), bg) >= maxIn * 0.4) inner++;
  // glyphs are a minority of their padded box; mostly strong "ink" means `bg` came from outside a differently coloured
  // panel (a dark game-UI box on a pink gradient: nothing was erased and the English was drawn over the original).
  // Strong only: the pale glow around pink lettering filled 55% of its bubble.
  if (inner > (rx - lx) * (ry - ly) * 0.5) return null;
  glyphs(ink);
  const strong: number[] = [];
  for (let p = 0; p < ink.length; p++) if (ink[p]) strong.push(at(p));
  const inkC = commonColor(px, strong, bg);
  // ink barely unlike the surface: the real glyphs joined an outline or panel through their glow and were kept, only
  // the glow would be erased (pink streaks under near-white English)
  if (!inkC || Math.abs(inkC[0] - bg[0]) + Math.abs(inkC[1] - bg[1]) + Math.abs(inkC[2] - bg[2]) < 2 * tol) return null;
  // second pass: the ink colour itself, wherever the surface behind it changes
  const more = glyphs(candidates((i) => dist(px, i, inkC) <= tol && dist(px, i, bg) > tol), true);
  for (let p = 0; p < ink.length; p++) if (more[p]) ink[p] = 1;
  let ex1 = w, ey1 = h, ex2 = 0, ey2 = 0; // bbox of the erased glyphs
  for (let p = 0; p < ink.length; p++)
    if (ink[p]) { const x = x1 + (p % bw), y = y1 + ((p / bw) | 0); ex1 = Math.min(ex1, x); ex2 = Math.max(ex2, x + 1); ey1 = Math.min(ey1, y); ey2 = Math.max(ey2, y + 1); }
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
  // separable max-filter dilation
  const tmp = new Uint8Array(bw * bh), mask = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++)
      for (let k = -grow; k <= grow; k++) if (ink[y * bw + Math.min(bw - 1, Math.max(0, x + k))]) { tmp[y * bw + x] = 1; break; }
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++)
      for (let k = -grow; k <= grow; k++) if (tmp[Math.min(bh - 1, Math.max(0, y + k)) * bw + x]) { mask[y * bw + x] = 1; break; }
  // paint each masked run of a row from the surface pixels just left and right of it (`bg` where that is ink, an
  // outline, or the box edge), blended across the run
  const side = (x: number, y: number): Rgb => {
    if (x < 0 || x >= bw) return bg;
    const i = ((y1 + y) * w + x1 + x) * 4;
    return dist(px, i, inkC) <= tol ? bg : [px[i]!, px[i + 1]!, px[i + 2]!];
  };
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++) {
      if (!mask[y * bw + x]) continue;
      let e = x;
      while (e < bw && mask[y * bw + e]) e++;
      const L = side(x - 1, y), R = side(e, y);
      for (let k = x; k < e; k++) {
        const t = (k - x + 1) / (e - x + 1), i = ((y1 + y) * w + x1 + k) * 4;
        px[i] = L[0] + (R[0] - L[0]) * t; px[i + 1] = L[1] + (R[1] - L[1]) * t; px[i + 2] = L[2] + (R[2] - L[2]) * t;
      }
      x = e;
    }
  const box = { x1: Math.max(0, Math.min(ix1, ex1 - grow)), y1: Math.max(0, Math.min(iy1, ey1 - grow)), x2: Math.min(w, Math.max(ix2, ex2 + grow)), y2: Math.min(h, Math.max(iy2, ey2 + grow)) };
  return { ink: inkC, lineH: median(runs) || iy2 - iy1, box };
}

/**
 * Extend a free-text box over adjacent ink lines of the same block. Detector boxes sometimes cover one line of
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
