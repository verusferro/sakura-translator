// Per-box pixel work: sample the surface under the text, trace its glyphs, find a speech bubble's flat interior.
// Works on RGBA (ImageData.data). Boxes are pixel coords, x2/y2 exclusive.

type Pixels = Uint8Array | Uint8ClampedArray;
export type Rgb = [number, number, number];
export type Box = { x1: number; y1: number; x2: number; y2: number };
/** Pixels of the image rectangle at (x, y), w × h: m[(py - y) * w + px - x] is 1 where set. */
export type Mask = { x: number; y: number; w: number; h: number; m: Uint8Array };
/** A traced lettering. `ink`: the colour for English (the pen: the extreme end of thin strokes' antialiasing ramp). `base`: the
 * commonest ink colour, which every tracing decision uses, so how the English is coloured never changes what is erased.
 * `faces`: for outlined lettering, the letter faces alone (`mask` also holds their outline). */
export type Traced = { ink: Rgb; lineH: number; mask: Mask; base?: Rgb; faces?: Mask };

const dist = (p: Pixels, i: number, c: Rgb) => Math.abs(p[i]! - c[0]) + Math.abs(p[i + 1]! - c[1]) + Math.abs(p[i + 2]! - c[2]);
/** Euclidean distance of two colours (RGB steps, or ΔE76 between two Lab colours from `lab`). */
export const delta = (a: Rgb, b: Rgb) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** Median of `a` (sorts it). */
export const median = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1] ?? 0;
export const luma = (r: number, g: number, b: number) => r * 0.3 + g * 0.59 + b * 0.11;
/** Per-channel median colour of the pixels at the RGB offsets `idx` of `px` (RGBA, or packed RGB). */
export const medianRgb = (px: Pixels, idx: number[]): Rgb => [median(idx.map((i) => px[i]!)), median(idx.map((i) => px[i + 1]!)), median(idx.map((i) => px[i + 2]!))];
/** Set pixels of a mask. */
export const count = (m: Uint8Array) => m.reduce((a, v) => a + v, 0);

/** Two-pass chamfer distance; subpixel precision beyond this is not supported by compressed lettering. */
export function distance(m: Uint8Array, w: number, h: number, value: number) {
  const d = Float32Array.from(m, (v) => v === value ? 0 : 1e6);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    if (x) d[p] = Math.min(d[p]!, d[p - 1]! + 1);
    if (y) d[p] = Math.min(d[p]!, d[p - w]! + 1, x ? d[p - w - 1]! + Math.SQRT2 : 1e6, x + 1 < w ? d[p - w + 1]! + Math.SQRT2 : 1e6);
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const p = y * w + x;
    if (x + 1 < w) d[p] = Math.min(d[p]!, d[p + 1]! + 1);
    if (y + 1 < h) d[p] = Math.min(d[p]!, d[p + w]! + 1, x ? d[p + w - 1]! + Math.SQRT2 : 1e6, x + 1 < w ? d[p + w + 1]! + Math.SQRT2 : 1e6);
  }
  return d;
}

/** The set pixels of `on` (w × h) that are 4-connected through `on` to a set pixel of `seeds` that is itself set in `on`. */
export function connected(on: Uint8Array, w: number, h: number, seeds: Uint8Array): Uint8Array {
  const seen = new Uint8Array(on.length), stack = new Int32Array(on.length);
  let n = 0;
  const add = (p: number) => { if (on[p] && !seen[p]) { seen[p] = 1; stack[n++] = p; } };
  for (let p = 0; p < on.length; p++) if (seeds[p]) add(p);
  while (n) {
    const p = stack[--n]!, x = p % w;
    if (x) add(p - 1);
    if (x + 1 < w) add(p + 1);
    if (p >= w) add(p - w);
    if (p + w < on.length) add(p + w);
  }
  return seen;
}

/** The unset pixels of `wall` (w × h) that the border reaches through unset pixels (4-connected): 1 outside, 0 on the wall or enclosed by it. */
export function exterior(wall: Uint8Array, w: number, h: number): Uint8Array {
  const edge = new Uint8Array(wall.length);
  for (let x = 0; x < w; x++) edge[x] = edge[(h - 1) * w + x] = 1;
  for (let y = 0; y < h; y++) edge[y * w] = edge[y * w + w - 1] = 1;
  return connected(wall.map((v) => 1 - v), w, h, edge);
}

/** `m` (w × h) plus every unset pixel the border can't reach through unset pixels: counters, enclosed gaps. */
export const filled = (m: Uint8Array, w: number, h: number) => exterior(m, w, h).map((v) => 1 - v);

/**
 * The connected pieces of the set pixels of `on` (w × h): `label` (1…n, 0 off) and `comps[id - 1]`, the pixel indices of piece `id`.
 * Pixels link when they are within `reach` px of each other (Chebyshev; `cross`: along a row or column only, so reach 1 + cross is
 * 4-connected and reach 1 alone 8-connected).
 */
export function components(on: Uint8Array, w: number, h: number, reach: number, cross = false) {
  const label = new Int32Array(on.length), comps: number[][] = [];
  for (let p0 = 0; p0 < on.length; p0++) {
    if (!on[p0] || label[p0]) continue;
    const comp = [p0];
    label[p0] = comps.length + 1;
    for (let i = 0; i < comp.length; i++) {
      const x = comp[i]! % w, y = (comp[i]! - x) / w;
      for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
        const nx = x + dx, ny = y + dy, q = ny * w + nx;
        if ((!cross || !dx || !dy) && nx >= 0 && nx < w && ny >= 0 && ny < h && on[q] && !label[q]) { label[q] = comps.length + 1; comp.push(q); }
      }
    }
    comps.push(comp);
  }
  return { label, comps };
}
/** Bounding box of the pixel indices `comp` of a w-wide grid, x2/y2 INCLUSIVE. */
function extent(comp: number[], w: number): Box {
  const b = { x1: Infinity, y1: Infinity, x2: -1, y2: -1 };
  for (const p of comp) { const x = p % w, y = (p - x) / w; b.x1 = Math.min(b.x1, x); b.x2 = Math.max(b.x2, x); b.y1 = Math.min(b.y1, y); b.y2 = Math.max(b.y2, y); }
  return b;
}
/** Known watermark stamps: excluded from surface sampling, ink detection and erasing. */
const inAny = (x: number, y: number, boxes: Box[]) => boxes.some((g) => x >= g.x1 && x < g.x2 && y >= g.y1 && y < g.y2);

/**
 * Share of the ring just outside a text box within 40 levels of its median colour (`ringStats`.`flat`) from which that surface counts
 * as flat. Separates a text box on a flat surface (a bubble, a flat panel: the lettering is traced against its real surface colour, so
 * the trace holds lettering and its decoration only, a partial share of the box is just bold lettering, see `seeThrough`) from one on
 * art, where the trace may hold scraps of art (the faces-and-outline retry) or the box between glyphs. Inherited (it was the literal
 * 0.8 of that retry), not tuned. Units sent to LaMa from a detected bubble (interior not validated, mask 3000+ px): bench pages ja-fix
 * 22 0.08, zh-b1 13 0.68, korean 116 p2 0.70 (art), and 0.81 to 1.00 for es-strip es-120/121 and korean 116 p1 (the
 * glowing-lettering ghosts: 0.87 to 0.99); held-out (es-112 p1 0.28, es-119 p1 0.78 and 0.81+, es-118, stop-smoking): nearest fail
 * 0.78, nearest pass 0.81, both within 3% of the cut-off. No see-through caption page is in the fixtures, so the art side is only the
 * three bench units above. Phase 3 re-measured the 50 suite pages (62 units without a validated interior, rounded to 0.02): fails
 * 0.08-0.78 (one at 0.78), passes 0.82-1.00 (the nearest at 0.82): the same thin margin, unresolved for lack of fixtures; it is
 * unchanged. The caption test of `pipeline.ts` asks the same question of the same `flat` with 0.85.
 */
export const FLAT_SURROUND = 0.8;
/** How far (px) the faint halo and JPEG ringing of lettering on a flat surface reach: `soak` takes the paper-coloured pixels within it
 * into the erase, and `haloMask` judges a surface flat by the pixels beyond it. It was two separate 8s. */
export const HALO = 8;
/**
 * The L1 distance (sum of the channel differences, levels) from the surface colour above which a pixel is ink, not paper: the trace
 * of lettering (`glyphMask`, `haloedGlyphs`, `leavesExtremes`), the ink colour of a box (`inkOf`), furigana (`rubyInk`) and the
 * block growth (`growBlock`) all ask it, and each had its own literal 60. Inherited from the first trace and never tuned alone (the
 * suite never ran with another value, so it has no nearest pass or fail on the fixture pages).
 */
const INK = 60;

/**
 * Median color of a thin ring just outside the text box (the surface the text sits on), and `flat`:
 * the share of ring pixels within `tol` of that color. Share, not std-dev, so a few bubble-outline
 * pixels crossing the ring don't disqualify an otherwise flat bubble. `ignore` pixels (watermarks) are skipped:
 * full-width narration boxes touch the edge stamps, which otherwise sank `flat` to ~0.8.
 */
export function ringStats(px: Pixels, w: number, h: number, b: Box, ignore: Box[] = [], ring = 4, tol = 40): { bg: Rgb; flat: number } {
  const idx: number[] = [];
  for (let y = Math.max(0, b.y1 - ring); y < Math.min(h, b.y2 + ring); y++)
    for (let x = Math.max(0, b.x1 - ring); x < Math.min(w, b.x2 + ring); x++)
      if (!(x >= b.x1 && x < b.x2 && y >= b.y1 && y < b.y2) && !inAny(x, y, ignore)) idx.push((y * w + x) * 4);
  return surface(px, idx, tol);
}

/** Median colour of the pixels at `idx` (RGBA offsets), and the share of them within `tol` of it. */
function surface(px: Pixels, idx: number[], tol: number): { bg: Rgb; flat: number } {
  const bg = medianRgb(px, idx);
  return { bg, flat: idx.filter((i) => dist(px, i, bg) <= tol).length / (idx.length || 1) };
}

/**
 * The distance from the surface above which an ink pixel is "strong" (the weaker ones are anti-aliasing and glow): 40% of the
 * 90th-percentile distance `ds`, not of the maximum: a few near-black outline or art pixels in the box otherwise set the bar so
 * high that pink lettering counts as "glow" and the English came out black.
 */
const strongBar = (ds: number[]) => 0.4 * (ds.slice().sort((a, b) => a - b)[Math.floor((ds.length - 1) * 0.9)] ?? 0);

/** Most frequent colour (32-level buckets) among the strong ink pixels `idx` (see `strongBar`), as its median. Lettering is a
 * fill plus a thinner stroke or decoration: "most distinct from the surface" picked the dark stroke and black tick marks of pink
 * lettering. */
function commonColor(px: Pixels, idx: number[], bg: Rgb): Rgb | null {
  const bar = strongBar(idx.map((i) => dist(px, i, bg)));
  const buckets = new Map<number, number[]>();
  for (const i of idx) {
    if (dist(px, i, bg) < bar) continue;
    const k = ((px[i]! >> 5) << 6) | ((px[i + 1]! >> 5) << 3) | (px[i + 2]! >> 5);
    (buckets.get(k) ?? buckets.set(k, []).get(k)!).push(i);
  }
  let best: number[] = [];
  for (const v of buckets.values()) if (v.length > best.length) best = v;
  if (!best.length) return null;
  return medianRgb(px, best);
}

/** Text colour in `b` without erasing, for text cleanBox can't erase: the common strong colour among pixels unlike
 * the surface `bg`. Null if no ink. */
export function inkOf(px: Pixels, w: number, h: number, b: Box, bg: Rgb, tol = INK): Rgb | null {
  const idx: number[] = [];
  for (let y = Math.max(0, b.y1); y < Math.min(h, b.y2); y++)
    for (let x = Math.max(0, b.x1); x < Math.min(w, b.x2); x++) {
      const i = (y * w + x) * 4;
      if (dist(px, i, bg) > tol) idx.push(i);
    }
  return commonColor(px, idx, bg);
}

/**
 * Colour of the lettering's face among the strong ink pixels `ps` (indices into a w × h grid, `at(p)` the RGBA offset of
 * grid pixel p). Normally the commonest strong colour (`commonColor`). Lettering that is thin strokes inside a halo
 * wider than they are (black lettering in a 5 px white halo) has the halo as its commonest colour, and the English came
 * out in the halo's colour. A halo is the outermost layer of the ink and the strokes lie inside it, so a substantial
 * strong colour far from the commonest, thin, and on average 2 px deeper than it is the face. Depth is measured from
 * outside the ink grown by 3 px (blur leaves surface-coloured pixels between a stroke and its halo). Never the face: a
 * colour shallower than the commonest (the antialiasing round plain lettering, the outline of lettering whose face is
 * the commonest colour) or a solid patch of art (not thin).
 */
function faceColor(px: Pixels, w: number, h: number, ps: number[], at: (p: number) => number, bg: Rgb, thin = true): Rgb | null {
  const offsets = ps.map(at), common = commonColor(px, offsets, bg);
  if (!common) return null;
  const set = new Uint8Array(w * h);
  for (const p of ps) set[p] = 1;
  const inside = distance(dilate({ x: 0, y: 0, w, h, m: set }, 3).m, w, h, 0);
  const bar = strongBar(offsets.map((i) => dist(px, i, bg)));
  // 64-level buckets: blurred strokes spread over several 32-level ones
  const bucket = (i: number) => ((px[i]! >> 6) << 4) | ((px[i + 1]! >> 6) << 2) | (px[i + 2]! >> 6);
  const groups = new Map<number, number[]>();
  for (const [k, i] of offsets.entries()) {
    if (dist(px, i, bg) < bar) continue;
    (groups.get(bucket(i)) ?? groups.set(bucket(i), []).get(bucket(i))!).push(ps[k]!);
  }
  const mainKey = ((common[0] >> 6) << 4) | ((common[1] >> 6) << 2) | (common[2] >> 6);
  const mean = (g: number[]) => g.reduce((s, p) => s + inside[p]!, 0) / g.length;
  const main = groups.get(mainKey);
  if (!main) return common;
  let face = common, deepest = mean(main) + 2;
  for (const [key, group] of groups) {
    if (key === mainKey || group.length < offsets.length * 0.08 || mean(group) < deepest) continue;
    const c = medianRgb(px, group.map(at));
    if (Math.abs(c[0] - common[0]) + Math.abs(c[1] - common[1]) + Math.abs(c[2] - common[2]) <= 150) continue;
    // a halo is lighter than the surface when the strokes are darker than it, or the reverse: the surface lies between
    if ((c[0] + c[1] + c[2] - (bg[0] + bg[1] + bg[2])) * (common[0] + common[1] + common[2] - (bg[0] + bg[1] + bg[2])) >= 0) continue;
    // a solid patch of art (a black block inside a larger white component, say) is no halo: a halo's group is thin. Never fired on
    // the 50-page suite; kept for that patch, which would otherwise become the face.
    const own = new Uint8Array(w * h);
    for (const p of group) own[p] = 1;
    const thick = distance(own, w, h, 0);
    if (group.filter((p) => thick[p]! > 6).length > group.length * 0.1) continue;
    face = c; deepest = mean(group);
  }
  if (face !== common || !thin) return face;
  // Thin strokes never reach full coverage: antialiasing leaves a ramp from the surface toward the pen, and the commonest
  // colour is only part-way along it. The pen is the extreme end of that ramp: among pixels on the surface→commonest axis
  // (a coloured fill's own antialiasing lies on it, an outline of another colour does not) and at least as deep inside the
  // ink as the commonest colour (the pen is the stroke's core; a darker rim or outline round a face is shallower), the
  // strongest few. Flat lettering has no pixels well beyond its own colour, so it keeps the commonest colour.
  const axis: Rgb = [common[0] - bg[0], common[1] - bg[1], common[2] - bg[2]], n2 = axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2];
  if (!n2) return common;
  const ramp: [number, number][] = [], core = mean(main);
  for (const [k, i] of offsets.entries()) {
    if (inside[ps[k]!]! < core) continue;
    const d = [px[i]! - bg[0], px[i + 1]! - bg[1], px[i + 2]! - bg[2]], t = (d[0]! * axis[0] + d[1]! * axis[1] + d[2]! * axis[2]) / n2;
    if (t >= 0.5 && Math.hypot(d[0]! - t * axis[0], d[1]! - t * axis[1], d[2]! - t * axis[2]) <= 40) ramp.push([t, i]);
  }
  ramp.sort((a, b) => b[0] - a[0]);
  const end = ramp.slice(0, Math.max(3, Math.ceil(ramp.length * 0.05)));
  if (end.length < 3 || end[end.length >> 1]![0] < 1.25) return common;
  const pen = medianRgb(px, end.map(([, i]) => i));
  // a low-contrast colour's own jpeg noise stretches 25% along a short axis: the pen must also be clearly another colour
  return Math.abs(pen[0] - common[0]) + Math.abs(pen[1] - common[1]) + Math.abs(pen[2] - common[2]) >= 150 ? pen : common;
}

/**
 * Trace the lettering inside `b` on the surface `bg` without painting anything. Returns the ink colour, `lineH`
 * (median height of the text's ink rows ≈ glyph height) and the glyph `mask`, or null if there's no ink or most of
 * `b` isn't `bg`.
 * Candidates are traced in `b` grown by `margin`: a component reaching that outer edge is an outline or art and stays;
 * one leaving `b` on two opposite sides is a small bubble's whole outline (it fits inside the margin; a glyph crosses at
 * most one side of a box that is merely offset); the rest is lettering if it touches `b`, even where it pokes out of
 * `b` (detector boxes sat ~20 px off the glyphs of a 26k px page: "BIEN" counted as outline and stayed).
 * Two candidate masks: pixels far from `bg`, then pixels close to the found ink colour, for the part of a bubble drawn
 * over a panel edge (grey behind "TE?" of "¿LO VISTE?": the grey reached the panel border, so its glyphs stayed).
 */
export function glyphMask(px: Pixels, w: number, h: number, b: Box, bg: Rgb, ignore: Box[] = [], tol = INK, margin = 24): Traced | null {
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
  // The components of candidate mask `m` that are glyphs, per the rules above, as a new mask; everything else is left out.
  // `within`: only components lying inside the text box (±4 px) — the ink-colour pass matches the black bubble
  // outline too, whose anti-aliased stroke breaks into fragments that never reach the outer edge.
  // 5×5 neighbourhood: bridges the 1 px gaps JPEG leaves in thin outline strokes, whose loose fragments otherwise
  // passed for glyphs and were cut out of the outline.
  const glyphs = (m: Uint8Array, within = false) => {
    const kept: number[][] = [], rest: number[][] = [];
    let gx1 = bw, gy1 = bh, gx2 = -1, gy2 = -1;
    for (const comp of components(m, bw, bh, 2).comps) {
      const c = extent(comp, bw);
      if (c.x1 === 0 || c.y1 === 0 || c.x2 === bw - 1 || c.y2 === bh - 1) continue; // reaches the outer edge: an outline or art
      if (!comp.some((p) => { const x = p % bw, y = (p / bw) | 0; return x >= lx && x < rx && y >= ly && y < ry; })) { rest.push(comp); continue; }
      if ((c.x1 < lx && c.x2 >= rx) || (c.y1 < ly && c.y2 >= ry) || (within && (c.x1 < lx - 4 || c.x2 >= rx + 4 || c.y1 < ly - 4 || c.y2 >= ry + 4))) continue;
      kept.push(comp);
      gx1 = Math.min(gx1, c.x1); gx2 = Math.max(gx2, c.x2); gy1 = Math.min(gy1, c.y1); gy2 = Math.max(gy2, c.y2);
    }
    // dots and accents float free of their letters ("¡¿" above the box): small compact leftovers near the glyphs go
    // too; hatching strokes and outline fragments are thin and elongated, and stay
    for (const comp of rest) {
      const c = extent(comp, bw), cw = c.x2 - c.x1 + 1, ch = c.y2 - c.y1 + 1;
      const dot = cw <= 10 && ch <= 10 && Math.max(cw, ch) <= 2.5 * Math.min(cw, ch) && comp.length >= cw * ch * 0.4;
      if (gx2 >= 0 && dot && c.x2 >= gx1 - 12 && c.x1 <= gx2 + 12 && c.y2 >= gy1 - 12 && c.y1 <= gy2 + 12) kept.push(comp);
    }
    const out = new Uint8Array(m.length);
    for (const comp of kept) for (const p of comp) out[p] = 1;
    return out;
  };
  const cand = candidates((i) => dist(px, i, bg) > tol);
  const ds: number[] = [];
  for (let y = ly; y < ry; y++) for (let x = lx; x < rx; x++) if (cand[y * bw + x]) ds.push(dist(px, at(y * bw + x), bg));
  // The bar here is 40% of the strongest ink, not `strongBar`'s 90th percentile: for black lettering in a white halo over speed
  // lines the percentile bar fell so low that the halo counted as strong and the box read 0.5 to 0.85 mostly ink on ja-b1
  // p104/p120 (measured), which lost their erase; with the maximum both pass the gate as they did before phase 3.
  const bar = 0.4 * ds.reduce((m, d) => Math.max(m, d), 0), inner = ds.filter((d) => d >= bar).length;
  // glyphs are a minority of their padded box; mostly strong "ink" means `bg` came from outside a differently coloured
  // panel (a dark game-UI box on a pink gradient: nothing was erased and the English was drawn over the original).
  // Strong only: the pale glow around pink lettering filled 55% of its bubble.
  if (inner > (rx - lx) * (ry - ly) * 0.5) return null;
  const ink = glyphs(cand);
  const strong: number[] = [];
  for (let p = 0; p < ink.length; p++) if (ink[p]) strong.push(p);
  const inkC = faceColor(px, bw, bh, strong, at, bg, false);
  // ink barely unlike the surface: the real glyphs joined an outline or panel through their glow and were kept, only
  // the glow would be erased (pink streaks under near-white English)
  if (!inkC || Math.abs(inkC[0] - bg[0]) + Math.abs(inkC[1] - bg[1]) + Math.abs(inkC[2] - bg[2]) < 2 * tol) return null;
  // second pass: the pen colour itself, wherever the surface behind it changes. The pen, not the commonest colour: thin
  // lettering's commonest colour is mid-gray antialiasing, and pixels near it include a faint gray bubble outline, whose
  // fragments inside the box were then erased as "lettering" and grown into the outline and the art beyond it.
  const pen = faceColor(px, bw, bh, strong, at, bg) ?? inkC;
  const more = glyphs(candidates((i) => dist(px, i, pen) <= tol && dist(px, i, bg) > tol), true);
  for (let p = 0; p < ink.length; p++) if (more[p]) ink[p] = 1;
  return { ink: pen, base: inkC, lineH: lineHeight(ink, bw, bh, iy2 - iy1), mask: { x: x1, y: y1, w: bw, h: bh, m: ink } };
}

/**
 * Whether pixels of `b` outside `g.mask` (grown 2 px) are clearly more extreme than the traced ink, on its side of `ref`:
 * black strokes left over by a "grey" ink mean the trace latched onto the wrong structure. Art darker than real black
 * ink cannot exist, so correct traces of black or white lettering are never flagged. Judged by the commonest ink colour
 * (`base`), not the pen: the decision to retrace must not depend on how the English will be coloured.
 */
function leavesExtremes(px: Pixels, w: number, h: number, b: Box, g: Traced, ref: Rgb, ignore: Box[], tol = INK): boolean {
  const base = g.base ?? g.ink, covered = dilate(g.mask, 2), dark = luma(...base) < luma(...ref), ink = luma(...base);
  let n = 0;
  for (let y = Math.max(0, b.y1); y < Math.min(h, b.y2); y++)
    for (let x = Math.max(0, b.x1); x < Math.min(w, b.x2); x++) {
      const cx = x - covered.x, cy = y - covered.y;
      if (cx >= 0 && cy >= 0 && cx < covered.w && cy < covered.h && covered.m[cy * covered.w + cx]) continue;
      const i = (y * w + x) * 4, l = luma(px[i]!, px[i + 1]!, px[i + 2]!);
      if ((dark ? l < ink - tol : l > ink + tol) && !inAny(x, y, ignore)) n++;
    }
  return n >= Math.max(24, 0.02 * (b.x2 - b.x1) * (b.y2 - b.y1));
}

/**
 * Lettering with a halo over textured art: the ring around the box is a mix of tones, not a surface, and tracing against
 * its median ties the dark face, its light halo and any dark art touching the halo into one blob that is dropped as art
 * (no mask), or leaves only the halo's fragments read as an ink of the wrong colour. The halo is a surface of its own
 * around the face, so trace against the box's lightest (then darkest) tone instead, and take the halo (pixels of that
 * tone within a few px of the face) with it. `first` is the ordinary trace against `ring`: kept unless it is missing or
 * leaves clearly more extreme pixels untraced, so lettering that already traces cleanly is unchanged.
 */
export function haloedGlyphs(px: Pixels, w: number, h: number, b: Box, ring: Rgb, ignore: Box[], first: Traced | null, tol = INK): Traced | null {
  if (first && !leavesExtremes(px, w, h, b, first, ring, ignore, tol)) return first;
  const idx: number[] = [];
  for (let y = Math.max(0, b.y1); y < Math.min(h, b.y2); y++)
    for (let x = Math.max(0, b.x1); x < Math.min(w, b.x2); x++) if (!inAny(x, y, ignore)) idx.push((y * w + x) * 4);
  idx.sort((p, q) => luma(px[p]!, px[p + 1]!, px[p + 2]!) - luma(px[q]!, px[q + 1]!, px[q + 2]!));
  const part = (a: number[]) => medianRgb(px, a), k = Math.floor(idx.length * 0.15);
  if (!k) return first;
  for (const tone of [part(idx.slice(-k)), part(idx.slice(0, k))]) {
    if (Math.abs(tone[0] - ring[0]) + Math.abs(tone[1] - ring[1]) + Math.abs(tone[2] - ring[2]) <= 20) continue; // the ring already is that tone
    const g = glyphMask(px, w, h, b, tone, ignore, tol);
    if (!g || leavesExtremes(px, w, h, b, g, tone, ignore, tol)) continue;
    // the halo: pixels of the tone that touch the face, up to about two stroke widths deep (a halo is a ring about a
    // stroke wide; stroke width = 2 × area / perimeter of the traced face, scale-free and unaffected by the column layout)
    let m = g.mask, area = 0, edge = 0;
    for (let p = 0; p < m.m.length; p++) {
      if (!m.m[p]) continue;
      area++;
      const x = p % m.w;
      if (!m.m[p - 1] || !m.m[p + 1] || x === 0 || x === m.w - 1 || !m.m[p - m.w] || !m.m[p + m.w]) edge++;
    }
    const steps = Math.min(8, Math.max(3, Math.round((4 * area) / (edge || 1))));
    for (let step = 0; step < steps; step++) {
      const grown = dilate(m, 1), next = grown.m.slice();
      for (let p = 0; p < next.length; p++) if (next[p] && !m.m[p] && dist(px, ((m.y + ((p / m.w) | 0)) * w + m.x + (p % m.w)) * 4, tone) > tol) next[p] = 0;
      m = { ...m, m: next };
    }
    return { ...g, mask: m };
  }
  return first;
}

/**
 * Lettering drawn as a plain face inside a thick contrasting outline (white letters in a black outline, or the reverse) over
 * busy art, where there is no surface to compare with: the faces are the connected pieces of the light (or dark) tone, not
 * touching the box's edge, a few px thick (hairlines and big areas are art), whose surround 2-4 px out is the opposite tone
 * (the outline; art lines and panes have no such ring). Returns the faces plus their outline (the opposite tone within the
 * outline's own measured thickness), or null when fewer than a handful of face pixels qualify. Tried for both polarities;
 * the larger wins.
 */
export function outlinedLetters(px: Pixels, w: number, h: number, b: Box, ignore: Box[] = []): Traced | null {
  const x1 = Math.max(0, b.x1 - 6), y1 = Math.max(0, b.y1 - 6), x2 = Math.min(w, b.x2 + 6), y2 = Math.min(h, b.y2 + 6), bw = x2 - x1, bh = y2 - y1;
  const lum = new Uint8Array(bw * bh);
  for (let p = 0; p < lum.length; p++) { const i = ((y1 + ((p / bw) | 0)) * w + x1 + (p % bw)) * 4; lum[p] = luma(px[i]!, px[i + 1]!, px[i + 2]!); }
  const shortSide = Math.min(b.x2 - b.x1, b.y2 - b.y1);
  let best: { faces: Uint8Array; halo: Uint8Array; n: number; light: boolean } | null = null;
  for (const light of [true, false]) {
    const face = (v: number) => (light ? v > 170 : v < 85), ring = (v: number) => (light ? v < 85 : v > 170);
    const on = lum.map((v) => +face(v)), { label, comps } = components(on, bw, bh, 1, true), faces = new Uint8Array(bw * bh);
    let total = 0;
    for (const [k, comp] of comps.entries()) {
      const c = extent(comp, bw);
      let edge = 0;
      for (const p of comp) { const x = p % bw; if (!x || x === bw - 1 || p < bw || p >= on.length - bw || !on[p - 1] || !on[p + 1] || !on[p - bw] || !on[p + bw]) edge++; }
      // stroke width of the piece: twice area over perimeter
      const stroke = (2 * comp.length) / Math.max(1, edge);
      if (c.x1 === 0 || c.y1 === 0 || c.x2 === bw - 1 || c.y2 === bh - 1 || stroke < 2.5 || stroke > 0.3 * shortSide || comp.length < 12) continue;
      let dark = 0, seen = 0;
      for (let y = Math.max(0, c.y1 - 4); y <= Math.min(bh - 1, c.y2 + 4); y++)
        for (let x = Math.max(0, c.x1 - 4); x <= Math.min(bw - 1, c.x2 + 4); x++) {
          const p = y * bw + x;
          if (label[p] === k + 1) continue;
          // Chebyshev distance 2..4 from the piece: its own outline, not the antialiasing next to it
          let d = 5;
          for (let r = 1; r <= 4 && d === 5; r++) for (let dy = -r; dy <= r && d === 5; dy++) for (let dx = -r; dx <= r; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
            const nx = x + dx, ny = y + dy;
            if (nx >= 0 && ny >= 0 && nx < bw && ny < bh && label[ny * bw + nx] === k + 1) { d = r; break; }
          }
          if (d < 2 || d > 4) continue;
          seen++;
          if (ring(lum[p]!)) dark++;
        }
      if (seen && dark >= 0.75 * seen) { for (const p of comp) faces[p] = 1; total += comp.length; }
    }
    if (total >= 24 && (!best || total > best.n)) best = { faces, halo: new Uint8Array(0), n: total, light };
  }
  if (!best) return null;
  const { faces, light } = best, ring = (v: number) => (light ? v < 140 : v > 115);
  // the outline's thickness: how far the opposite tone runs out from the faces' edge (runs that end within 12 px; a run into a
  // black band of the art never ends)
  const runs: number[] = [];
  for (let p = 0; p < faces.length; p++) {
    if (!faces[p]) continue;
    const x = p % bw, y = (p - x) / bw;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= bw || ny >= bh || faces[ny * bw + nx]) continue;
      let r = 0;
      while (r < 12) { const qx = x + dx * (r + 1), qy = y + dy * (r + 1); if (qx < 0 || qy < 0 || qx >= bw || qy >= bh || !ring(lum[qy * bw + qx]!)) break; r++; }
      if (r < 12) runs.push(r);
    }
  }
  const thick = Math.max(2, median(runs));
  const mask = new Uint8Array(bw * bh);
  let s: Mask = { x: x1, y: y1, w: bw, h: bh, m: faces };
  mask.set(faces);
  for (let step = 0; step < thick + 1; step++) {
    const grown = dilate(s, 1).m;
    for (let p = 0; p < grown.length; p++) if (grown[p] && !s.m[p] && !ring(lum[p]!)) grown[p] = 0;
    s = { ...s, m: grown };
  }
  for (let p = 0; p < mask.length; p++) if (s.m[p] && !inAny(x1 + (p % bw), y1 + ((p / bw) | 0), ignore)) mask[p] = 1;
  const at = (p: number) => ((y1 + ((p / bw) | 0)) * w + x1 + (p % bw)) * 4, idx: number[] = [];
  for (let p = 0; p < faces.length; p++) if (faces[p]) idx.push(at(p));
  const ink = medianRgb(px, idx);
  return { ink, lineH: lineHeight(faces, bw, bh, b.y2 - b.y1), mask: { x: x1, y: y1, w: bw, h: bh, m: mask }, faces: { x: x1, y: y1, w: bw, h: bh, m: faces } };
}

/** Line height from per-row ink counts: each run of rows holding at least `floor` ink is one text line (runs under 3 rows are
 * specks). 0 if none. */
function lineHeightOf(rowInk: number[], floor: number): number {
  const runs: number[] = [];
  let run = 0;
  for (const n of [...rowInk, 0]) {
    if (n >= floor) run++;
    else { if (run >= 3) runs.push(run); run = 0; }
  }
  return median(runs);
}
/** A row counts as a gap when its ink is under 15% of the busiest row's, not a fixed share of the width: dense chat lines touch
 * (ascenders, descenders, JPEG noise), and with a fixed threshold the whole block read as one giant line. */
const inkFloor = (rowInk: number[]) => Math.max(2, Math.max(0, ...rowInk) * 0.15);

/** Line height from the row projection of a w × h mask (see `lineHeightOf`); `fallback` when no run of rows is a line. */
function lineHeight(m: Uint8Array, w: number, h: number, fallback: number): number {
  const rowInk = new Array<number>(h).fill(0);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rowInk[y]! += m[y * w + x]!;
  return lineHeightOf(rowInk, inkFloor(rowInk)) || fallback;
}

/**
 * Lettering over art, where there's no surface colour to compare with: pixels of `b` (grown 8 px) that differ by more than
 * ΔE 6 from the per-channel median of the window around them. Strokes are thinner than the window, so the
 * median is the art behind them; art edges and lines inside the box come along (the inpainter rebuilds them). Enclosed
 * gaps (counters, the middle of thick strokes) are filled. Null if nothing, or most of the box, differs.
 * `bg`: the surface colour around the box, to pick the lettering's own colour out of the mask.
 */
export function artMask(px: Pixels, w: number, h: number, b: Box, bg: Rgb, ignore: Box[] = []): Traced | null {
  const x1 = Math.max(0, b.x1 - 8), y1 = Math.max(0, b.y1 - 8), x2 = Math.min(w, b.x2 + 8), y2 = Math.min(h, b.y2 + 8), bw = x2 - x1, bh = y2 - y1;
  // Guards the size: a box under 4 px a side is a strip of the page, not a place for lettering, yet three 1 px bars across a 3 px
  // strip dilate into a 27 px mask that passes `n >= 12`, and the strip would be erased. Never fired on the 50-page suite; kept for it.
  if (bw < 4 || bh < 4) return null;
  const r = Math.max(5, Math.min(20, Math.round(Math.min(bw, bh) * 0.3)));
  const rgb = [0, 1, 2].map(() => new Uint8Array(bw * bh));
  // Huang's running median: one 256-bin histogram per row start, slid one column at a time
  for (let c = 0; c < 3; c++) {
    const at = (x: number, y: number) => px[(Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))) * 4 + c]!;
    const half = ((2 * r + 1) ** 2) >> 1;
    for (let y = 0; y < bh; y++) {
      const hist = new Int32Array(256);
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) hist[at(x1 + dx, y1 + y + dy)]!++;
      let m = 0, below = 0;
      for (let x = 0; x < bw; x++) {
        while (below > half) below -= hist[--m]!;
        while (below + hist[m]! <= half) below += hist[m++]!;
        rgb[c]![y * bw + x] = m;
        for (let dy = -r; dy <= r; dy++) {
          const out = at(x1 + x - r, y1 + y + dy), inn = at(x1 + x + r + 1, y1 + y + dy);
          hist[out]!--; if (out < m) below--;
          hist[inn]!++; if (inn < m) below++;
        }
      }
    }
  }
  const cand = new Uint8Array(bw * bh), strong: number[] = [];
  for (let p = 0; p < cand.length; p++) {
    const x = p % bw, y = (p - x) / bw, i = ((y1 + y) * w + x1 + x) * 4;
    if (inAny(x1 + x, y1 + y, ignore)) continue;
    const here = lab([px[i]!, px[i + 1]!, px[i + 2]!]), around = lab([rgb[0]![p]!, rgb[1]![p]!, rgb[2]![p]!]);
    const d = Math.hypot(here[0] - around[0], here[1] - around[1], here[2] - around[2]);
    if (d <= 6) continue;
    cand[p] = 1;
    // the lettering's colour comes from inside its own box: the rectangle's margin holds bubble outline and neighbouring art
    if (d >= 15 && x1 + x >= b.x1 && x1 + x < b.x2 && y1 + y >= b.y1 && y1 + y < b.y2) strong.push(p);
  }
  // Enclosed gaps (letter counters, the middle of thick strokes) join the mask only when small: an outline or hatching
  // that closes a whole balloon must not turn its interior, and the outline with it, into "lettering".
  const m = dilate({ x: x1, y: y1, w: bw, h: bh, m: cand }, 1).m, maxHole = Math.max(150, bw * bh * 0.02), outer = exterior(m, bw, bh);
  for (const hole of components(m.map((v, p) => +(!v && !outer[p])), bw, bh, 1, true).comps) if (hole.length <= maxHole) for (const q of hole) m[q] = 1;
  const n = m.reduce((a, v) => a + v, 0);
  const ink = faceColor(px, bw, bh, strong, (p) => ((y1 + ((p / bw) | 0)) * w + x1 + (p % bw)) * 4, bg);
  if (!ink || n < 12 || n > bw * bh * 0.7) return null;
  return { ink, lineH: lineHeight(m, bw, bh, b.y2 - b.y1), mask: { x: x1, y: y1, w: bw, h: bh, m } };
}

/** `s` grown by `r` px in every direction (square element), within its own rectangle. */
export function dilate(s: Mask, r: number): Mask {
  const { w, h } = s, t = new Uint8Array(w * h), m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (s.m[y * w + x]) for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) t[y * w + k] = 1;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (t[y * w + x]) for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) m[k * w + x] = 1;
  return { ...s, m };
}

/** Tight image rectangle of the set pixels of `s`, or null if there are none. */
export function bounds(s: Mask): Box | null {
  let x1 = s.w, y1 = s.h, x2 = -1, y2 = -1;
  for (let p = 0; p < s.m.length; p++)
    if (s.m[p]) { const x = p % s.w, y = (p - x) / s.w; x1 = Math.min(x1, x); x2 = Math.max(x2, x); y1 = Math.min(y1, y); y2 = Math.max(y2, y); }
  return x2 < 0 ? null : { x1: s.x + x1, y1: s.y + y1, x2: s.x + x2 + 1, y2: s.y + y2 + 1 };
}

/** `s` without the pixels inside `ignore` (watermark stamps are never painted); `s` itself when none of them overlaps. */
export function exclude(s: Mask, ignore: Box[]): Mask {
  if (!ignore.some((g) => g.x1 < s.x + s.w && g.x2 > s.x && g.y1 < s.y + s.h && g.y2 > s.y)) return s;
  return { ...s, m: s.m.map((v, p) => (v && !inAny(s.x + (p % s.w), s.y + ((p / s.w) | 0), ignore) ? 1 : 0)) };
}

/** The union of `a` and `b`, on the rectangle holding both. */
export function unite(a: Mask, b: Mask): Mask {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), w = Math.max(a.x + a.w, b.x + b.w) - x, h = Math.max(a.y + a.h, b.y + b.h) - y, m = new Uint8Array(w * h);
  for (const s of [a, b]) for (let p = 0; p < s.m.length; p++) if (s.m[p]) m[(s.y + ((p / s.w) | 0) - y) * w + s.x + (p % s.w) - x] = 1;
  return { x, y, w, h, m };
}

/**
 * Furigana in `boxes` (OCR's ruby columns beside the lettering): the pixels inside a box on the pen's side of the
 * surface `bg` (`pen` darker or lighter than it), plus up to 2 px of their own halo (pixels as far off the surface on the
 * other side). Only the box's ink is taken, never art beyond it. Null if none.
 */
export function rubyInk(px: Pixels, w: number, h: number, boxes: Box[], bg: Rgb, pen: Rgb, ignore: Box[] = [], tol = INK): Mask | null {
  if (!boxes.length) return null;
  const x = Math.max(0, Math.min(...boxes.map((b) => b.x1)) - 2), y = Math.max(0, Math.min(...boxes.map((b) => b.y1)) - 2);
  const mw = Math.min(w, Math.max(...boxes.map((b) => b.x2)) + 2) - x, mh = Math.min(h, Math.max(...boxes.map((b) => b.y2)) + 2) - y;
  if (mw <= 0 || mh <= 0) return null;
  const lbg = luma(...bg), dark = luma(...pen) < lbg, m = new Uint8Array(mw * mh), at = (p: number) => ((y + ((p / mw) | 0)) * w + x + (p % mw)) * 4;
  const side = (p: number) => { const i = at(p); return dist(px, i, bg) > tol ? (luma(px[i]!, px[i + 1]!, px[i + 2]!) < lbg) === dark ? 1 : -1 : 0; };
  const inBox = (p: number, r: number) => { const gx = x + (p % mw), gy = y + ((p / mw) | 0); return !inAny(gx, gy, ignore) && boxes.some((b) => gx >= b.x1 - r && gx < b.x2 + r && gy >= b.y1 - r && gy < b.y2 + r); };
  for (let p = 0; p < m.length; p++) if (inBox(p, 0) && side(p) === 1) m[p] = 1;
  if (!m.includes(1)) return null;
  let s: Mask = { x, y, w: mw, h: mh, m };
  for (let step = 0; step < 2; step++) {
    const grown = dilate(s, 1).m;
    for (let p = 0; p < grown.length; p++) if (grown[p] && !s.m[p] && !(inBox(p, 2) && side(p) === -1)) grown[p] = 0;
    s = { ...s, m: grown };
  }
  return s;
}

/** Paint the set pixels of `s` with `c`. */
export function paint(px: Pixels, w: number, s: Mask, c: Rgb) {
  for (let p = 0; p < s.m.length; p++) {
    if (!s.m[p]) continue;
    const i = ((s.y + ((p / s.w) | 0)) * w + s.x + (p % s.w)) * 4;
    px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2];
  }
}

const linear = Float64Array.from({ length: 256 }, (_, i) => i / 255 <= 0.04045 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4);
function lab(c: Rgb): Rgb {
  const r = linear[c[0]]!, g = linear[c[1]]!, b = linear[c[2]]!;
  const f = (v: number) => v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116;
  const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
  const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
  const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/**
 * How far a surface model (a constant colour, or the quadratic plane of `smoothSurface`) may be from the pixels it stands in for:
 * ΔE76 p95 ≤ `SURFACE_P95` and p99 ≤ `SURFACE_P99`; a line, texture, gradient the model does not follow or an art edge shows as a
 * tail. It was 2/4 for the constant and 2.5/5 for the plane, two answers to one question.
 * Measured on the 50 suite pages (errors rounded to 0.25): of 529 constant-colour tests 431 passed 2/4 and 439 pass 2.5/5, so the
 * merge changed about 8 (1.5%), in bubbles of es-strip es-120/121 and korean-116 (a whole-interior fill instead of a ring fill;
 * korean-116 p3 got more room, 33 to 39.5 px), all judged equal or better from the crops. There is no gap in the data to put a
 * cut-off in: passes reach p95 2.5 and p99 5.0 (one test each) and the nearest fails are p95 2.75 and p99 5.25, within 10% of a
 * test on each side. It is a convention, not a separator: ΔE76 2.3 is the usual just-noticeable difference, and 2.5/5 is the budget
 * the plane already shipped with. Held out: every page but ja-fix.
 */
const SURFACE_P95 = 2.5, SURFACE_P99 = 5;
/** Do the errors `es` (ΔE76) of a surface model stay within the surface budget? False when there are none. */
function withinBudget(es: number[]): boolean {
  es.sort((a, b) => a - b);
  return es[Math.floor(es.length * 0.95)]! <= SURFACE_P95 && es[Math.floor(es.length * 0.99)]! <= SURFACE_P99;
}

/** Constant fill needs distributed evidence, not just a majority colour: the samples (`idx`, RGBA offsets in a `w`-wide image, taken
 * round or inside the box `b`) must agree with their median, and so must the median of each 3×3 tile of `b` holding samples; gradients
 * and translucent art go to inpainting. Three guards on the evidence, none of which fired on the 50-page suite (kept for the cases
 * below): at least 32 samples (one surviving white ring pixel over texture is not a surface), in at least two tiles of 4 or more
 * (64 white samples in one tile say nothing of the rest of the mask, which may cross shading), and every such tile's median within
 * `SURFACE_P95` of the global one (996 white samples and 4 black ones that are another tile's whole evidence pass the global
 * percentiles). */
function flatSurface(px: Pixels, w: number, idx: number[], b: Box): Rgb | null {
  if (idx.length < 32) return null;
  const color = medianRgb(px, idx), base = lab(color), off = (c: Rgb) => delta(lab(c), base);
  const errors: number[] = [], tiles = Array.from({ length: 9 }, () => [] as number[]);
  for (const i of idx) {
    errors.push(off([px[i]!, px[i + 1]!, px[i + 2]!]));
    const p = i / 4, tx = Math.min(2, Math.max(0, Math.floor(((p % w) - b.x1) * 3 / Math.max(1, b.x2 - b.x1)))), ty = Math.min(2, Math.max(0, Math.floor((Math.floor(p / w) - b.y1) * 3 / Math.max(1, b.y2 - b.y1))));
    tiles[ty * 3 + tx]!.push(i);
  }
  const occupied = tiles.filter((t) => t.length >= 4);
  return occupied.length >= 2 && withinBudget(errors) && !occupied.some((t) => off(medianRgb(px, t)) > SURFACE_P95) ? color : null;
}

/** Smooth RGB surface in mask-local normalised (u, v): coefficients of 1, u, v, uv, u², v² per channel. */
export type Plane = Rgb[];
const basis = (u: number, v: number) => [1, u, v, u * v, u * u, v * v];
const evalSurface = (plane: Plane, u: number, v: number): Rgb => {
  const f = basis(u, v), out: Rgb = [0, 0, 0];
  for (let c = 0; c < 3; c++) out[c] = Math.max(0, Math.min(255, Math.round(f.reduce((a, x, k) => a + x * plane[k]![c]!, 0))));
  return out;
};

/**
 * Smooth background behind a glyph mask: a quadratic RGB surface fitted to the unmasked pixels within 9 px (the 3 px
 * next to the mask, where lettering glow sits, and near-black outline pixels are not samples). Alternate pixels are held
 * out, and the fit may trim at most a fifth of its training samples but never a held-out one: in every occupied 3×3
 * tile of the mask the held-out ΔE76 must stay p95 ≤ 2.5 and p99 ≤ 5, so lines, texture and art edges fail and go to the
 * inpainter. `ignore` pixels (watermarks) are skipped.
 */
export function smoothSurface(px: Pixels, w: number, s: Mask, ignore: Box[]): Plane | null {
  const inner = dilate(s, 3).m, around = dilate(s, 9).m, K = 6, n = s.w * s.h;
  // outlines and panel lines (near-black, plus their antialiasing) bound the surface: pixels beyond them belong to other art
  const dark = new Uint8Array(n);
  for (let p = 0; p < n; p++) { const i = ((s.y + Math.floor(p / s.w)) * w + s.x + (p % s.w)) * 4; dark[p] = +(px[i]! + px[i + 1]! + px[i + 2]! < 150); }
  const wall = dilate({ ...s, m: dark }, 2).m;
  // the connected part of the ring that touches the mask's neighbourhood
  const ok = new Uint8Array(n), seed = dilate(s, 4).m;
  for (let p = 0; p < n; p++) ok[p] = +(around[p]! && !inner[p] && !wall[p] && !inAny(s.x + (p % s.w), s.y + Math.floor(p / s.w), ignore));
  const reach = connected(ok, s.w, s.h, seed);
  const samples: { u: number; v: number; color: Rgb; tile: number }[] = [], train: number[] = [], held: number[] = [];
  for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) {
    if (!reach[y * s.w + x]) continue;
    const i = ((s.y + y) * w + s.x + x) * 4;
    const tile = Math.min(2, Math.floor(y * 3 / s.h)) * 3 + Math.min(2, Math.floor(x * 3 / s.w));
    ((x + y) % 2 ? train : held).push(samples.length);
    samples.push({ u: x / s.w, v: y / s.h, color: [px[i]!, px[i + 1]!, px[i + 2]!], tile });
  }
  // Guards the evidence: a surface fitted to fewer than 64 training and 64 held-out pixels (a ring left by `ignore` boxes, a
  // mask at the page edge) can pass the tile test on a few patches while the parts it never sampled cover different art. Never
  // fired on the 50-page suite; kept for those patches.
  if (train.length < 64 || held.length < 64) return null;
  const fit = (indices: number[]): Plane | null => {
    const a = Array.from({ length: K }, () => new Float64Array(K + 3));
    for (const i of indices) {
      const q = samples[i]!, f = basis(q.u, q.v);
      for (let r = 0; r < K; r++) {
        for (let c = 0; c < K; c++) a[r]![c]! += f[r]! * f[c]!;
        for (let c = 0; c < 3; c++) a[r]![K + c]! += f[r]! * q.color[c]!;
      }
    }
    for (let col = 0; col < K; col++) {
      let pivot = col;
      for (let r = col + 1; r < K; r++) if (Math.abs(a[r]![col]!) > Math.abs(a[pivot]![col]!)) pivot = r;
      [a[col], a[pivot]] = [a[pivot]!, a[col]!];
      const d = a[col]![col]!;
      if (Math.abs(d) < 1e-9) return null;
      for (let k = col; k < K + 3; k++) a[col]![k]! /= d;
      for (let r = 0; r < K; r++) {
        if (r === col) continue;
        const f = a[r]![col]!;
        for (let k = col; k < K + 3; k++) a[r]![k]! -= f * a[col]![k]!;
      }
    }
    return a.map((row) => [row[K]!, row[K + 1]!, row[K + 2]!] as Rgb);
  };
  const error = (plane: Plane, i: number) => delta(lab(evalSurface(plane, samples[i]!.u, samples[i]!.v)), lab(samples[i]!.color));
  let plane = fit(train);
  if (!plane) return null;
  const ranked = train.map((i) => ({ i, e: error(plane!, i) })).sort((a, b) => a.e - b.e);
  plane = fit(ranked.slice(0, Math.ceil(ranked.length * 0.8)).map((q) => q.i));
  if (!plane) return null;
  const tiles = Array.from({ length: 9 }, () => [] as number[]);
  for (const i of held) tiles[samples[i]!.tile]!.push(error(plane, i));
  const occupied = tiles.filter((t) => t.length >= 8);
  if (occupied.length < 4) return null;
  for (const es of occupied) if (!withinBudget(es)) return null;
  return plane;
}

export function paintPlane(px: Pixels, w: number, s: Mask, plane: Plane) {
  for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) {
    if (!s.m[y * s.w + x]) continue;
    const i = ((s.y + y) * w + s.x + x) * 4, c = evalSurface(plane, x / s.w, y / s.h);
    px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2];
  }
}

/** Flat surface colour in the 4 px ring around `s` (minus `ignore`), or null when spatial samples show structure. */
export function maskRing(px: Pixels, w: number, s: Mask, ignore: Box[] = [], ring = 4): Rgb | null {
  const around = dilate(s, ring).m, idx: number[] = [];
  for (let p = 0; p < around.length; p++) {
    if (!around[p] || s.m[p] || inAny(s.x + (p % s.w), s.y + ((p / s.w) | 0), ignore)) continue;
    idx.push(((s.y + ((p / s.w) | 0)) * w + s.x + (p % s.w)) * 4);
  }
  const b = bounds(s);
  return b ? flatSurface(px, w, idx, b) : null;
}

/** `s` plus the pixels within `HALO` px of it that are within `tol` per channel of the surface colour `c`: the noise and faint
 * halo around lettering on a flat surface, which a plain fill of just the glyphs leaves as ghosts. */
export function soak(px: Pixels, w: number, s: Mask, c: Rgb, tol = PAPER): Mask {
  const m = dilate(s, HALO).m;
  for (let p = 0; p < m.length; p++) {
    if (!m[p] || s.m[p]) continue;
    const i = ((s.y + ((p / s.w) | 0)) * w + s.x + (p % s.w)) * 4;
    if (Math.abs(px[i]! - c[0]) > tol || Math.abs(px[i + 1]! - c[1]) > tol || Math.abs(px[i + 2]! - c[2]) > tol) m[p] = 0;
  }
  for (let p = 0; p < m.length; p++) if (s.m[p]) m[p] = 1;
  return { ...s, m };
}

/** A bounded flat rectangular caption's layout area, never an erase mask. Unbounded paper/art stays unconstrained. */
export function flatCaption(px: Pixels, w: number, h: number, text: Box): Box | null {
  // ponytail: search one text-sized margin; captions with more empty space keep the normal art layout.
  const mx = Math.max(64, (text.x2 - text.x1) / 2), my = Math.max(64, (text.y2 - text.y1) / 2);
  const search = { x1: Math.max(0, Math.floor(text.x1 - mx)), y1: Math.max(0, Math.floor(text.y1 - my)), x2: Math.min(w, Math.ceil(text.x2 + mx)), y2: Math.min(h, Math.ceil(text.y2 + my)) };
  const interior = flatInterior(px, w, h, search, [text], [], PAPER, true);
  return interior ? bounds(interior.mask) : null;
}

/**
 * What separates faint ink from crisp ink on a bubble's paper: the largest channel difference from the paper colour that a
 * gradient, screentone, soft edge or ghost line stays within, and an outline, lettering or line art exceeds. The 70 is the loose
 * flood's tolerance in `flatInterior`, inherited and not tuned; `layoutRoom` reuses it to tell a faint line from a wall.
 * Measured: the ghost line of a panel edge under the balloon (es-strip es-120 p2, the "AH, BUENO" bubble) is 29 off the paper, so
 * 41 under the cut-off. Nearest fail: not measured on the fixtures (no fixture break between 30 and 70 was found, and the lettering
 * and outlines the repair must not cross are far over it); the only value over it that was tried is the synthetic 150 of
 * test/clean.test.ts. No tuning or held-out split of its own: it was set for the flood before this use.
 */
export const SOFT = 70;

/**
 * Unset pixels in a column of the flooded interior that are the flood's own staircase, not a break: `layoutRoom` leaves a run this
 * long or shorter alone. Not measured: the suite was never run with another value, so it has no nearest pass or fail on the
 * fixture pages and no tuning or held-out result. It is the 1 px erosion (`erode(shut, 1)`) the flood leaves round every speck and
 * glyph, which a run of one pixel can only be; test/clean.test.ts pins it (a run of one stays, of two is filled).
 */
const STAIRCASE = 1;

/**
 * The widest run of unset pixels, in px, that still counts as paper when English is laid out in a balloon: `layoutRoom` fills a
 * run of up to this many between interior pixels of a column, `interiorSpans` joins runs of a row split by a gap of up to this
 * many (a speck of ringing, a glyph's antialiasing the flood left out), and `REPAIR_GAIN` counts the repair in multiples of it.
 * It was two separate defaults of 8 (`reach`, `bridge`); there is no evidence for either alone, so they are one number.
 */
const BRIDGE = 8;

/**
 * The largest per-channel difference (levels) from a flat colour that is still the same paper: JPEG noise and a gradient's slope,
 * not an outline or lettering. `bubbleInterior` floods within it and `soak` takes the faint halo within it; they were 25 and 24, two
 * values for one question; the suite never ran with another value, so it has no nearest pass or fail on the fixture pages.
 */
const PAPER = 25;

/**
 * The share of the detector box (its area) that the flooded interior may hold inside the box (±2 px) of a bubble: `[min, max]`. A flood
 * of under a quarter of the box is a sliver (a closed pocket of the lettering, a counter) and the rest of the box is not paper; over
 * 1.1 times the box the interior is another region than the detection (a 40×40 box in a closed 44×44 paper region, ratio 1.21, would
 * repaint the strip round it). Inherited from the first version (the literals 0.25 and 1.1), never fired on the 50-page suite, so it
 * has no nearest pass or fail on the fixture pages; kept for those two off-suite cases.
 */
const BOX_FILL = [0.25, 1.1] as const;

/** A bubble's flooded interior and its colour. `shape`: the paper is not flat, so the mask is for layout only, never painted. */
export type Interior = { mask: Mask; color: Rgb; shape?: true };

/**
 * The flat interior of a speech bubble, to be painted over in one colour: the bubble's colour is the commonest in
 * its lettering boxes `texts` (glyphs are the minority), flooded 4-connected from them within `tol` per channel and
 * bounded by the outline (a crop 24 px wider than the detector box; the page edge is a wall too, so a bubble cut by
 * it still closes). Whatever the flood can't reach but the outside can't either (glyphs, counters) is interior
 * too; glyphs touching the outline stay (they're joined to the outside), and so does the outline. Null, and the
 * caller inpaints the glyphs instead, unless the interior is plainly one flat colour in a closed outline:
 * - the flood leaks far past the box (outline gap) or fills a sliver of it, or more than the box (`BOX_FILL`);
 * - a much looser flood (±70) finds a lot more: a gradient, screentone or soft edge, not a crisp outline (unless that flood got
 *   out past the box: a hatched or dotted outline, which leaves only the `shape`, see below);
 * - glyph pixels are over 35% of it, or a lettering box barely lies inside it.
 * The interior is eroded by 1 px so the outline's anti-aliasing is never touched. `color`: median of that sample.
 * Where only the flat-colour test fails (everything about the shape held), the interior comes back as `shape`: lettering may
 * be laid out in it, nothing may be painted over it.
 */
export function bubbleInterior(px: Pixels, w: number, h: number, bubble: Box, texts: Box[], others: Box[] = [], tol = PAPER): Interior | null {
  // An outline with gaps (dotted, sketchy, a broken corner) lets the flood out into the panel. When the flood leaked, try
  // again with the outline thickened by 1-3 more px (closing gaps up to 2×gap px wide); every check still has to pass.
  const leak = { leaked: false };
  for (let gap = 1; gap <= 4; gap++) {
    leak.leaked = false;
    const found = flatInterior(px, w, h, bubble, texts, others, tol, false, gap, leak);
    if (found || !leak.leaked) return found;
  }
  // Still no interior, only because the loose flood found much more: see `soft` in `flatInterior`.
  for (let gap = 1; gap <= 4; gap++) {
    const found = flatInterior(px, w, h, bubble, texts, others, tol, false, gap, leak, true);
    if (found) return found;
  }
  return null;
}

/**
 * Lettering that overlaps a thick stroke of art is joined to the outside, so the flood-and-holes interior `shut` (cw × ch, paper
 * `bg` in the packed RGB `rgb`) leaves it. Art is the ink that a disc fits in that the lettering's own strokes hardly do (smallest
 * radius leaving ≤10% of the glyph ink) and that runs on out of the lettering boxes `ts`. Any other dark ink inside a lettering
 * box is lettering, unless it runs on thin out of the box (an outline); its fringe goes with it. Returns `shut` plus that lettering.
 */
function detach(rgb: Uint8Array, bg: Rgb, tol: number, ts: Box[], cw: number, ch: number, shut: Uint8Array): Uint8Array {
  const n = cw * ch;
  const dark = shut.map((_, p) => +(Math.max(Math.abs(rgb[p * 3]! - bg[0]), Math.abs(rgb[p * 3 + 1]! - bg[1]), Math.abs(rgb[p * 3 + 2]! - bg[2])) > tol));
  const inBox = (x: number, y: number) => ts.some((t) => x >= t.x1 && x < t.x2 && y >= t.y1 && y < t.y2);
  if (!dark.some((v, p) => v && !shut[p] && inBox(p % cw, (p / cw) | 0))) return shut;
  const glyph = dark.map((v, p) => v & shut[p]!), total = count(glyph);
  if (!total) return shut;
  // disc erosion (all of the disc set) or dilation (any of it); beyond the crop counts as unset
  const morph = (m: Uint8Array, r: number, all: boolean) => {
    const disc: number[][] = [], out = new Uint8Array(n), on = (x: number, y: number) => x >= 0 && x < cw && y >= 0 && y < ch;
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if (dx * dx + dy * dy <= r * r) disc.push([dx, dy]);
    for (let p = 0; p < n; p++) {
      if (!m[p]) continue;
      const x = p % cw, y = (p - x) / cw;
      if (all) out[p] = +disc.every(([dx, dy]) => on(x + dx!, y + dy!) && m[p + dy! * cw + dx!]);
      else for (const [dx, dy] of disc) if (on(x + dx!, y + dy!)) out[p + dy! * cw + dx!] = 1;
    }
    return out;
  };
  let r = 1;
  while (r < 8 && count(morph(glyph, r, true)) > total * 0.1) r++;
  const opened = morph(morph(dark, r, true), r, false), core = new Uint8Array(n);
  for (const comp of components(opened, cw, ch, 1).comps) if (comp.some((p) => !inBox(p % cw, (p / cw) | 0))) for (const p of comp) core[p] = 1;
  const art = morph(core, 1, false).map((v, p) => v & dark[p]!);
  const cand = dark.map((v, p) => +(v && !shut[p] && !art[p] && inBox(p % cw, (p / cw) | 0))), take = new Uint8Array(n);
  for (const comp of components(cand, cw, ch, 1).comps) {
    const runsOn = comp.some((p) => {
      const x = p % cw, y = (p - x) / cw;
      return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => {
        const nx = x + dx!, ny = y + dy!;
        return nx < 0 || ny < 0 || nx >= cw || ny >= ch || (dark[ny * cw + nx] && !art[ny * cw + nx] && !inBox(nx, ny));
      });
    });
    if (!runsOn) for (const p of comp) take[p] = 1;
  }
  const taken = morph(take, 2, false);
  return shut.map((v, p) => v | (taken[p]! & (1 - art[p]!)));
}

function flatInterior(px: Pixels, w: number, h: number, bubble: Box, texts: Box[], others: Box[], tol: number, rectangle = false, gap = 1, leak?: { leaked: boolean }, allowSoft = false): Interior | null {
  const x1 = Math.max(0, bubble.x1 - 24), y1 = Math.max(0, bubble.y1 - 24), x2 = Math.min(w, bubble.x2 + 24), y2 = Math.min(h, bubble.y2 + 24);
  const cw = x2 - x1, ch = y2 - y1, n = cw * ch;
  // Guards the crop: under 16 px a side the page edge, which counts as a wall, closes the whole crop, so an isolated mark on a thin
  // page would be "a bubble" and erased. Never fired on the 50-page suite; kept for a 10×80 page with a whole-page detection.
  if (cw < 16 || ch < 16) return null;
  const rgb = new Uint8Array(n * 3);
  for (let y = 0; y < ch; y++)
    for (let x = 0; x < cw; x++) { const i = ((y1 + y) * w + x1 + x) * 4, o = (y * cw + x) * 3; rgb[o] = px[i]!; rgb[o + 1] = px[i + 1]!; rgb[o + 2] = px[i + 2]!; }
  const inCrop = (b: Box): Box => ({ x1: Math.max(0, b.x1 - x1), y1: Math.max(0, b.y1 - y1), x2: Math.min(cw, b.x2 - x1), y2: Math.min(ch, b.y2 - y1) });
  const ts = texts.map(inCrop).filter((t) => t.x2 > t.x1 && t.y2 > t.y1);
  if (!ts.length) return null;
  const buckets = new Map<number, number[]>();
  for (const t of ts)
    for (let y = t.y1; y < t.y2; y++)
      for (let x = t.x1; x < t.x2; x++) {
        const o = (y * cw + x) * 3, k = ((rgb[o]! >> 4) << 8) | ((rgb[o + 1]! >> 4) << 4) | (rgb[o + 2]! >> 4);
        (buckets.get(k) ?? buckets.set(k, []).get(k)!).push(o);
      }
  let top: number[] = [];
  for (const v of buckets.values()) if (v.length > top.length) top = v;
  const bg = medianRgb(rgb, top);
  // beyond the crop: `outside`, else set along the page edge (the bubble is cut there) and unset elsewhere
  const erode = (m: Uint8Array, r: number, outside?: 0 | 1) => {
    const get = (a: Uint8Array, x: number, y: number) => x < 0 ? outside ?? +(x1 === 0) : x >= cw ? outside ?? +(x2 === w) : y < 0 ? outside ?? +(y1 === 0) : y >= ch ? outside ?? +(y2 === h) : a[y * cw + x]!;
    const t = new Uint8Array(n), o = new Uint8Array(n);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { let v = 1; for (let k = -r; k <= r && v; k++) v = get(m, x + k, y); t[y * cw + x] = v; }
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { let v = 1; for (let k = -r; k <= r && v; k++) v = get(t, x, y + k); o[y * cw + x] = v; }
    return o;
  };
  // within `t` of the bubble colour, and not within `gap` px of a pixel beyond it: a gap in the outline of up to 2×gap px
  // stays shut (the flooded region is then grown back by gap-1 px, within the colour, to the outline)
  const flood = (t: number) => {
    const near = new Uint8Array(n), start = new Uint8Array(n);
    for (let p = 0; p < n; p++) near[p] = +(Math.abs(rgb[p * 3]! - bg[0]) <= t && Math.abs(rgb[p * 3 + 1]! - bg[1]) <= t && Math.abs(rgb[p * 3 + 2]! - bg[2]) <= t);
    // seeds from the middle of each box: a box poking past a curved outline must not seed the panel outside
    for (const b of ts) {
      const mx = (b.x2 - b.x1) * 0.15, my = (b.y2 - b.y1) * 0.15;
      for (let y = Math.ceil(b.y1 + my); y < b.y2 - my; y += 3) for (let x = Math.ceil(b.x1 + mx); x < b.x2 - mx; x += 3) start[y * cw + x] = 1;
    }
    const m = connected(erode(near, gap, 1), cw, ch, start);
    for (let k = 1; k < gap; k++) {
      const grown = m.slice();
      for (let p = 0; p < n; p++) {
        if (m[p] || !near[p]) continue;
        const x = p % cw;
        if ((x > 0 && m[p - 1]) || (x < cw - 1 && m[p + 1]) || (p >= cw && m[p - cw]) || (p < n - cw && m[p + cw])) grown[p] = 1;
      }
      m.set(grown);
    }
    return m;
  };
  const reach = flood(tol), shut = detach(rgb, bg, tol, ts, cw, ch, filled(reach, cw, ch));
  const bx = inCrop({ x1: bubble.x1 - 2, y1: bubble.y1 - 2, x2: bubble.x2 + 2, y2: bubble.y2 + 2 }), os = others.map((o) => inCrop({ x1: o.x1 - 2, y1: o.y1 - 2, x2: o.x2 + 2, y2: o.y2 + 2 }));
  const hit = (b: Box, x: number, y: number) => x >= b.x1 && x < b.x2 && y >= b.y1 && y < b.y2;
  // Caption boundaries can have less than 70 levels of contrast; their strict rectangular/flatness checks below
  // provide the shape evidence, while a modestly looser flood still rejects shading within that shape.
  // A balloon's own box (and its joined neighbours') is where a gradient or soft edge shows as more interior; a soft or
  // dotted outline lets the loose flood out into the panel beyond it while the strict one stays shut, and that extra is
  // not shading (what the strict flood paints beyond the box is bounded below).
  const looseShut = filled(flood(rectangle ? tol + 10 : SOFT), cw, ch);
  let loose = 0, area = 0;
  for (let p = 0; p < n; p++) {
    const x = p % cw, y = (p - x) / cw;
    if (rectangle || hit(bx, x, y) || os.some((o) => hit(o, x, y))) { loose += looseShut[p]!; area += shut[p]!; }
  }
  // The extra is not shading when the loose flood got out past the box: an oval with a soft, hatched or dotted outline lets it
  // over the panel through the corners of the detector box, while the strict one stays shut. Every other check still has to
  // pass, but such an outline says nothing about the paper, so the interior is `shape` only (never painted).
  let soft = false;
  if (loose > area * 1.2) {
    let out = 0;
    for (let p = 0; p < n; p++) { const x = p % cw, y = (p - x) / cw; if (looseShut[p] && !hit(bx, x, y) && !os.some((o) => hit(o, x, y))) out++; }
    if (!allowSoft || rectangle || out <= (Math.min(w, bubble.x2) - Math.max(0, bubble.x1)) * (Math.min(h, bubble.y2) - Math.max(0, bubble.y1)) * 0.12) { if (leak) leak.leaked = true; return null; }
    soft = true;
  }
  // beyond the detector box the flood may only follow a tail, or the neck into a joined bubble (`others`); much more
  // is a gap in the outline, and the panel outside would be painted (with the outline's faint stretches, closed in
  // between, painted over too). `left`: what the flood holds inside the box, see `BOX_FILL`.
  let beyond = 0, left = 0;
  for (let p = 0; p < n; p++) {
    if (!shut[p]) continue;
    const x = p % cw, y = (p - x) / cw;
    if (hit(bx, x, y)) left++; else if (!os.some((o) => hit(o, x, y))) beyond++;
  }
  const inner = erode(shut, 1), box = (Math.min(w, bubble.x2) - Math.max(0, bubble.x1)) * (Math.min(h, bubble.y2) - Math.max(0, bubble.y1));
  let inkPixels = 0;
  for (let p = 0; p < n; p++) if (inner[p] && Math.max(Math.abs(rgb[p * 3]! - bg[0]), Math.abs(rgb[p * 3 + 1]! - bg[1]), Math.abs(rgb[p * 3 + 2]! - bg[2])) > tol) inkPixels++;
  if (!rectangle && beyond > box * 0.12 && leak) leak.leaked = true;
  if ((!rectangle && (beyond > box * 0.12 || left < box * BOX_FILL[0] || left > box * BOX_FILL[1])) || inkPixels > area * 0.35) return null;
  if (rectangle) {
    const b = bounds({ x: x1, y: y1, w: cw, h: ch, m: inner });
    // Closure at the search/page edge is not evidence of a caption boundary. A rectangular component must fill its
    // bounds, not merely have a rectangular detector box (ellipses, jagged balloons and art must not constrain layout).
    if (!b || b.x1 <= x1 + 2 || b.y1 <= y1 + 2 || b.x2 >= x2 - 2 || b.y2 >= y2 - 2 || count(inner) < (b.x2 - b.x1) * (b.y2 - b.y1) * 0.98) return null;
  }
  // Every lettering box must lie inside the flooded interior, including its centre: ink joined to an outline/panel line
  // or a half-covered box leaves source characters behind and gives typesetting no room.
  for (const t of ts) {
    let covered = 0, lettering = 0;
    for (let y = t.y1; y < t.y2; y++) for (let x = t.x1; x < t.x2; x++) { lettering++; covered += inner[y * cw + x]!; }
    const cx = Math.floor((t.x1 + t.x2) / 2), cy = Math.floor((t.y1 + t.y2) / 2);
    if (covered < lettering * 0.6 || !inner[cy * cw + cx]) return null;
  }
  // text-free evidence only: lettering and its glow (pink/black halos pass the flood tolerance) are not the background
  const sample = erode(reach, 2), idx: number[] = [];
  const nearText = (x: number, y: number) => ts.some((t) => x >= t.x1 - 6 && x < t.x2 + 6 && y >= t.y1 - 6 && y < t.y2 + 6);
  const at = (p: number) => ((y1 + Math.floor(p / cw)) * w + x1 + p % cw) * 4;
  for (let p = 0; p < n; p++) if (sample[p] && !nearText(p % cw, Math.floor(p / cw))) idx.push(at(p));
  // lettering that fills its bubble leaves no text-free margin: take the flood 3 px clear of any ink instead (the same
  // flatness test still has to pass, so a glow around the lettering fails it)
  if (idx.length < 32) { const clear = erode(reach, 3); for (let p = 0; p < n; p++) if (clear[p]) idx.push(at(p)); }
  const color = flatSurface(px, w, idx, bubble);
  // The outline closed and the flood agrees with the box, but the paper is not one flat colour (a faint gradient, noise):
  // nothing may be painted over it, yet the bubble's shape is still where the lettering goes (`shape`).
  return color && !soft ? { mask: { x: x1, y: y1, w: cw, h: ch, m: inner }, color } : rectangle ? null : { mask: { x: x1, y: y1, w: cw, h: ch, m: inner }, color: bg, shape: true };
}

/**
 * The room English has in a balloon, for `interiorSpans`: the flooded interior `s` plus what the flood left out that is not art, but
 * only inside `area`, the lettering's box (elsewhere the flood is taken as it is: an outline's dents are not the lettering's doing).
 * Lettering joined to the outline or to a faint
 * line across the paper (the ghost of a panel edge under the balloon) is no hole of the flood, and the gaps it leaves cut a row into
 * slivers between glyphs: `ink`, the trace of the lettering, fills them wherever it lies between the first and last interior pixel
 * of its row or of its column (lettering poking out through the outline makes no room).
 * The flood also stops at such a line, for a pixel or two round it, and in the pockets it walls in against lettering: a run of
 * over `STAIRCASE` to `BRIDGE` unset pixels between interior pixels of a column with nothing crisp (over `SOFT` from the paper colour
 * `bg`) in it is paper too. A thicker or crisper break stays out: a panel line, art over the balloon. Rows are bridged across gaps by `interiorSpans` itself.
 */
export function layoutRoom(px: Pixels, w: number, s: Mask, ink: Mask | undefined, bg: Rgb, area: Box): Mask {
  const m = s.m.slice(), rowLo = new Int32Array(s.h).fill(s.w), rowHi = new Int32Array(s.h).fill(-1), colLo = new Int32Array(s.w).fill(s.h), colHi = new Int32Array(s.w).fill(-1);
  for (let p = 0; p < m.length; p++) {
    if (!m[p]) continue;
    const x = p % s.w, y = (p - x) / s.w;
    rowLo[y] = Math.min(rowLo[y]!, x);
    rowHi[y] = Math.max(rowHi[y]!, x);
    colLo[x] = Math.min(colLo[x]!, y);
    colHi[x] = Math.max(colHi[x]!, y);
  }
  const inArea = (x: number, y: number) => s.x + x >= area.x1 && s.x + x < area.x2 && s.y + y >= area.y1 && s.y + y < area.y2;
  if (ink) for (let p = 0; p < ink.m.length; p++) {
    if (!ink.m[p]) continue;
    const x = ink.x + (p % ink.w) - s.x, y = ink.y + ((p / ink.w) | 0) - s.y;
    if (inArea(x, y) && x >= 0 && x < s.w && y >= 0 && y < s.h && ((x >= rowLo[y]! && x <= rowHi[y]!) || (y >= colLo[x]! && y <= colHi[x]!))) m[y * s.w + x] = 1;
  }
  const crisp = (x: number, y: number) => {
    const i = ((s.y + y) * w + s.x + x) * 4;
    return Math.max(Math.abs(px[i]! - bg[0]), Math.abs(px[i + 1]! - bg[1]), Math.abs(px[i + 2]! - bg[2])) > SOFT;
  };
  for (let x = 0; x < s.w; x++) {
    let above = -1, clean = true;
    for (let y = 0; y < s.h; y++) {
      if (m[y * s.w + x]) {
        if (above >= 0 && clean && y - above - 1 > STAIRCASE && y - above - 1 <= BRIDGE && inArea(x, above + 1) && inArea(x, y - 1)) for (let k = above + 1; k < y; k++) m[k * s.w + x] = 1;
        above = y;
        clean = true;
      } else if (crisp(x, y)) clean = false;
    }
  }
  return { ...s, m };
}

type SpanRows = { y0: number; step: number; spans: [number, number][] };
/** The room for lettering row by row (`interiorSpans`); `lobes`: the room of each lobe of a peanut balloon. */
export type Spans = SpanRows & { lobes?: SpanRows[] };
/**
 * Where lettering may go in a flat bubble: every `step` px from the interior's first row, the horizontal run
 * [x1, x2) of `s` that holds column `cx` (else the nearest run), clipped to `clip` (a joined bubble's other lobe lies
 * outside it); [0, 0) for rows with none. Null if the interior is empty. Runs split by a gap of up to `BRIDGE` px (a speck
 * of ringing or a glyph's antialiasing the flood left out) are one run: such a gap cut a row of one bubble to its right half.
 * A peanut balloon (two lobes side by side, joined at a waist: the notch of the outline between them splits most rows in
 * two runs, always at the same x) has no single run per row: `spans` is then each row's hull and `lobes` the room of each
 * lobe (left to right), cut at the notch. A tail, art over a corner or a neck a row or two deep is not a lobe.
 * ponytail: two lobes only; a three-lobed cloud keeps the hull and its widest notch.
 */
export function interiorSpans(s: Mask, clip: Box, cx: number, step = 4): (SpanRows & { lobes?: SpanRows[] }) | null {
  const lo = Math.max(s.x, clip.x1) - s.x, hi = Math.min(s.x + s.w, clip.x2) - s.x;
  const rows: [number, number][] = [], runs: [number, number][][] = [];
  for (let y = Math.max(s.y, clip.y1); y < Math.min(s.y + s.h, clip.y2); y += step) {
    let best: [number, number] = [0, 0], gap = Infinity;
    const row = (y - s.y) * s.w, found: [number, number][] = [];
    for (let x = lo; x < hi; x++) {
      if (!s.m[row + x]) continue;
      let e = x;
      for (;;) {
        while (e < hi && s.m[row + e]) e++;
        let n = e;
        while (n < hi && n - e <= BRIDGE && !s.m[row + n]) n++;
        if (n < hi && n - e <= BRIDGE && s.m[row + n]) e = n; else break;
      }
      found.push([s.x + x, s.x + e]);
      const d = cx >= s.x + x && cx < s.x + e ? 0 : Math.min(Math.abs(cx - (s.x + x)), Math.abs(cx - (s.x + e)));
      if (d < gap) { gap = d; best = [s.x + x, s.x + e]; }
      x = e;
    }
    rows.push(best);
    runs.push(found);
  }
  const first = rows.findIndex((r) => r[1] > r[0]), last = rows.findLastIndex((r) => r[1] > r[0]);
  if (first < 0) return null;
  const y0 = Math.max(s.y, clip.y1) + first * step, out: SpanRows & { lobes?: SpanRows[] } = { y0, step, spans: rows.slice(first, last + 1) };
  // the notch: the gap between the two widest runs of a row, when both are lobe-sized (a tail's or a sliver's run is not)
  const rowsWith: number[] = [], notch: number[] = [];
  runs.forEach((r, i) => {
    const big = r.filter(([a, b]) => b - a >= 12).sort((p, q) => q[1] - q[0] - (p[1] - p[0])).slice(0, 2).sort((p, q) => p[0] - q[0]);
    if (big.length === 2) { rowsWith.push(i); notch.push((big[0]![1] + big[1]![0]) / 2); }
  });
  const widest = Math.max(...runs.map((r) => (r.length ? r.at(-1)![1] - r[0]![0] : 0)));
  const cut = [...notch].sort((a, b) => a - b)[notch.length >> 1]!;
  // a waist: a stretch of joined rows between notch rows, with at least two notch rows on either side of it (art biting into
  // one side of a bubble leaves notch rows on one side only)
  const waist = rowsWith.findIndex((r, k) => k > 0 && r - rowsWith[k - 1]! > 2);
  if (rowsWith.length < Math.max(4, 0.25 * (last - first + 1)) || notch.filter((c) => Math.abs(c - cut) <= 0.1 * widest).length < 0.8 * notch.length || waist < 2 || rowsWith.length - waist < 2) return out;
  const part = (side: 0 | 1): SpanRows | null => {
    const spans = runs.map((r): [number, number] => {
      const mine = r.flatMap(([a, b]): [number, number][] => (side ? b > cut ? [[Math.max(a, cut), b]] : [] : a < cut ? [[a, Math.min(b, cut)]] : []));
      const l = mine.length ? [mine[0]![0], mine.at(-1)![1]] as [number, number] : [0, 0] as [number, number];
      return l[1] - l[0] >= 12 ? l : [0, 0];
    });
    const a = spans.findIndex((r) => r[1] > r[0]), z = spans.findLastIndex((r) => r[1] > r[0]);
    return a < 0 ? null : { y0: Math.max(s.y, clip.y1) + a * step, step, spans: spans.slice(a, z + 1) };
  };
  const left = part(0), right = part(1), area = (p: SpanRows | null) => p?.spans.reduce((n, [a, b]) => n + (b - a), 0) ?? 0;
  if (!left || !right || Math.min(area(left), area(right)) < 0.2 * (area(left) + area(right))) return out;
  out.spans = runs.slice(first, last + 1).map((r) => (r.length ? [r[0]![0], r.at(-1)![1]] : [0, 0]) as [number, number]);
  out.lobes = [left, right];
  return out;
}

/**
 * How much wider than the flooded interior some row of the repaired room (`layoutRoom`) must be, in `interiorSpans` bridges (8 px,
 * so 16), for `roomSpans` to take the repair. Separates a row cut by lettering or by a line across the paper, which gains the width
 * of what it was cut off from, from a speck of the flood's own. Measured on the 12 fixture pages that have a changed unit (112
 * repair calls, repair confined to the lettering's box): 94 gain 7 px or less, 18 gain 29 to 365. Nearest fail 7 (kuaikan-853722
 * p3, the bubble at 259,26), nearest pass 29 (es-strip es-120 p2 "Ah", 429,25186): the cut-off is 56% above the one and 45% under
 * the other. Tuned on those pages, es-120 p2 first (the reported defect). The only ja-fix units it changes are p16 "Damn…!!" 19.5
 * to 21 (gain 75) and p39 "Ah—" 10 to 9.5 (gain 72); ja-fix p8, which an earlier, wider repair made visibly worse, is untouched.
 * Held out (not looked at while choosing it): none of its own. Every changed unit on es-121 p1-3, korean-116 p2-3, zh-b1 p9/p13
 * and ja-b1 p13 gained 36 or more; the exception, kuaikan p3 (256,1) at 7, moves with its neighbour through the page median.
 * Phase 3 re-measured all 50 pages (460 calls, the whole repaired room, gains rounded to 4 px): 438 gain 12 px or less (410 gain none)
 * and 22 gain 28 or more: nearest fail 12 (25% under the cut-off), nearest pass 28 (75% over), the same gap as before.
 */
const REPAIR_GAIN = 2;

/** `interiorSpans` of the repaired room (`layoutRoom`) when some row gains more than `REPAIR_GAIN` bridges, else of the flooded interior as it is. */
export function roomSpans(px: Pixels, w: number, s: Mask, ink: Mask | undefined, bg: Rgb, area: Box, clip: Box, cx: number): Spans | null {
  const plain = interiorSpans(s, clip, cx), repaired = interiorSpans(layoutRoom(px, w, s, ink, bg, area), clip, cx);
  if (!plain || !repaired) return plain ?? repaired;
  const width = (r: SpanRows, y: number) => { const v = r.spans[Math.floor((y - r.y0) / r.step)]; return v ? v[1] - v[0] : 0; };
  const gain = repaired.spans.some((_, i) => width(repaired, repaired.y0 + i * repaired.step) - width(plain, repaired.y0 + i * repaired.step) > REPAIR_GAIN * BRIDGE);
  return gain ? repaired : plain;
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
export function growBlock(px: Pixels, w: number, h: number, b: Box, ignore: Box[] = [], tol = INK): Box {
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
  // glyph line height: median run of inked rows inside the box (gaps as in `lineHeight`)
  const inside = Array.from({ length: Math.max(0, b.y2 - b.y1) }, (_, i) => rowInk(b.y1 + i));
  const minInk = inkFloor(inside), lh = lineHeightOf(inside, minInk) || b.y2 - b.y1;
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
