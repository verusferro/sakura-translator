// Per-box pixel work: sample the surface under the text, trace its glyphs, find a speech bubble's flat interior.
// Works on RGBA (ImageData.data). Boxes are pixel coords, x2/y2 exclusive.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.

type Pixels = Uint8Array | Uint8ClampedArray;
export type Rgb = [number, number, number];
export type Box = { x1: number; y1: number; x2: number; y2: number };
/** Pixels of the image rectangle at (x, y), w × h: m[(py - y) * w + px - x] is 1 where set. */
export type Mask = { x: number; y: number; w: number; h: number; m: Uint8Array };
/** A traced lettering. `ink`: the colour for English (the pen: the extreme end of thin strokes' antialiasing ramp). `base`: the
 * commonest ink colour, which every tracing decision uses, so how the English is coloured never changes what is erased.
 * `faces`: for outlined lettering, the letter faces alone (`mask` also holds their outline). `traced`: the glyph trace alone, before `traceLettering`
 * added local-contrast pixels to `mask` (absent when `mask` is local contrast alone). */
export type Traced = { ink: Rgb; lineH: number; mask: Mask; base?: Rgb; faces?: Mask; traced?: Mask };

const dist = (p: Pixels, i: number, c: Rgb) => Math.abs(p[i]! - c[0]) + Math.abs(p[i + 1]! - c[1]) + Math.abs(p[i + 2]! - c[2]);
/** Euclidean distance of two colours (RGB steps, or ΔE76 between two Lab colours from `lab`). */
export const delta = (a: Rgb, b: Rgb) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** Median of `a` (sorts it). */
export const median = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1] ?? 0;
/** Luma, 0-255 integer: `(77r + 150g + 29b) >> 8`. The one luma of the extension (strip.ts cuts and pixels.ts decisions). */
export const luma = (r: number, g: number, b: number) => (r * 77 + g * 150 + b * 29) >> 8;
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
 * Share of the ring just outside a text box within 40 levels of its median colour (`ringStats`.`flat`) from which that surface counts as flat. Separates a text
 * box on a flat surface (a bubble, a flat panel: the lettering is traced against its real surface colour, so the trace holds lettering and its decoration only) from
 * one on art, where the trace may hold scraps of art (the faces-and-outline retry) or the
 * box between glyphs. THIN.
 */
export const FLAT_SURROUND = 0.8;
/**
 * How far (px) the faint halo and JPEG ringing of lettering on a flat surface reach: `soak` takes the paper-coloured pixels within it into the erase, `haloMask`
 * judges a surface flat by the pixels beyond it, and the `glow` retry of `flatInterior` lets the flood cross the tint of lettering that far beyond a lettering
 * box. It was two separate 8s.
 */
export const HALO = 8;
/**
 * The L1 distance (sum of the channel differences, levels) from the surface colour above which a pixel is ink, not paper: the trace of lettering (`glyphMask`,
 * `haloedGlyphs`, `leavesExtremes`), the ink colour of a box (`inkOf`), furigana (`rubyInk`) and the block growth (`growBlock`) all ask it, and each had its own
 * literal 60.
 */
const INK = 60;

/**
 * Width (px) of the ring `ringStats` samples just outside a text box as its surface. A detector box sits on the glyphs within a few px: 4 px reaches past the
 * ink's fringe without reaching the next element of the page.
 */
const RING = 4;
/**
 * Distance (L1 levels) from the ring's median colour within which a ring pixel is flat surface (`flat`, the share the callers compare with `FLAT_SURROUND` 0.8 and
 * `CAPTION_FLAT` 0.85: two numbers on purpose), and the surface colour's own sample.
 */
const RING_TOL = 40;

/**
 * Median color of a thin ring just outside the text box (the surface the text sits on), and `flat`:
 * the share of ring pixels within `tol` of that color. Share, not std-dev, so a few bubble-outline
 * pixels crossing the ring don't disqualify an otherwise flat bubble. `ignore` pixels (watermarks) are skipped:
 * full-width narration boxes touch the edge stamps, which otherwise sank `flat` to ~0.8.
 */
export function ringStats(px: Pixels, w: number, h: number, b: Box, ignore: Box[] = [], ring = RING, tol = RING_TOL): { bg: Rgb; flat: number } {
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
 * The share of the 90th-percentile distance `ds` (`STRONG_PCT`) above which an ink pixel is "strong" (the weaker ones are anti-aliasing and glow): 40% of it, not
 * of the maximum: a few near-black outline or art pixels in the box otherwise set the bar so high that pink lettering counts as "glow" and the English came out
 * black.
 */
const STRONG_SHARE = 0.4;
/** The percentile of the ink distances that sets the bar (see `STRONG_SHARE`): the 90th, so up to a tenth of the ink may be a darker outline or art without raising it. */
const STRONG_PCT = 0.9;
const strongBar = (ds: number[]) => STRONG_SHARE * (ds.slice().sort((a, b) => a - b)[Math.floor((ds.length - 1) * STRONG_PCT)] ?? 0);

/** Most frequent colour (32-level buckets) among the strong ink pixels `idx` (see `strongBar`), as its median. Lettering is a
 * fill plus a thinner stroke or decoration: "most distinct from the surface" picked the dark stroke and black tick marks of pink
 * lettering. */
function commonColor(px: Pixels, idx: number[], bg: Rgb): Rgb | null {
  const bar = strongBar(idx.map((i) => dist(px, i, bg)));
  const buckets = new Map<number, number[]>();
  for (const i of idx) {
    if (dist(px, i, bg) < bar) continue;
    const k = ((px[i]! >> 5) << 6) | ((px[i + 1]! >> 5) << 3) | (px[i + 2]! >> 5); // not tuned: 32-level colour buckets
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
 * How much deeper (px, mean depth inside the ink grown by 3 px) than the commonest colour a second colour must lie to be the face. Separates a halo's strokes (the
 * innermost layer) from the outline or anti-aliasing round plain lettering (shallower). THIN.
 */
const FACE_DEEPER = 2;
/** Share of the strong ink pixels a second colour must hold to be the face: a halo's strokes are a "substantial" colour, not the few pixels of a stray tick. */
const FACE_SHARE = 0.08;
/**
 * L1 distance (levels) between two colours above which they are two colours, not one with JPEG noise (a low-contrast colour's own noise stretches 25% along a
 * short axis): a second colour must be this far from the commonest to be the face, and the pen must be this far from the commonest to replace it. THIN.
 */
const FACE_APART = 150;
/**
 * A second colour is a solid patch of art, not a halo's stroke, when more than FACE_THICK_SHARE of its pixels lie deeper than this (px, distance to the nearest
 * pixel not of its colour).
 */
const FACE_THICK = 6;
/** The share of a second colour's pixels allowed deeper than `FACE_THICK` before it is a patch; same evidence. */
const FACE_THICK_SHARE = 0.1;
/**
 * The pen's search starts at this position along the surface→commonest axis (1 is the commonest colour, 0 the surface): pixels lighter than half way are
 * anti-aliasing that is not the stroke's own ramp.
 */
const PEN_RAMP = 0.5;
/**
 * How far (L2, levels) a pixel may lie off the surface→commonest axis and still be on the stroke's own ramp (a coloured fill's anti-aliasing lies on the axis, an
 * outline of another colour does not).
 */
const PEN_AXIS = 40;
/** Share of the ramp (the deepest, farthest along the axis) that makes up the pen's end, whose median colour is the pen. */
const PEN_END = 0.05;
/** Fewest pixels the pen's end holds (the cap of `PEN_END`'s count and the guard on it): a median of fewer is not a colour. */
const PEN_MIN = 3;
/**
 * How far past the commonest colour (1 = on it) the pen's median must lie: the pen is the extreme end of the ramp, flat lettering has no pixels well beyond its
 * own colour. THIN.
 */
const PEN_REACH = 1.25;
/**
 * Colour of the lettering's face among the strong ink pixels `ps` (indices into a w × h grid, `at(p)` the RGBA offset of grid pixel p). Normally the commonest
 * strong colour (`commonColor`). Lettering that is thin strokes inside a halo wider than they are (black lettering in a 5 px white halo) has the halo as its
 * commonest colour, and the English came out in the halo's colour. A halo is the outermost layer of the ink and the strokes lie inside it, so a substantial strong
 * colour far from the commonest, thin, and on average 2 px deeper than it is the face. Depth is measured from outside the ink grown by 3 px (blur leaves
 * surface-coloured pixels between a stroke and its halo). Never the face: a colour shallower than the commonest (the antialiasing round plain lettering, the
 * outline of lettering whose face is the commonest colour) or a solid patch of art (not thin). The pen's pixels must lie at least as deep as the commonest
 * colour's mean depth.
 */
function faceColor(px: Pixels, w: number, h: number, ps: number[], at: (p: number) => number, bg: Rgb, thin = true): Rgb | null {
  const offsets = ps.map(at), common = commonColor(px, offsets, bg);
  if (!common) return null;
  const set = new Uint8Array(w * h);
  for (const p of ps) set[p] = 1;
  const inside = distance(dilate({ x: 0, y: 0, w, h, m: set }, 3).m, w, h, 0); // not tuned: blur leaves up to 3 px between a stroke and its halo (geometry)
  const bar = strongBar(offsets.map((i) => dist(px, i, bg)));
  // 64-level buckets: blurred strokes spread over several 32-level ones
  const bucket = (i: number) => ((px[i]! >> 6) << 4) | ((px[i + 1]! >> 6) << 2) | (px[i + 2]! >> 6); // not tuned: 64-level colour buckets
  const groups = new Map<number, number[]>();
  for (const [k, i] of offsets.entries()) {
    if (dist(px, i, bg) < bar) continue;
    (groups.get(bucket(i)) ?? groups.set(bucket(i), []).get(bucket(i))!).push(ps[k]!);
  }
  const mainKey = ((common[0] >> 6) << 4) | ((common[1] >> 6) << 2) | (common[2] >> 6);
  const mean = (g: number[]) => g.reduce((s, p) => s + inside[p]!, 0) / g.length;
  const main = groups.get(mainKey);
  if (!main) return common;
  let face = common, deepest = mean(main) + FACE_DEEPER;
  for (const [key, group] of groups) {
    if (key === mainKey || group.length < offsets.length * FACE_SHARE || mean(group) < deepest) continue;
    const c = medianRgb(px, group.map(at));
    if (Math.abs(c[0] - common[0]) + Math.abs(c[1] - common[1]) + Math.abs(c[2] - common[2]) <= FACE_APART) continue;
    // a halo is lighter than the surface when the strokes are darker than it, or the reverse: the surface lies between
    if ((c[0] + c[1] + c[2] - (bg[0] + bg[1] + bg[2])) * (common[0] + common[1] + common[2] - (bg[0] + bg[1] + bg[2])) >= 0) continue;
    // a solid patch of art (a black block inside a larger white component, say) is no halo: a halo's group is thin. Never reached on
    // the 59-page suite; kept for that patch, which would otherwise become the face.
    const own = new Uint8Array(w * h);
    for (const p of group) own[p] = 1;
    const thick = distance(own, w, h, 0);
    if (group.filter((p) => thick[p]! > FACE_THICK).length > group.length * FACE_THICK_SHARE) continue;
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
    if (t >= PEN_RAMP && Math.hypot(d[0]! - t * axis[0], d[1]! - t * axis[1], d[2]! - t * axis[2]) <= PEN_AXIS) ramp.push([t, i]);
  }
  ramp.sort((a, b) => b[0] - a[0]);
  const end = ramp.slice(0, Math.max(PEN_MIN, Math.ceil(ramp.length * PEN_END)));
  if (end.length < PEN_MIN || end[end.length >> 1]![0] < PEN_REACH) return common;
  const pen = medianRgb(px, end.map(([, i]) => i));
  // a low-contrast colour's own jpeg noise stretches 25% along a short axis: the pen must also be clearly another colour
  return Math.abs(pen[0] - common[0]) + Math.abs(pen[1] - common[1]) + Math.abs(pen[2] - common[2]) >= FACE_APART ? pen : common;
}

/**
 * Width (px) of the margin `glyphMask` traces beyond the box: the outline and art that reach the margin's outer edge are not lettering, and lettering that pokes
 * out of a box that sits off its glyphs (detector boxes sat ~20 px off the glyphs of a 26k px page) is still found.
 */
const GLYPH_MARGIN = 24;
/**
 * How far (px) a component of the second pass may lie outside the text box and still be lettering: the ink-colour pass matches the black bubble outline too, whose
 * anti-aliased stroke breaks into fragments that never reach the outer edge, and they lie right at the box.
 */
const GLYPH_WITHIN = 4;
/** A leftover component is a dot or accent (kept with the glyphs) when it is at most this many px wide and tall. THIN. */
const DOT_SIZE = 10;
/** A dot is compact: its longer side at most this many times its shorter (hatching strokes and outline fragments are thin and elongated and stay). THIN. */
const DOT_ASPECT = 2.5;
/** A dot fills its bounding box: at least this share of it is ink (a thin diagonal stroke does not). THIN. */
const DOT_FILL = 0.4;
/** How far (px) from the kept glyphs' extent a dot may lie and still go with them ("¡¿" above the box): a floating mark belongs to its letters only when it sits near them. */
const DOT_NEAR = 12;
/**
 * The bar for "strong ink" in `glyphMask`'s mostly-ink gate, as a share of the STRONGEST ink, not `strongBar`'s 90th percentile: for black lettering in a white
 * halo over speed lines the percentile bar fell so low that the halo counted as strong.
 */
const GLYPH_BAR = 0.4;
/**
 * Share of the padded box that strong ink may fill before `bg` is taken to come from outside a differently coloured panel (a dark game-UI box on a pink gradient:
 * nothing was erased and the English was drawn over the original); the pale glow of pink lettering filled 55% of its bubble, so only strong ink counts.
 */
const MOSTLY_INK = 0.5;
/**
 * The factor of `tol` (INK) by which the traced face colour must differ from the surface: ink barely unlike the surface means the real glyphs joined an outline or
 * panel through their glow and were kept, only the glow would be erased (pink streaks under near-white English).
 */
const BG_UNLIKE = 2;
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
 * `pale`: skip the `BG_UNLIKE` gate and return the trace whose ink is barely unlike the surface too (`haloedGlyphs` adds the pieces of it that touch its retrace).
 * `split`: a component that reaches the margin's outer edge keeps what a 3×3 opening leaves of it (see `unlinked`), for the retry of a unit nothing else traced.
 */
export function glyphMask(px: Pixels, w: number, h: number, b: Box, bg: Rgb, ignore: Box[] = [], tol = INK, margin = GLYPH_MARGIN, pale = false, split = false): Traced | null {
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
  // The components of candidate mask `m` that are glyphs, per the rules above, as a new mask; everything else is left out. `within`: only components lying inside
  // the text box — the ink-colour pass matches the black bubble outline too, whose anti-aliased stroke breaks into fragments that never reach the outer edge. 5×5
  // neighbourhood: bridges the 1 px gaps JPEG leaves in thin outline strokes, whose loose fragments otherwise passed for glyphs and were cut out of the outline.
  const glyphs = (m: Uint8Array, within = false) => {
    const kept: number[][] = [], rest: number[][] = [];
    let gx1 = bw, gy1 = bh, gx2 = -1, gy2 = -1;
    const atEdge = (c: { x1: number; y1: number; x2: number; y2: number }) => c.x1 === 0 || c.y1 === 0 || c.x2 === bw - 1 || c.y2 === bh - 1;
    // Lettering joined to the outline by a line up to 2 px thick (the faint ghost of a panel edge across a balloon, a tail's antialiasing) would be dropped whole with it: what a 3×3 opening
    // leaves of such a component is traced instead (the thin link is gone; the outline itself is 3 px or more, stays one piece with the edge and is dropped below).
    const unlinked = (comp: number[]) => {
      const mine = new Uint8Array(m.length), open = new Uint8Array(m.length);
      for (const p of comp) mine[p] = 1;
      for (const p of comp) {
        const x = p % bw, y = (p - x) / bw;
        if (x === 0 || y === 0 || x === bw - 1 || y === bh - 1) continue;
        let solid = true;
        for (let dy = -1; dy <= 1 && solid; dy++) for (let dx = -1; dx <= 1 && solid; dx++) solid = mine[p + dy * bw + dx] === 1;
        if (solid) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) open[p + dy * bw + dx] = 1;
      }
      return components(open, bw, bh, 2).comps;
    };
    for (const comp of components(m, bw, bh, 2).comps.flatMap((w) => (split && atEdge(extent(w, bw)) ? unlinked(w) : [w]))) { // not tuned: reach 2 is the 5×5 neighbourhood that bridges 1 px JPEG gaps (geometry)
      const c = extent(comp, bw);
      if (atEdge(c)) continue; // reaches the outer edge: an outline or art
      if (!comp.some((p) => { const x = p % bw, y = (p / bw) | 0; return x >= lx && x < rx && y >= ly && y < ry; })) { rest.push(comp); continue; }
      if ((c.x1 < lx && c.x2 >= rx) || (c.y1 < ly && c.y2 >= ry) || (within && (c.x1 < lx - GLYPH_WITHIN || c.x2 >= rx + GLYPH_WITHIN || c.y1 < ly - GLYPH_WITHIN || c.y2 >= ry + GLYPH_WITHIN))) continue;
      kept.push(comp);
      gx1 = Math.min(gx1, c.x1); gx2 = Math.max(gx2, c.x2); gy1 = Math.min(gy1, c.y1); gy2 = Math.max(gy2, c.y2);
    }
    // dots and accents float free of their letters ("¡¿" above the box): small compact leftovers near the glyphs go
    // too; hatching strokes and outline fragments are thin and elongated, and stay
    for (const comp of rest) {
      const c = extent(comp, bw), cw = c.x2 - c.x1 + 1, ch = c.y2 - c.y1 + 1;
      const dot = cw <= DOT_SIZE && ch <= DOT_SIZE && Math.max(cw, ch) <= DOT_ASPECT * Math.min(cw, ch) && comp.length >= cw * ch * DOT_FILL;
      if (gx2 >= 0 && dot && c.x2 >= gx1 - DOT_NEAR && c.x1 <= gx2 + DOT_NEAR && c.y2 >= gy1 - DOT_NEAR && c.y1 <= gy2 + DOT_NEAR) kept.push(comp);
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
  const bar = GLYPH_BAR * ds.reduce((m, d) => Math.max(m, d), 0), inner = ds.filter((d) => d >= bar).length;
  // glyphs are a minority of their padded box; mostly strong "ink" means `bg` came from outside a differently coloured
  // panel (a dark game-UI box on a pink gradient: nothing was erased and the English was drawn over the original).
  // Strong only: the pale glow around pink lettering filled 55% of its bubble.
  if (inner > (rx - lx) * (ry - ly) * MOSTLY_INK) return null;
  const ink = glyphs(cand);
  const strong: number[] = [];
  for (let p = 0; p < ink.length; p++) if (ink[p]) strong.push(p);
  const inkC = faceColor(px, bw, bh, strong, at, bg, false);
  // ink barely unlike the surface: the real glyphs joined an outline or panel through their glow and were kept, only
  // the glow would be erased (pink streaks under near-white English)
  if (!inkC || (!pale && Math.abs(inkC[0] - bg[0]) + Math.abs(inkC[1] - bg[1]) + Math.abs(inkC[2] - bg[2]) < BG_UNLIKE * tol)) return null;
  // second pass: the pen colour itself, wherever the surface behind it changes. The pen, not the commonest colour: thin
  // lettering's commonest colour is mid-gray antialiasing, and pixels near it include a faint gray bubble outline, whose
  // fragments inside the box were then erased as "lettering" and grown into the outline and the art beyond it.
  const pen = faceColor(px, bw, bh, strong, at, bg) ?? inkC;
  const more = glyphs(candidates((i) => dist(px, i, pen) <= tol && dist(px, i, bg) > tol), true);
  for (let p = 0; p < ink.length; p++) if (more[p]) ink[p] = 1;
  return { ink: pen, base: inkC, lineH: lineHeight(ink, bw, bh, iy2 - iy1), mask: { x: x1, y: y1, w: bw, h: bh, m: ink } };
}

/**
 * Fewest pixels of `b` beyond the traced ink (and beyond its 2 px growth) that are `INK` more extreme than the ink for the trace to count as having latched onto
 * the wrong structure: a stray speck or a JPEG-ringing pixel is not black strokes left over.
 */
const EXTREMES_MIN = 24;
/**
 * The share of the box's area that the leftover extreme pixels must reach when that is more than `EXTREMES_MIN` (a big box is allowed proportionally more specks);
 * `0.02 * w * h` keeps its operand order.
 */
const EXTREMES_SHARE = 0.02;
/**
 * Whether pixels of `b` outside `g.mask` (grown 2 px) are clearly more extreme than the traced ink, on its side of `ref`:
 * black strokes left over by a "grey" ink mean the trace latched onto the wrong structure. Art darker than real black
 * ink cannot exist, so correct traces of black or white lettering are never flagged. Judged by the commonest ink colour
 * (`base`), not the pen: the decision to retrace must not depend on how the English will be coloured.
 */
export function leavesExtremes(px: Pixels, w: number, h: number, b: Box, g: Traced, ref: Rgb, ignore: Box[], tol = INK): boolean {
  const base = g.base ?? g.ink, covered = dilate(g.mask, 2), dark = luma(...base) < luma(...ref), ink = luma(...base); // not tuned: 2 px growth of the traced mask (geometry)
  let n = 0;
  for (let y = Math.max(0, b.y1); y < Math.min(h, b.y2); y++)
    for (let x = Math.max(0, b.x1); x < Math.min(w, b.x2); x++) {
      const cx = x - covered.x, cy = y - covered.y;
      if (cx >= 0 && cy >= 0 && cx < covered.w && cy < covered.h && covered.m[cy * covered.w + cx]) continue;
      const i = (y * w + x) * 4, l = luma(px[i]!, px[i + 1]!, px[i + 2]!);
      if ((dark ? l < ink - tol : l > ink + tol) && !inAny(x, y, ignore)) n++;
    }
  return n >= Math.max(EXTREMES_MIN, EXTREMES_SHARE * (b.x2 - b.x1) * (b.y2 - b.y1));
}

/**
 * The share of the box's pixels, lightest first (then darkest), whose median colour is the halo's tone (a lone bright spot is no halo, a quarter of the box is
 * more than a halo).
 */
const TONE_SHARE = 0.15;
/**
 * L1 distance (levels) of the box's lightest or darkest tone from the ring colour below which the ring already is that tone and the retrace would repeat the first
 * trace. THIN.
 */
const TONE_NEW = 20;
/**
 * The halo is grown `round(GROW_K * area / edge)` px (about two stroke widths: stroke width = 2 × area / perimeter of the traced face), at most `GROW_MAX`: a halo
 * is a ring about a stroke wide, scale-free and unaffected by the column layout. `area / edge` is at least 1 (every edge pixel is a mask pixel), so the growth is
 * at least 4 px and the old floor `Math.max(3,...)` never decided: deleted, (b) unreachable: a traced face has area ≥ 1 (glyphMask returns null without ink), a
 * non-empty mask has an edge pixel (its first pixel has no neighbour above), so `4 * area / edge ≥ 4 > 3`.
 */
const GROW_K = 4;
/** Most px the halo grows (a wide stroke's halo is not the page). Mutation (7 / 9): 1 unit (box, patch / box, style, patch) on ≥1 of 3
 * erase pages each (suite 1 page, 6 / 4 changes). Test `rules-pixels-a1 "the halo grows"`. */
const GROW_MAX = 8;
/**
 * Share of the box's edge within `tol` of a dark tone above which that tone is the dark surround/art (a plate), not a halo of the lettering: a halo is a ring
 * round the faces, while a dark plate or foliage reaches the edge of the box.
 */
const HALO_BORDER = 0.3;
/**
 * Lettering with a halo over textured art: the ring around the box is a mix of tones, not a surface, and tracing against its median ties the dark face, its light
 * halo and any dark art touching the halo into one blob that is dropped as art (no mask), or leaves only the halo's fragments read as an ink of the wrong colour.
 * The halo is a surface of its own around the face, so trace against the box's lightest (then darkest) tone instead, and take the halo (pixels of that tone within
 * a few px of the face) with it. `first` is the ordinary trace against `ring`: kept unless it is missing or leaves clearly more extreme pixels untraced, so
 * lettering that already traces cleanly is unchanged. Glow lettering (a white core in a coloured glow, over a gradient): the ordinary trace is the whole
 * lettering, but its commonest ink colour is the glow's pale outskirts, which `glyphMask`'s gate (`BG_UNLIKE`) takes for glow fragments, so `first` is missing;
 * and the tone retrace takes the lightest tone, the white core, for the surface: it traces only the part of the glow that stands out of the gradient and reaches
 * the cores through the tone pixels beside it (grown at most `GROW_MAX`; the rim round a core is no tone). Wherever the glow fades into the surface the cores are
 * left outside the mask. So when `first` is missing, the pieces of the ordinary trace the gate dropped (`glyphMask(..., pale)`: pixels far from the surface, rims
 * and cores that stand out included) that touch the retrace are added to it, and the holes the two enclose, the cores the glow surrounds, are filled. Only that
 * case changes: the mask grows, the ink colour stays the retrace's. No cut-off: the touch reach is one pixel.
 */
export function haloedGlyphs(px: Pixels, w: number, h: number, b: Box, ring: Rgb, ignore: Box[], first: Traced | null, tol = INK): Traced | null {
  if (first && !leavesExtremes(px, w, h, b, first, ring, ignore, tol)) return first;
  const idx: number[] = [];
  for (let y = Math.max(0, b.y1); y < Math.min(h, b.y2); y++)
    for (let x = Math.max(0, b.x1); x < Math.min(w, b.x2); x++) if (!inAny(x, y, ignore)) idx.push((y * w + x) * 4);
  idx.sort((p, q) => luma(px[p]!, px[p + 1]!, px[p + 2]!) - luma(px[q]!, px[q + 1]!, px[q + 2]!));
  const part = (a: number[]) => medianRgb(px, a), k = Math.floor(idx.length * TONE_SHARE);
  if (!k) return first;
  const bx1 = Math.max(0, b.x1), by1 = Math.max(0, b.y1), bx2 = Math.min(w, b.x2), by2 = Math.min(h, b.y2);
  let border = 0;
  for (let x = bx1; x < bx2; x++) for (const y of [by1, by2 - 1]) if (y >= 0 && y < h) border++;
  for (let y = by1; y < by2; y++) for (const x of [bx1, bx2 - 1]) if (x >= 0 && x < w) border++;
  for (const tone of [part(idx.slice(-k)), part(idx.slice(0, k))]) {
    if (Math.abs(tone[0] - ring[0]) + Math.abs(tone[1] - ring[1]) + Math.abs(tone[2] - ring[2]) <= TONE_NEW) continue; // the ring already is that tone
    if (luma(tone[0], tone[1], tone[2]) < TONE.faceDark && border) {
      let on = 0;
      for (let x = bx1; x < bx2; x++) for (const y of [by1, by2 - 1]) if (y >= 0 && y < h && dist(px, (y * w + x) * 4, tone) <= tol) on++;
      for (let y = by1; y < by2; y++) for (const x of [bx1, bx2 - 1]) if (x >= 0 && x < w && dist(px, (y * w + x) * 4, tone) <= tol) on++;
      if (on >= HALO_BORDER * border) continue; // a dark ground reaching the box's edge is no halo of the faces
    }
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
    const steps = Math.min(GROW_MAX, Math.round((GROW_K * area) / (edge || 1))); // not tuned: `edge || 1` guards an empty mask, which a traced face never is
    for (let step = 0; step < steps; step++) {
      const grown = dilate(m, 1), next = grown.m.slice();
      for (let p = 0; p < next.length; p++) if (next[p] && !m.m[p] && dist(px, ((m.y + ((p / m.w) | 0)) * w + m.x + (p % m.w)) * 4, tone) > tol) next[p] = 0; // not tuned: 4 is the RGBA stride
      m = { ...m, m: next };
    }
    // the plain trace that the gate of `glyphMask` dropped (its ink is pale: the glow's outskirts, and glyphs too faint for the tone) goes with it
    const plain = first ? null : glyphMask(px, w, h, b, ring, ignore, tol, GLYPH_MARGIN, true);
    if (plain) {
      // only the pieces of it that touch the retrace's own mask: a glow surrounds its cores, speckle and chains of the art round the lettering do not
      const u = m.m.slice();
      for (const comp of components(plain.mask.m, m.w, m.h, 1).comps) if (comp.some((q) => m.m[q])) for (const q of comp) u[q] = 1;
      m = { ...m, m: filled(u, m.w, m.h) };
    }
    return { ...g, mask: m };
  }
  return first;
}

/**
 * Margin of `outlinedLetters`' window: the box (the OCR's) grown by this many px on each side, because the outline of a letter reaches past the tight box. A face
 * cut by the window's edge touches the border and is dropped, so the pad also decides which faces count: one ending 5 px past the box is traced, one ending 6 px
 * past is not. There is no decision value (a size).
 */
const OUTLINE_PAD = 6;
/**
 * Luma cut-offs (0-255, the byte of `luma`) of outlined lettering. `faceDark`: a pixel under it is dark face; `faceLight`: over it is light face; `ringOfDark`:
 * the outline round a dark face is over it; `ringOfLight`: the outline round a light face is under it. One scale, the outer thirds at 85 and 170 on both
 * polarities, four ids because a face must lie clear of the middle and an outline beyond it. THIN.
 */
const TONE = { faceDark: 85, faceLight: 170, ringOfDark: 170, ringOfLight: 85 };
/**
 * A piece of face tone is lettering when its stroke (twice its area over its perimeter px) is at least `min` px (a hairline of art is thinner) and at most
 * `maxShare` of the box's short side (a block of art is thicker), and it has `minArea` px (a speck of tone is none). THIN.
 */
const FACE_STROKE = { min: 2.5, maxShare: 0.3 }, FACE_MIN_AREA = 12;
/**
 * Where the outline is looked for: the Chebyshev distance of a pixel from the piece, `near` to `far` px (the antialiasing next to a face is at 1, the outline of a
 * letter at 2-4; thinner or wider outlines are art, and the same `far` bounds the search window round the piece). Integer distances, so no gap: 1 px is the
 * fringe, 2 the first outline px.
 */
const OUTLINE_RING = { near: 2, far: 4 };
/**
 * A piece is lettering when at least this share of the pixels `OUTLINE_RING` away from it is outline tone (an art line or a pane has half its surround in the
 * face's own tone). THIN.
 */
const RING_SHARE = 0.75;
/**
 * The opposite-tone ring round light faces is the dark background/plate, not the lettering's own outline, when its pixels within `INK` of the ring tone connect to
 * the faces, reach the window's edge, and cover at least this share of the window: an outline is a bounded band round the faces, while a dark plate or foliage
 * behind white lettering fills the box. Light faces only: dark faces on light paper are the common black-with-white-halo lettering, where white paper and the halo
 * merge and this fill test cannot tell them apart.
 */
const RING_BACKGROUND = 0.3;
/** Face pixels of both polarities' lettering in one box: below this the box has none (a few faces by chance in art). THIN. */
const FACE_TOTAL = 24;
/**
 * Luma cut-offs of the outline's extent, looser than `TONE` because the outline fades: round a light face it grows through pixels under `light`, round a dark one
 * through pixels over `dark`.
 */
const GROW_TONE = { light: 140, dark: 115 };
/**
 * Outline thickness is measured by walks from a face's edge through outline tone: a walk that has not ended within `RUN_CAP` px runs into a band of art and is no
 * outline (not counted).
 */
const RUN_CAP = 12;
/** The outline grows at least this many px even when the faces' own edges have no outline run (an antialiasing fringe over the outline tone makes the walk end at 0). */
const THICK_MIN = 2;
/**
 * Lettering drawn as a plain face inside a thick contrasting outline (white letters in a black outline, or the reverse) over
 * busy art, where there is no surface to compare with: the faces are the connected pieces of the light (or dark) tone, not
 * touching the box's edge, a few px thick (hairlines and big areas are art), whose surround 2-4 px out is the opposite tone
 * (the outline; art lines and panes have no such ring). Returns the faces plus their outline (the opposite tone within the
 * outline's own measured thickness), or null when fewer than a handful of face pixels qualify. Tried for both polarities;
 * the larger wins.
 */
export function outlinedLetters(px: Pixels, w: number, h: number, b: Box, ignore: Box[] = []): Traced | null {
  const x1 = Math.max(0, b.x1 - OUTLINE_PAD), y1 = Math.max(0, b.y1 - OUTLINE_PAD), x2 = Math.min(w, b.x2 + OUTLINE_PAD), y2 = Math.min(h, b.y2 + OUTLINE_PAD), bw = x2 - x1, bh = y2 - y1;
  const at = (p: number) => ((y1 + ((p / bw) | 0)) * w + x1 + (p % bw)) * 4;
  const lum = new Uint8Array(bw * bh);
  for (let p = 0; p < lum.length; p++) { const i = ((y1 + ((p / bw) | 0)) * w + x1 + (p % bw)) * 4; lum[p] = luma(px[i]!, px[i + 1]!, px[i + 2]!); }
  const shortSide = Math.min(b.x2 - b.x1, b.y2 - b.y1);
  const { near, far } = OUTLINE_RING, none = far + 1;
  /** The piece's 2..4 px band is mostly the opposite tone: one qualification shared by the faces and the thin pieces near them. */
  const ringed = (comp: number[], id: number, label: Int32Array, ring: (v: number) => boolean) => {
    const c = extent(comp, bw);
    let dark = 0, seen = 0;
    for (let y = Math.max(0, c.y1 - far); y <= Math.min(bh - 1, c.y2 + far); y++)
      for (let x = Math.max(0, c.x1 - far); x <= Math.min(bw - 1, c.x2 + far); x++) {
        const p = y * bw + x;
        if (label[p] === id) continue;
        // Chebyshev distance `near`..`far` (OUTLINE_RING) from the piece: its own outline, not the antialiasing next to it
        let d = none;
        for (let r = 1; r <= far && d === none; r++) for (let dy = -r; dy <= r && d === none; dy++) for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const nx = x + dx, ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < bw && ny < bh && label[ny * bw + nx] === id) { d = r; break; }
        }
        if (d < near || d > far) continue;
        seen++;
        if (ring(lum[p]!)) dark++;
      }
    return seen > 0 && dark >= RING_SHARE * seen;
  };
  /** Extent and stroke width of a piece (twice area over perimeter px), shared by the faces and the thin pieces near them. */
  const shape = (comp: number[], on: Uint8Array) => {
    let edge = 0;
    for (const p of comp) { const x = p % bw; if (!x || x === bw - 1 || p < bw || p >= on.length - bw || !on[p - 1] || !on[p + 1] || !on[p - bw] || !on[p + bw]) edge++; }
    return { c: extent(comp, bw), stroke: (2 * comp.length) / Math.max(1, edge) };
  };
  let best: { faces: Uint8Array; n: number; light: boolean; on: Uint8Array; label: Int32Array; comps: number[][] } | null = null;
  for (const light of [true, false]) {
    const face = (v: number) => (light ? v > TONE.faceLight : v < TONE.faceDark), ring = (v: number) => (light ? v < TONE.ringOfLight : v > TONE.ringOfDark);
    const on = lum.map((v) => +face(v)), { label, comps } = components(on, bw, bh, 1, true), faces = new Uint8Array(bw * bh);
    let total = 0;
    for (const [k, comp] of comps.entries()) {
      const { c, stroke } = shape(comp, on);
      if (c.x1 === 0 || c.y1 === 0 || c.x2 === bw - 1 || c.y2 === bh - 1 || stroke < FACE_STROKE.min || stroke > FACE_STROKE.maxShare * shortSide || comp.length < FACE_MIN_AREA) continue;
      if (ringed(comp, k + 1, label, ring)) { for (const p of comp) faces[p] = 1; total += comp.length; }
    }
    if (total >= FACE_TOTAL && (!best || total > best.n)) best = { faces, n: total, light, on, label, comps }; // not tuned: `total > best.n` compares two measured sums, the polarity with more face pixels wins
  }
  if (!best) return null;
  const { faces, light, on, label, comps } = best, ring = (v: number) => (light ? v < GROW_TONE.light : v > GROW_TONE.dark);
  const facesMask: Mask = { x: x1, y: y1, w: bw, h: bh, m: faces }, idx: number[] = [];
  for (let p = 0; p < faces.length; p++) if (faces[p]) idx.push(at(p));
  // Light faces on a dark ring: the ring's tone from the 2..4 px band, then the pixels within INK of it connected to the faces. A tone
  // reaching the window's edge and filling RING_BACKGROUND of the window is the background/plate the faces sit on, not an outline.
  let background = false;
  if (light) {
    const outer = dilate(facesMask, far).m, inner = dilate(facesMask, near - 1).m, band: number[] = [];
    for (let p = 0; p < faces.length; p++) if (outer[p] && !inner[p] && !faces[p] && lum[p]! < TONE.ringOfLight) band.push(at(p));
    if (band.length) {
      const tone = medianRgb(px, band), onTone = new Uint8Array(bw * bh);
      for (let p = 0; p < onTone.length; p++) {
        if (faces[p]) continue;
        const i = at(p);
        if (Math.abs(px[i]! - tone[0]) + Math.abs(px[i + 1]! - tone[1]) + Math.abs(px[i + 2]! - tone[2]) <= INK) onTone[p] = 1;
      }
      let n = 0, edge = false;
      for (const comp of components(onTone, bw, bh, 1, true).comps) {
        if (!comp.some((p) => { const x = p % bw; return (x > 0 && faces[p - 1]) || (x < bw - 1 && faces[p + 1]) || (p >= bw && faces[p - bw]) || (p + bw < faces.length && faces[p + bw]); })) continue;
        n += comp.length;
        if (!edge) edge = comp.some((p) => { const x = p % bw, y = (p - x) / bw; return x === 0 || y === 0 || x === bw - 1 || y === bh - 1; });
      }
      background = edge && n >= RING_BACKGROUND * bw * bh;
    }
  }
  // the outline's thickness: how far the opposite tone runs out from the faces' edge (runs that end within `RUN_CAP` px; a run into a
  // black band of the art never ends)
  const runs: number[] = [];
  for (let p = 0; p < faces.length; p++) {
    if (!faces[p]) continue;
    const x = p % bw, y = (p - x) / bw;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= bw || ny >= bh || faces[ny * bw + nx]) continue;
      let r = 0;
      while (r < RUN_CAP) { const qx = x + dx * (r + 1), qy = y + dy * (r + 1); if (qx < 0 || qy < 0 || qx >= bw || qy >= bh || !ring(lum[qy * bw + qx]!)) break; r++; }
      if (r < RUN_CAP) runs.push(r);
    }
  }
  const thick = Math.max(THICK_MIN, median(runs));
  const mask = new Uint8Array(bw * bh);
  let s: Mask = { x: x1, y: y1, w: bw, h: bh, m: faces.slice() };
  mask.set(faces);
  // An outline grows round the faces; a plate/background is left as the ground the faces sit on.
  if (!background) for (let step = 0; step < thick + 1; step++) {
    const grown = dilate(s, 1).m;
    for (let p = 0; p < grown.length; p++) if (grown[p] && !s.m[p] && !ring(lum[p]!)) grown[p] = 0;
    s = { ...s, m: grown };
  }
  // On a dark plate/background behind light faces, hairline ruby (white kana) has no outline of its own and the face stroke filter dropped
  // it: a thin piece of the same light face tone near the faces, not touching the window edge, with the same qualifying ring band, is lettering too.
  if (background && light) {
    const close = dilate(facesMask, GLYPH_MARGIN).m, qring = (v: number) => v < TONE.ringOfLight;
    for (const [k, comp] of comps.entries()) {
      if (comp.length < 2 || comp.some((p) => faces[p])) continue;
      const { c, stroke } = shape(comp, on);
      if (c.x1 === 0 || c.y1 === 0 || c.x2 === bw - 1 || c.y2 === bh - 1 || stroke >= FACE_STROKE.min || !comp.some((p) => close[p])) continue;
      if (ringed(comp, k + 1, label, qring)) for (const p of comp) s.m[p] = 1;
    }
  }
  for (let p = 0; p < mask.length; p++) if (s.m[p] && !inAny(x1 + (p % bw), y1 + ((p / bw) | 0), ignore)) mask[p] = 1;
  const ink = medianRgb(px, idx);
  return { ink, lineH: lineHeight(faces, bw, bh, b.y2 - b.y1), mask: { x: x1, y: y1, w: bw, h: bh, m: mask }, faces: { x: x1, y: y1, w: bw, h: bh, m: faces } };
}

/** The fewest rows of a run that make a text line (`lineHeightOf`): a shorter run of rows holding ink is a speck, a serif or an underline. */
const LINE_RUN_MIN = 3;
/**
 * Line height from per-row ink counts: each run of rows holding at least `floor` ink is a candidate line (runs under `LINE_RUN_MIN` rows are specks), and the line
 * height is the median of the runs' lengths WEIGHTED BY THEIR INK, so a crack, a frame's edge or a few strokes of art the trace took count by their pixels, not
 * one vote each (one vote each: lettering slanted over a plum screen with a frame parallel to it had 3 specks beside the one run of its 72 rows, a line height of
 * 5, so the erase mask grew 1 px instead of 4 and left the dark ring of every letter, and the English cap and outline share were computed from 5). No cut-off: for
 * runs of equal ink it is the plain median (the upper one of two, as before). 0 if none.
 */
function lineHeightOf(rowInk: number[], floor: number): number {
  const runs: [rows: number, ink: number][] = [];
  let run = 0, ink = 0;
  for (const n of [...rowInk, 0]) {
    if (n >= floor) { run++; ink += n; }
    else { if (run >= LINE_RUN_MIN) runs.push([run, ink]); run = 0; ink = 0; }
  }
  // ink-weighted median of the run lengths: a run counts by its pixels
  const total = runs.reduce((a, r) => a + r[1], 0);
  let acc = 0, line = 0;
  for (const [rows, ink] of runs.slice().sort((a, b) => a[0] - b[0])) { acc += ink; if (acc * 2 > total) { line = rows; break; } } // not tuned: the weighted median, where the ink passes half
  return line;
}
/**
 * A row counts as a gap when its ink is under 15% of the busiest row's (and under 2 px), not a fixed share of the width: dense chat lines touch (ascenders,
 * descenders, JPEG noise), and with a fixed threshold the whole block read as one giant line.
 */
const INK_FLOOR = { min: 2, share: 0.15 };
/** A row counts as a gap when its ink is under 15% of the busiest row's, not a fixed share of the width: dense chat lines touch
 * (ascenders, descenders, JPEG noise), and with a fixed threshold the whole block read as one giant line. */
const inkFloor = (rowInk: number[]) => Math.max(INK_FLOOR.min, Math.max(0, ...rowInk) * INK_FLOOR.share);

/** Line height from the row projection of a w × h mask (see `lineHeightOf`); `fallback` when no run of rows is a line. */
export function lineHeight(m: Uint8Array, w: number, h: number, fallback: number): number {
  const rowInk = new Array<number>(h).fill(0);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rowInk[y]! += m[y * w + x]!;
  return lineHeightOf(rowInk, inkFloor(rowInk)) || fallback;
}

/**
 * Margin of `artMask`'s window: the box grown by this many px each side, so lettering a little outside the OCR's box is traced; a mark 7 px past the box is in the
 * mask, one 8 px past is not. A size, no decision value; erase path only.
 */
const ART_PAD = 8;
/**
 * The window of the running median that stands for the art behind lettering in `artMask`: radius `share` of the window's short side, within `min`..`max` px.
 * Strokes thinner than the window's half are lettering; a stroke over `r` px thick takes over the median and is left as art. `max`: a bar 19 px wide in a 100 px
 * box is traced, one 22 px wide is not; `share`: in a 50 px window a bar 15 px wide is traced, one 16 px wide is not; `min` reaches only a box cut by the page's
 * edge (any other window is at least 16 px, 0.3 of it rounds to 5): a 5 px bar at the left edge of a page is traced with 5, lost with the 3 of the plain share.
 * All three are sizes, no decision value; erase path only.
 */
const ART_RADIUS = { min: 5, max: 20, share: 0.3 };
/**
 * The ΔE76 (Lab) that a pixel must differ from the median of the window round it to count as lettering (`delta`), and the larger difference of the pixels whose
 * colour is the lettering's own (`strong`: inside the box, they pick the ink colour; none means no lettering).
 */
const ART_DELTA = 6, ART_STRONG = 15;
/**
 * Enclosed gaps of the mask (the counter of a letter, the middle of a thick stroke) join it when they hold at most `max(min, share * the window)` px, so an
 * outline that closes a whole balloon is not turned into lettering. `min`: holes of 143 px are filled, of 156 not, in a window of 2576 px; `share`: in a 216 px
 * window 900 px are filled, 960 not.
 */
const ART_HOLE = { min: 150, share: 0.02 };
/**
 * The mask is lettering when it holds at least `min` px (one speck dilates to 9 px, two marks to 12) and at most `maxShare` of the window (hatching or a dark
 * patch dilates to nearly all of it). THIN.
 */
const ART_N = { min: 12, maxShare: 0.7 };

/**
 * Lettering over art, where there's no surface colour to compare with: pixels of `b` (grown by `ART_PAD`) that differ by more than
 * ΔE `ART_DELTA` from the per-channel median of the window around them. Strokes are thinner than the window, so the
 * median is the art behind them; art edges and lines inside the box come along (the inpainter rebuilds them). Enclosed
 * gaps (counters, the middle of thick strokes) are filled. Null if nothing, or most of the box, differs.
 * `bg`: the surface colour around the box, to pick the lettering's own colour out of the mask.
 */
export function artMask(px: Pixels, w: number, h: number, b: Box, bg: Rgb, ignore: Box[] = []): Traced | null {
  const x1 = Math.max(0, b.x1 - ART_PAD), y1 = Math.max(0, b.y1 - ART_PAD), x2 = Math.min(w, b.x2 + ART_PAD), y2 = Math.min(h, b.y2 + ART_PAD), bw = x2 - x1, bh = y2 - y1;
  // Guards the size: a box under 4 px a side is a strip of the page, not a place for lettering, yet three 1 px bars across a 3 px
  // strip dilate into a 27 px mask that passes `n >= 12`, and the strip would be erased. Never fired on the 50-page suite; kept for it.
  if (bw < 4 || bh < 4) return null; // not tuned: guard against degenerate input, a window under 4 px is a strip of the page
  const r = Math.max(ART_RADIUS.min, Math.min(ART_RADIUS.max, Math.round(Math.min(bw, bh) * ART_RADIUS.share)));
  const rgb = [0, 1, 2].map(() => new Uint8Array(bw * bh));
  // Huang's running median: one 256-bin histogram per row start, slid one column at a time
  for (let c = 0; c < 3; c++) { // not tuned: the RGB channels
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
    if (d <= ART_DELTA) continue;
    cand[p] = 1;
    // the lettering's colour comes from inside its own box: the rectangle's margin holds bubble outline and neighbouring art
    if (d >= ART_STRONG && x1 + x >= b.x1 && x1 + x < b.x2 && y1 + y >= b.y1 && y1 + y < b.y2) strong.push(p);
  }
  // Enclosed gaps (letter counters, the middle of thick strokes) join the mask only when small: an outline or hatching
  // that closes a whole balloon must not turn its interior, and the outline with it, into "lettering".
  const m = dilate({ x: x1, y: y1, w: bw, h: bh, m: cand }, 1).m, maxHole = Math.max(ART_HOLE.min, bw * bh * ART_HOLE.share), outer = exterior(m, bw, bh);
  for (const hole of components(m.map((v, p) => +(!v && !outer[p])), bw, bh, 1, true).comps) if (hole.length <= maxHole) for (const q of hole) m[q] = 1;
  const n = m.reduce((a, v) => a + v, 0);
  const ink = faceColor(px, bw, bh, strong, (p) => ((y1 + ((p / bw) | 0)) * w + x1 + (p % bw)) * 4, bg);
  if (!ink || n < ART_N.min || n > bw * bh * ART_N.maxShare) return null;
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
 * How many px of ringing `rubyInk` takes beside a furigana column's own ink: the mask is padded by this much, grown in this many 1 px steps, and a grown pixel
 * must lie within this many px of a ruby box (one number for three sites, they were three literal 2s). It separates the glow and antialiasing of the ruby column,
 * which is erased with it, from the art beyond, which is left.
 */
const RUBY_HALO = 2;
/**
 * Furigana in `boxes` (OCR's ruby columns beside the lettering): the pixels inside a box on the pen's side of the
 * surface `bg` (`pen` darker or lighter than it), plus up to `RUBY_HALO` px of their own halo (pixels as far off the surface on the
 * other side). Only the box's ink is taken, never art beyond it. Null if none.
 */
export function rubyInk(px: Pixels, w: number, h: number, boxes: Box[], bg: Rgb, pen: Rgb, ignore: Box[] = [], tol = INK): Mask | null {
  if (!boxes.length) return null;
  const x = Math.max(0, Math.min(...boxes.map((b) => b.x1)) - RUBY_HALO), y = Math.max(0, Math.min(...boxes.map((b) => b.y1)) - RUBY_HALO);
  const mw = Math.min(w, Math.max(...boxes.map((b) => b.x2)) + RUBY_HALO) - x, mh = Math.min(h, Math.max(...boxes.map((b) => b.y2)) + RUBY_HALO) - y;
  if (mw <= 0 || mh <= 0) return null;
  const lbg = luma(...bg), dark = luma(...pen) < lbg, m = new Uint8Array(mw * mh), at = (p: number) => ((y + ((p / mw) | 0)) * w + x + (p % mw)) * 4;
  const side = (p: number) => { const i = at(p); return dist(px, i, bg) > tol ? (luma(px[i]!, px[i + 1]!, px[i + 2]!) < lbg) === dark ? 1 : -1 : 0; };
  const inBox = (p: number, r: number) => { const gx = x + (p % mw), gy = y + ((p / mw) | 0); return !inAny(gx, gy, ignore) && boxes.some((b) => gx >= b.x1 - r && gx < b.x2 + r && gy >= b.y1 - r && gy < b.y2 + r); };
  for (let p = 0; p < m.length; p++) if (inBox(p, 0) && side(p) === 1) m[p] = 1;
  if (!m.includes(1)) return null;
  let s: Mask = { x, y, w: mw, h: mh, m };
  for (let step = 0; step < RUBY_HALO; step++) {
    const grown = dilate(s, 1).m;
    for (let p = 0; p < grown.length; p++) if (grown[p] && !s.m[p] && !(inBox(p, RUBY_HALO) && side(p) === -1)) grown[p] = 0;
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

// not tuned: sRGB → CIELAB (D65) conversion, the standard constants (IEC 61966-2-1, CIE 1976)
const linear = Float64Array.from({ length: 256 }, (_, i) => i / 255 <= 0.04045 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4);
function lab(c: Rgb): Rgb {
  const r = linear[c[0]]!, g = linear[c[1]]!, b = linear[c[2]]!;
  const f = (v: number) => v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116; // not tuned: CIE 1976 constants
  const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
  const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
  const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/** How far a surface model (a constant colour, or the quadratic plane of `smoothSurface`) may be from the pixels it stands in for. THIN. */
const SURFACE_P95 = 2.5, SURFACE_P99 = 5;
/** Do the errors `es` (ΔE76) of a surface model stay within the surface budget? p95 and p99 are the elements at ⌊0.95 n⌋ and ⌊0.99 n⌋ of the
 * sorted errors (the meaning of the two names, not cut-offs). False when there are none. */
function withinBudget(es: number[]): boolean {
  es.sort((a, b) => a - b);
  return es[Math.floor(es.length * 0.95)]! <= SURFACE_P95 && es[Math.floor(es.length * 0.99)]! <= SURFACE_P99;
}

/**
 * The evidence a constant fill needs before `flatSurface` trusts its samples: `samples`, at least this many (one white ring pixel that survived `ignore` over
 * texture is not a surface); `tile`, a tile of the 3×3 grid of the box votes only with this many (fewer say nothing of their tile); `tiles`, at least this many
 * voting tiles (64 white samples in one tile say nothing of the rest of the mask, which may cross shading). Each separates a surface seen from several places from
 * one seen from a few: the rest goes to the plane or the inpainter. THIN.
 */
const FLAT_EVIDENCE = { samples: 32, tile: 4, tiles: 2 } as const;
/** Constant fill needs distributed evidence, not just a majority colour: the samples (`idx`, RGBA offsets in a `w`-wide image, taken
 * round or inside the box `b`) must agree with their median, and so must the median of each 3×3 tile of `b` holding samples; gradients
 * and translucent art go to inpainting. The evidence guards are `FLAT_EVIDENCE`; the tile medians are held to `SURFACE_P95` of the
 * global one (996 white samples and 4 black ones that are another tile's whole evidence pass the global percentiles). */
function flatSurface(px: Pixels, w: number, idx: number[], b: Box): Rgb | null {
  if (idx.length < FLAT_EVIDENCE.samples) return null;
  const color = medianRgb(px, idx), base = lab(color), off = (c: Rgb) => delta(lab(c), base);
  const errors: number[] = [], tiles = Array.from({ length: 9 }, () => [] as number[]);
  for (const i of idx) {
    errors.push(off([px[i]!, px[i + 1]!, px[i + 2]!]));
    const p = i / 4, tx = Math.min(2, Math.max(0, Math.floor(((p % w) - b.x1) * 3 / Math.max(1, b.x2 - b.x1)))), ty = Math.min(2, Math.max(0, Math.floor((Math.floor(p / w) - b.y1) * 3 / Math.max(1, b.y2 - b.y1)))); // not tuned: the 3×3 tile grid
    tiles[ty * 3 + tx]!.push(i);
  }
  const occupied = tiles.filter((t) => t.length >= FLAT_EVIDENCE.tile);
  return occupied.length >= FLAT_EVIDENCE.tiles && withinBudget(errors) && !occupied.some((t) => off(medianRgb(px, t)) > SURFACE_P95) ? color : null;
}

/** Smooth RGB surface in mask-local normalised (u, v): coefficients of 1, u, v, uv, u², v² per channel. */
export type Plane = Rgb[];
const basis = (u: number, v: number) => [1, u, v, u * v, u * u, v * v];
const evalSurface = (plane: Plane, u: number, v: number): Rgb => {
  const f = basis(u, v), out: Rgb = [0, 0, 0];
  for (let c = 0; c < 3; c++) out[c] = Math.max(0, Math.min(255, Math.round(f.reduce((a, x, k) => a + x * plane[k]![c]!, 0)))); // not tuned: RGB channels, byte range
  return out;
};

/**
 * What `smoothSurface` needs before it trusts a quadratic plane: `wall`, a pixel with R+G+B under this (mean level under 50) is an outline or panel line and, with
 * the 2 px round it, ends the surface (what lies beyond is other art); `samples`, at least this many training and as many held-out pixels; `tile`, a 3×3 tile is
 * judged only with this many held-out pixels; `tiles`, at least this many judged tiles. THIN.
 */
const SMOOTH_PLANE = { wall: 150, samples: 64, tile: 8, tiles: 4 } as const;
/**
 * How far (ΔE76, `delta` of the median) the 3 px just outside the mask may lie from the plane fitted to the ring beyond them. The fit skips those 3 px (the
 * lettering's glow and antialiasing sit there), but they are still the surface the plane is painted over: when their median is another colour, the lettering sits
 * on art the ring beyond does not describe, and the plane paints a patch of the wrong surface over it. The case: white lettering on a dark hatched strip as wide
 * as the mask, so the only pixels the fit may sample (the dark hatching is wall, `SMOOTH_PLANE.wall`) are the white margin beyond the strip; the plane came out
 * white and the English was lettered on a white blotch. Pass = plane kept (`median <= SMOOTH_BESIDE`), over = refused: the net repaints the lettering from the art
 * around it.
 */
const SMOOTH_BESIDE = 20;
/**
 * Smooth background behind a glyph mask: a quadratic RGB surface fitted to the unmasked pixels within 9 px (the 3 px next to the mask, where lettering glow sits,
 * and near-black outline pixels are not samples). The evidence it needs is `SMOOTH_PLANE`. `ignore` pixels (watermarks) are skipped.
 */
export function smoothSurface(px: Pixels, w: number, s: Mask, ignore: Box[]): Plane | null {
  const inner = dilate(s, 3).m, around = dilate(s, 9).m, K = 6, n = s.w * s.h;
  // outlines and panel lines (near-black, plus their antialiasing) bound the surface: pixels beyond them belong to other art
  const dark = new Uint8Array(n);
  for (let p = 0; p < n; p++) { const i = ((s.y + Math.floor(p / s.w)) * w + s.x + (p % s.w)) * 4; dark[p] = +(px[i]! + px[i + 1]! + px[i + 2]! < SMOOTH_PLANE.wall); }
  const wall = dilate({ ...s, m: dark }, 2).m;
  // the connected part of the ring that touches the mask's neighbourhood
  const ok = new Uint8Array(n), seed = dilate(s, 4).m;
  for (let p = 0; p < n; p++) ok[p] = +(around[p]! && !inner[p] && !wall[p] && !inAny(s.x + (p % s.w), s.y + Math.floor(p / s.w), ignore));
  const reach = connected(ok, s.w, s.h, seed);
  const samples: { u: number; v: number; color: Rgb; tile: number }[] = [], train: number[] = [], held: number[] = [];
  for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) {
    if (!reach[y * s.w + x]) continue;
    const i = ((s.y + y) * w + s.x + x) * 4;
    const tile = Math.min(2, Math.floor(y * 3 / s.h)) * 3 + Math.min(2, Math.floor(x * 3 / s.w)); // not tuned: the 3×3 tile grid
    ((x + y) % 2 ? train : held).push(samples.length);
    samples.push({ u: x / s.w, v: y / s.h, color: [px[i]!, px[i + 1]!, px[i + 2]!], tile });
  }
  // Guards the evidence: a surface fitted to fewer than `SMOOTH_PLANE.samples` training and held-out pixels (a ring left by `ignore`
  // boxes, a mask at the page edge) can pass the tile test on a few patches while the parts it never sampled cover different art.
  if (train.length < SMOOTH_PLANE.samples || held.length < SMOOTH_PLANE.samples) return null;
  const fit = (indices: number[]): Plane | null => {
    const a = Array.from({ length: K }, () => new Float64Array(K + 3));
    for (const i of indices) {
      const q = samples[i]!, f = basis(q.u, q.v);
      for (let r = 0; r < K; r++) {
        for (let c = 0; c < K; c++) a[r]![c]! += f[r]! * f[c]!;
        for (let c = 0; c < 3; c++) a[r]![K + c]! += f[r]! * q.color[c]!; // not tuned: RGB channels (here and in the next lines)
      }
    }
    for (let col = 0; col < K; col++) {
      let pivot = col;
      for (let r = col + 1; r < K; r++) if (Math.abs(a[r]![col]!) > Math.abs(a[pivot]![col]!)) pivot = r;
      [a[col], a[pivot]] = [a[pivot]!, a[col]!];
      const d = a[col]![col]!;
      if (Math.abs(d) < 1e-9) return null; // not tuned: singular-pivot guard of the least-squares solve
      for (let k = col; k < K + 3; k++) a[col]![k]! /= d;
      for (let r = 0; r < K; r++) {
        if (r === col) continue;
        const f = a[r]![col]!;
        for (let k = col; k < K + 3; k++) a[r]![k]! -= f * a[col]![k]!; // not tuned: K + 3 columns = the 6 coefficients' system plus 3 RGB right-hand sides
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
  const occupied = tiles.filter((t) => t.length >= SMOOTH_PLANE.tile);
  if (occupied.length < SMOOTH_PLANE.tiles) return null;
  for (const es of occupied) if (!withinBudget(es)) return null;
  // the 3 px beside the mask (skipped by the fit) must be the surface the plane stands in for: see `SMOOTH_BESIDE`
  const beside: number[] = [];
  for (let p = 0; p < n; p++) {
    if (!inner[p] || s.m[p]) continue;
    const x = p % s.w, y = (p - x) / s.w;
    if (inAny(s.x + x, s.y + y, ignore)) continue;
    const i = ((s.y + y) * w + s.x + x) * 4;
    beside.push(delta(lab([px[i]!, px[i + 1]!, px[i + 2]!]), lab(evalSurface(plane, x / s.w, y / s.h))));
  }
  return beside.length && median(beside) > SMOOTH_BESIDE ? null : plane;
}

export function paintPlane(px: Pixels, w: number, s: Mask, plane: Plane) {
  for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) {
    if (!s.m[y * s.w + x]) continue;
    const i = ((s.y + y) * w + s.x + x) * 4, c = evalSurface(plane, x / s.w, y / s.h);
    px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2];
  }
}

/**
 * How wide (px) the ring of pixels round the glyph mask is whose colours `maskRing` takes as the surface. Separates the surface the lettering sits on (the ring:
 * past the glyph's own antialiasing, inside the 8 px of faint halo `soak` then takes) from the art beyond. It was a default parameter nobody passed (clean.ts
 * calls `maskRing(px, w, grown, ignore)`), so a parameter was dropped for this constant.
 */
const MASK_RING = 4;
/** Flat surface colour in the `MASK_RING` px ring around `s` (minus `ignore`), or null when spatial samples show structure. */
export function maskRing(px: Pixels, w: number, s: Mask, ignore: Box[] = []): Rgb | null {
  const around = dilate(s, MASK_RING).m, idx: number[] = [];
  for (let p = 0; p < around.length; p++) {
    if (!around[p] || s.m[p] || inAny(s.x + (p % s.w), s.y + ((p / s.w) | 0), ignore)) continue;
    idx.push(((s.y + ((p / s.w) | 0)) * w + s.x + (p % s.w)) * 4);
  }
  const b = bounds(s);
  return b ? flatSurface(px, w, idx, b) : null;
}

/** In how many directions `openSurface` looks: 32 rays lie 3 px apart at 15 px, so no straight line that runs under the lettering slips between two of them, and a set of them is one number. Not tuned. */
const OPEN_DIRS = 32;
/**
 * The pixels of the hole `s` where there is nothing to rebuild, only plain surface to fill in, whatever art touches the hole elsewhere, and the colour of each (`rgb`, three bytes a pixel of `s`).
 * What lies just outside a piece of the hole is art when it is further than `SURFACE_P99` from the median there. From an open pixel no direction leads out to art: a line that goes on under the lettering
 * is met along itself (the page's edge and `ignore` say nothing; a quarter of the directions, what the corner of a page leaves, must say something; the colour is the mean of what they meet). And it sees no two separate places of that art at
 * a right angle or more: a curve from one to the other that turns by less than a semicircle (a balloon's outline) passes only where they are seen so.
 */
export function openSurface(px: Pixels, w: number, h: number, s: Mask, ignore: Box[]): { open: Mask; rgb: Uint8Array } {
  const m = new Uint8Array(s.m.length), rgb = new Uint8Array(s.m.length * 3), W = s.w + 2, H = s.h + 2; // one pixel round the mask's rectangle, so that no ray leaves the grid
  const HOLE = 1, PLAIN = 2, ART = 3, state = new Uint8Array(W * H), at = (q: number) => ((s.y - 1 + ((q / W) | 0)) * w + s.x - 1 + (q % W)) * 4;
  for (let p = 0; p < s.m.length; p++) if (s.m[p]) state[(((p / s.w) | 0) + 1) * W + (p % s.w) + 1] = HOLE;
  const turn = (2 * Math.PI) / OPEN_DIRS, quarter = OPEN_DIRS / 4, rays = Array.from({ length: OPEN_DIRS }, (_, k) => Int32Array.from({ length: W + H }, (_, r) => Math.round(Math.sin(turn * k) * (r + 1)) * W + Math.round(Math.cos(turn * k) * (r + 1))));
  for (const piece of components(state.map((v) => +(v === HOLE)), W, H, MASK_RING).comps) {
    const rim = new Set<number>();
    for (const q of piece) for (const d of [-W - 1, -W, -W + 1, -1, 1, W - 1, W, W + 1]) if (state[q + d] !== HOLE) rim.add(q + d);
    const ring = [...rim].filter((q) => { const x = s.x - 1 + (q % W), y = s.y - 1 + ((q / W) | 0); return x >= 0 && y >= 0 && x < w && y < h && !inAny(x, y, ignore); });
    if (!ring.length) continue;
    const base = lab(medianRgb(px, ring.map(at))), touch = new Uint8Array(state.length);
    for (const q of ring) { const i = at(q), art = delta(lab([px[i]!, px[i + 1]!, px[i + 2]!]), base) > SURFACE_P99; state[q] = art ? ART : PLAIN; touch[q] = +art; }
    const places = components(touch, W, H, MASK_RING).comps;
    pixel: for (const q of piece) {
      const sum: Rgb = [0, 0, 0];
      let met = 0;
      for (const ray of rays) {
        let r = 0;
        while (state[q + ray[r]!] === HOLE) r++;
        const out = q + ray[r]!;
        if (state[out] === ART) continue pixel;
        if (state[out] === PLAIN) { met++; const i = at(out); for (let c = 0; c < 3; c++) sum[c]! += px[i + c]!; }
      }
      if (met < quarter) continue;
      const x0 = q % W, y0 = (q / W) | 0;
      if (places.length > 1) {
        // the directions each place is seen in, a bit each, and those that lie a right angle or more from any of them
        const seen = places.map((place) => place.reduce((bits, a) => bits | (1 << (Math.round(Math.atan2(((a / W) | 0) - y0, (a % W) - x0) / turn + OPEN_DIRS) % OPEN_DIRS)), 0));
        const far = seen.map((bits) => { let all = 0; for (let k = quarter; k <= OPEN_DIRS - quarter; k++) all |= (bits << k) | (bits >>> (OPEN_DIRS - k)); return all; });
        for (let a = 0; a < seen.length; a++) for (let b = a + 1; b < seen.length; b++) if (far[a]! & seen[b]!) continue pixel;
      }
      const p = (y0 - 1) * s.w + x0 - 1;
      m[p] = 1; for (let c = 0; c < 3; c++) rgb[p * 3 + c] = Math.round(sum[c]! / met);
    }
  }
  return { open: { ...s, m }, rgb };
}

/** `s` plus the pixels within `HALO` px of it that are within `tol` (default `PAPER`) per channel of the surface colour `c`: the noise and
 * faint halo around lettering on a flat surface, which a plain fill of just the glyphs leaves as ghosts. Both numbers are documented where
 * they are defined; `soak` has no cut-off of its own. */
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

/**
 * How far past the lettering `glowMask` looks for the end of a glow, in lines of its text (`lineH`): 1.5. The last three shells inside it stand for the surface
 * the fade ends in, so a fade still running there (`end > last - 3`) is no glow of the lettering.
 */
export const GLOW_REACH = 1.5;
/** The deepest shell of a glow is at least this many luma levels off the surface (pass = glow). */
const GLOW_MIN = 16;
/**
 * The deepest shell lies at most this many shells from the mask (pass = attached to the lettering: the fade starts at its edge). A deeper one is a ring of other
 * art (a bubble's outline with paper between it and the lettering) or a band of tone further out.
 */
const GLOW_CORE = 5;
/**
 * The fade's last shell is within this many levels of the surface (pass = the fade reached the surface, so the hole ends on it). A step edge (the lettering beside
 * a dark panel, a tone the far shells do not share) never gets there.
 */
const GLOW_REST = 8;
/**
 * Px the hole goes past the end of the ramp (a size). The ramp ends where its median stops approaching the surface, which is not where the net stops seeing it (2
 * off the surface at [1078,1110], 0 at [29,1250]); a hole that ends there keeps a faint ghost where each glyph was. THIN.
 */
const GLOW_PAD = 4;
/** The fewest pixels a shell of `glowMask` holds to have a median (a sliver at a page edge says nothing). A size guard, not a pass/fail on any unit. Test: clean.test.ts "a glow attached to the lettering ...". */
const GLOW_SHELL = 32;
/**
 * `s` (lettering the net will repaint) grown to the end of its glow. A blur or shadow round the lettering fades into the art over a few px; a hole that stops
 * inside the fade hands the net a ramp to extend inward, and it paints a dark (or pale) smear where each glyph was. The fade is read from the pixels: the median
 * luma of each shell of pixels `k` px from `s` (chamfer distance, k = 1 to `GLOW_REACH` lines of text, `lineH`) against the surface beyond it (the median of the
 * last three shells). The shell farthest from the surface is the glow's core. It is a glow when the core is at least `GLOW_MIN` levels off the surface
 * (`GLOW_MIN`), within `GLOW_CORE` shells of the mask (attached to the lettering) and its ramp approaches the surface shell by shell until within `GLOW_REST` of
 * it, inside the reach; the mask then grows to the end of the ramp plus `GLOW_PAD`. Lettering with no glow (every shell at the surface), a gradient (a shell's
 * median is its mid value), a step edge and a ring of art beyond paper are returned unchanged. Speed lines and tone are thin or speckled: the median ignores them.
 */
export function glowMask(px: Pixels, w: number, h: number, s: Mask, lineH: number, ignore: Box[] = []): Mask {
  const R = Math.round(GLOW_REACH * lineH);
  if (R < 4) return s; // not tuned: a reach under 4 px holds no ramp (guard)
  const x = Math.max(0, s.x - R), y = Math.max(0, s.y - R), W = Math.min(w, s.x + s.w + R) - x, H = Math.min(h, s.y + s.h + R) - y;
  const m = new Uint8Array(W * H);
  for (let p = 0; p < s.m.length; p++) if (s.m[p]) m[(s.y + ((p / s.w) | 0) - y) * W + s.x + (p % s.w) - x] = 1;
  const d = distance(m, W, H, 1), shells: number[][] = Array.from({ length: R + 1 }, () => []);
  for (let q = 0; q < d.length; q++) {
    const k = Math.ceil(d[q]!);
    if (k < 1 || k > R) continue;
    const px0 = x + (q % W), py0 = y + ((q / W) | 0);
    if (inAny(px0, py0, ignore)) continue;
    const i = (py0 * w + px0) * 4;
    shells[k]!.push(luma(px[i]!, px[i + 1]!, px[i + 2]!));
  }
  let last = 0;
  while (last < R && shells[last + 1]!.length >= GLOW_SHELL) last++;
  if (last < 4) return s; // not tuned: with fewer than 4 shells there is no ramp and no surface beyond it (guard, same bound as the reach)
  const med = shells.map((a) => (a.length ? median(a) : 0));
  const surface = median(med.slice(last - 2, last + 1)), off = (k: number) => Math.abs(med[k]! - surface); // not tuned: the last three shells stand for the surface
  let core = 1;
  for (let k = 2; k <= last; k++) if (off(k) > off(core)) core = k;
  let end = core;
  while (end < last && off(end + 1) < off(end)) end++;
  if (core > GLOW_CORE || off(core) < GLOW_MIN || off(end) >= GLOW_REST || end > last - 3) return s; // not tuned: the last three shells are the surface the fade is measured against
  const grown = new Uint8Array(W * H);
  for (let q = 0; q < d.length; q++) if (d[q]! <= end + GLOW_PAD) grown[q] = 1;
  return { x, y, w: W, h: H, m: grown };
}

/**
 * The search window of `flatCaption` round a free text: this many px (`min`) or this share of the text's own size (`share`, per side), whichever is larger. A
 * caption that ends inside the window, with a closed flat rectangle round the text, gets its box as the lettering room; one that ends beyond it keeps the normal
 * art layout ("search one text-sized margin"). The flood then works in the window grown by 24 px (`flatInterior`'s crop), so a caption is found up to `min` + 24
 * px (or `share` + 24) from the text.
 */
const CAPTION_SEARCH = { min: 64, share: 0.5 } as const;
/**
 * How far (px) beyond a caption container the frame is looked for (`flatCaption`'s `frame`): the longest stroke plus antialiasing a frame may have. A cap, not a
 * pass/fail: the measured run stops at the paper beyond the frame.
 */
const FRAME_REACH = 12;
/**
 * A bounded flat rectangular caption's layout `area` (a frame round the lettering, whatever its colour) and its paper `color`, never an erase mask. Unbounded paper/art stays unconstrained.
 * The lettering is inside the container: `outside` is the rest of the page as boxes (the frame itself, its rounded corners included), which `clean.ts` keeps its trace and erase out of.
 * `frame`: the part of `outside` within the frame's reach of the container (the frame itself, its corners): no other unit's erase may reach it. Not the container: a frame may hold several lettering boxes.
 */
export function flatCaption(px: Pixels, w: number, h: number, text: Box): { area: Box; color: Rgb; outside: Box[]; frame: Box[] } | null {
  // ponytail: search one text-sized margin; captions with more empty space keep the normal art layout.
  const mx = Math.max(CAPTION_SEARCH.min, (text.x2 - text.x1) * CAPTION_SEARCH.share), my = Math.max(CAPTION_SEARCH.min, (text.y2 - text.y1) * CAPTION_SEARCH.share);
  const search = { x1: Math.max(0, Math.floor(text.x1 - mx)), y1: Math.max(0, Math.floor(text.y1 - my)), x2: Math.min(w, Math.ceil(text.x2 + mx)), y2: Math.min(h, Math.ceil(text.y2 + my)) };
  const interior = flatInterior(px, w, h, search, [text], [], PAPER, true), area = interior && bounds(interior.mask);
  if (!interior || !area) return null;
  const { x, y, w: mw, m } = interior.mask, outside: Box[] = [{ x1: 0, y1: 0, x2: w, y2: area.y1 }, { x1: 0, y1: area.y2, x2: w, y2: h }, { x1: 0, y1: area.y1, x2: area.x1, y2: area.y2 }, { x1: area.x2, y1: area.y1, x2: w, y2: area.y2 }];
  // inside its bounds, each row's runs the container leaves out (the arcs of a rounded frame), equal runs of consecutive rows one box
  let above = new Map<string, Box>();
  for (let r = area.y1; r < area.y2; r++) {
    const row = new Map<string, Box>();
    for (let c = area.x1; c < area.x2; c++) {
      if (m[(r - y) * mw + c - x]) continue;
      let e = c;
      while (e + 1 < area.x2 && !m[(r - y) * mw + e + 1 - x]) e++;
      const key = `${c}:${e}`, box = above.get(key) ?? { x1: c, y1: r, x2: e + 1, y2: r };
      if (!above.has(key)) outside.push(box);
      box.y2 = r + 1;
      row.set(key, box);
      c = e;
    }
    above = row;
  }
  // the frame: outward from the middle of each side, the run of pixels unlike the paper (its stroke and antialiasing); the widest of the four sides
  const mx2 = (area.x1 + area.x2) >> 1, my2 = (area.y1 + area.y2) >> 1;
  let reach = 0;
  for (const [u0, v0, du, dv] of [[area.x1 - 1, my2, -1, 0], [area.x2, my2, 1, 0], [mx2, area.y1 - 1, 0, -1], [mx2, area.y2, 0, 1]] as const) {
    let run = 0;
    for (let k = 0; k < FRAME_REACH; k++) {
      const u = u0 + du * k, v = v0 + dv * k;
      if (u < 0 || v < 0 || u >= w || v >= h) break;
      if (dist(px, (v * w + u) * 4, interior.color) > PAPER) run = k + 1; else if (run) break;
    }
    reach = Math.max(reach, run);
  }
  const grown = { x1: area.x1 - reach, y1: area.y1 - reach, x2: area.x2 + reach, y2: area.y2 + reach };
  const frame = outside.map((b) => ({ x1: Math.max(b.x1, grown.x1), y1: Math.max(b.y1, grown.y1), x2: Math.min(b.x2, grown.x2), y2: Math.min(b.y2, grown.y2) })).filter((b) => b.x2 > b.x1 && b.y2 > b.y1);
  return { area, color: interior.color, outside, frame };
}

/**
 * The free-text room `room` (the lettering's box grown by the pipeline, where its flat surround leaves room) cut back to the paper: the first row (column) beyond `text` of which at least `share` of the pixels over `text`'s extent
 * are over `SOFT` from the paper colour `bg` is drawing (a band of art, a panel line, another text) and ends the room there on that side, `air` px short of it (never inside `text`).
 */
export function paperRoom(px: Pixels, w: number, h: number, box: Box, room: Box, bg: Rgb, share: number, air: number): Box {
  const text = { x1: Math.floor(box.x1), y1: Math.floor(box.y1), x2: Math.ceil(box.x2), y2: Math.ceil(box.y2) };
  const art = (at: (k: number) => number, n: number) => { let on = 0; for (let k = 0; k < n; k++) { const i = at(k); if (Math.max(Math.abs(px[i]! - bg[0]), Math.abs(px[i + 1]! - bg[1]), Math.abs(px[i + 2]! - bg[2])) > SOFT) on++; } return on >= share * n; };
  const nx = Math.max(0, Math.min(w, text.x2) - Math.max(0, text.x1)), ny = Math.max(0, Math.min(h, text.y2) - Math.max(0, text.y1)), x0 = Math.max(0, text.x1), y0 = Math.max(0, text.y1);
  const row = (y: number) => art((k) => (y * w + x0 + k) * 4, nx), col = (x: number) => art((k) => ((y0 + k) * w + x) * 4, ny);
  let { x1, y1, x2, y2 } = room;
  for (let y = text.y1 - 1; y >= room.y1; y--) if (row(y)) { y1 = Math.min(text.y1, y + 1 + air); break; }
  for (let y = text.y2; y < room.y2; y++) if (row(y)) { y2 = Math.max(text.y2, y - air); break; }
  for (let x = text.x1 - 1; x >= room.x1; x--) if (col(x)) { x1 = Math.min(text.x1, x + 1 + air); break; }
  for (let x = text.x2; x < room.x2; x++) if (col(x)) { x2 = Math.max(text.x2, x - air); break; }
  return { x1, y1, x2, y2 };
}

/**
 * The largest channel difference (levels) from the paper colour that a gradient, screentone, soft edge or ghost line stays within and an outline, lettering or
 * line art exceeds. Four sites, one question ("is this still faint paper?"): `layoutRoom` calls a pixel crisp (a wall for the column repair) when it is over SOFT
 * from `bg`, and `flatInterior` floods the loose flood within SOFT of the paper colour, whose extra over the strict `PAPER` flood is what `LOOSE_GROW` reads as
 * shading (`SOFT.flood`; a caption uses `PAPER + CAPTION_LOOSE` instead). THIN.
 */
export const SOFT = 70;

/**
 * The flood's own staircase, in px: the 1 px erosion (`erode(shut, 1)`) the flood leaves round every speck, glyph and outline. Two sites in `layoutRoom`: (1)
 * unset pixels in a column between two pixels of the flooded interior: a run this long or shorter is left alone (a run beside lettering the trace filled is no
 * such staircase: it is a crack of the lettering's own gaps, paper like any other); (2) a pixel of a shade band within this many px of the flood in its row is the
 * ring along an outline, not part of a band, and stays out.
 */
const STAIRCASE = 1;

/**
 * The widest run of unset pixels, in px, that still counts as paper when English is laid out in a balloon: `layoutRoom` fills a run of up to this many between
 * interior pixels of a column (a longer one only where it is a shade of the paper, see there), `interiorSpans` joins runs of a row split by a gap of up to this
 * many (a speck of ringing, a glyph's antialiasing the flood left out), and `REPAIR_GAIN` counts the repair in multiples of it. It was two separate defaults of 8
 * (`reach`, `bridge`); there is no evidence for either alone, so they are one number.
 */
const BRIDGE = 8;

/**
 * The largest per-channel difference (levels) from a flat colour that is still the same paper: JPEG noise and a gradient's slope, not an outline or lettering.
 * Sites: the strict flood of `flatInterior` (`<=`) and the caption flood of `flatCaption`, the `dark` ink of `detach` and the `inkPixels` of `INK_SHARE` (`>`),
 * and `soak`'s faint halo (`>`, slice B). Fifth site, `layoutRoom`'s shade (`PAPER.shade`, `<=`): a run of unset pixels in a column is the same paper as the
 * interior pixel at its end when none is over this from it. THIN.
 */
const PAPER = 25;

/**
 * The share of the detector box (its area) that the flooded interior may hold inside the box of a bubble: `[min, max]`. A flood of under a quarter of the box is a
 * sliver (a closed pocket of the lettering, a counter) and the rest of the box is not paper; over 1.1 times the box the interior is another region than the
 * detection (a 40×40 box in a closed 44×44 paper region, ratio 1.21, would repaint the strip round it).
 */
const BOX_FILL = [0.25, 1.1] as const;

/** A bubble's flooded interior and its colour. `shape`: the paper is not flat, so the mask is for layout only, never painted. */
export type Interior = { mask: Mask; color: Rgb; shape?: true };

/**
 * How many tries `bubbleInterior` makes when the flood leaks: try `gap` 1..LEAK_CLOSE, each time with the outline thickened by `gap - 1` more px (closing a gap up
 * to 2×gap px wide), so at most 3 extra px. THIN.
 */
const LEAK_CLOSE = 4;

/**
 * The flat interior of a speech bubble, to be painted over in one colour: the bubble's colour is the commonest in
 * its lettering boxes `texts` (glyphs are the minority), flooded 4-connected from them within `tol` per channel and
 * bounded by the outline (a crop `CROP` px wider than the detector box; the page edge is a wall too, so a bubble cut by
 * it still closes). Whatever the flood can't reach but the outside can't either (glyphs, counters) is interior
 * too; glyphs touching the outline stay (they're joined to the outside), and so does the outline. Null, and the
 * caller inpaints the glyphs instead, unless the interior is plainly one flat colour in a closed outline:
 * - the flood leaks far past the box (outline gap) or fills a sliver of it, or more than the box (`BOX_FILL`);
 * - a much looser flood (`SOFT`) finds a lot more (`LOOSE_GROW`): a gradient, screentone or soft edge, not a crisp outline (unless that flood got
 *   out past the box: a hatched or dotted outline, which leaves only the `shape`, see below; or the glow of the lettering walled the strict flood
 *   in, which the last retry crosses, see `glow` in `flatInterior`);
 * - crisp ink (over `SOFT`) is over `INK_SHARE` of it, or a lettering box barely lies inside it (`COVER`).
 * The interior is eroded by 1 px so the outline's anti-aliasing is never touched. `color`: median of that sample.
 * Where only the flat-colour test fails, or the ink is over `INK_SHARE` only by its tint (everything about the shape held), the interior comes
 * back as `shape`: lettering may be laid out in it, nothing may be painted over it. So it does where lettering joined to the outline walls the
 * paper between its strokes off, so that no flat interior is found (`COVER`): the last try floods again through the lettering's own boxes
 * (`cross`, see `flatInterior`), every other check as before, and what it finds is only ever a `shape` (the strokes in the boxes are no paper to paint).
 */
export function bubbleInterior(px: Pixels, w: number, h: number, bubble: Box, texts: Box[], others: Box[] = [], tol = PAPER, detected: Box = bubble): Interior | null {
  // An outline with gaps (dotted, sketchy, a broken corner) lets the flood out into the panel. When the flood leaked, try
  // again with the outline thickened by 1-3 more px (closing gaps up to 2×gap px wide); every check still has to pass.
  const leak = { leaked: false };
  const crossed = () => {
    for (let gap = 1; gap <= LEAK_CLOSE; gap++) {
      leak.leaked = false;
      const found = flatInterior(px, w, h, bubble, texts, others, tol, false, gap, leak, false, false, true, detected);
      if (found || !leak.leaked) return found;
    }
    return null;
  };
  for (let gap = 1; gap <= LEAK_CLOSE; gap++) {
    leak.leaked = false;
    const found = flatInterior(px, w, h, bubble, texts, others, tol, false, gap, leak, false, false, false, detected);
    if (found) return found;
    if (!leak.leaked) return crossed();
  }
  // Still no interior: the loose flood found much more, because of a soft outline (`soft` in `flatInterior`) or because the glow of the lettering walled the
  // strict flood in (`glow`).
  for (const [soft, glow] of [[true, false], [false, true]] as const)
    for (let gap = 1; gap <= LEAK_CLOSE; gap++) {
      const found = flatInterior(px, w, h, bubble, texts, others, tol, false, gap, leak, soft, glow, false, detected);
      if (found) return found;
    }
  return crossed();
}

/**
 * The largest radius (px) of the disc `detach` fits to tell art from lettering: the radius grows from 1 while the disc still leaves more than `ART_INK` of the
 * glyph ink, so strokes thinner than 2×radius are lettering and thicker ink is art; 8 caps the growth.
 */
const ART_DISC = 8;

/**
 * The share of the glyph ink the opening disc may still leave (`detach`): while the eroded glyphs keep more than this share of their pixels the disc grows, so the
 * radius ends at the thickest stroke of the lettering. THIN.
 */
const ART_INK = 0.1;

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
  while (r < ART_DISC && count(morph(glyph, r, true)) > total * ART_INK) r++;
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

/**
 * How many times the typical size of a bubble's lettering (`drawings`: the longer side that half of its ink lies in pieces up to) both sides of a piece of ink
 * outside the lettering boxes must reach for it to be a drawing in the balloon, a small head or chibi face, and stay (pass = drawing). Lettering is glyph-sized
 * pieces; what the reader missed (a stray "…", a heart, a neighbour's glyph the flood reached) is about a glyph across; a head is a few glyphs. THIN.
 */
const DRAWING_SIDE = 1.5;

/**
 * The share of a piece of ink that must lie in a lettering box for it to be lettering (`drawings`; pass = lettering): lettering pokes a few px out of its detector
 * box, a drawing lies beside it. THIN.
 */
const LETTERING_SHARE = 0.5;

/**
 * How far from a drawing, in typical lettering sizes, a piece of ink outside the lettering boxes still goes with it (its eyes, its hair, the marks that point at
 * it): ink outside the boxes links when within this many sizes (rounded to px) of each other.
 */
const DRAWING_REACH = 0.5;

/**
 * The drawings in the flat interior `s` of a bubble (`room`: its detector box, nothing outside it is looked at: the flood leaks into a neighbouring balloon through a neck; paper `bg`;
 * `letters` the boxes of its lettering): the boxes of the ink that is no lettering. Painting the interior
 * flat is right for lettering, but a drawing floating on the paper (the small head of the speaker between the columns of a balloon) is
 * a hole of the flood like a glyph's counter, so it was filled with it. A piece of ink (8-connected) is lettering when `LETTERING_SHARE`
 * of it lies in the lettering boxes; the typical lettering size is the longer side that half of the lettering's ink lies in pieces up to (ink-weighted median: a thin
 * face breaks into small pieces that would pull a plain median down). A piece outside the boxes with both
 * sides `DRAWING_SIDE` times that or more is a drawing, together with every piece outside the boxes within `DRAWING_REACH` sizes
 * of it; the result is one tight box per drawing (never grown: the lettering beside a drawing must stay erasable). None without a
 * lettering piece to measure by.
 */
export function drawings(px: Pixels, w: number, s: Mask, bg: Rgb, letters: Box[], room: Box): Box[] {
  const on = new Uint8Array(s.m.length);
  for (let p = 0; p < on.length; p++) {
    const x = s.x + (p % s.w), y = s.y + ((p / s.w) | 0), i = (y * w + x) * 4;
    if (s.m[p] && x >= room.x1 && x < room.x2 && y >= room.y1 && y < room.y2) on[p] = +(Math.max(Math.abs(px[i]! - bg[0]), Math.abs(px[i + 1]! - bg[1]), Math.abs(px[i + 2]! - bg[2])) > PAPER);
  }
  const pieces = components(on, s.w, s.h, 1).comps, lettering = pieces.map((c) => c.filter((p) => inAny(s.x + (p % s.w), s.y + ((p / s.w) | 0), letters)).length >= c.length * LETTERING_SHARE);
  const side = pieces.map((c) => { const e = extent(c, s.w); return [e.x2 - e.x1 + 1, e.y2 - e.y1 + 1] as const; });
  const inked = pieces.flatMap((c, k) => (lettering[k] ? [[Math.max(...side[k]!), c.length] as const] : [])).sort((a, b) => a[0] - b[0]);
  const total = inked.reduce((t, [, n]) => t + n, 0);
  let size = 0, seen = 0;
  for (const [longer, n] of inked) { seen += n; if (!size && seen * 2 >= total) size = longer; }
  if (!size) return [];
  // The ink outside the lettering joins by pieces, not by pixels: a piece joins a drawing when one of its pixels lies within `reach` of one of the drawing's (Chebyshev, as `components`
  // links); a summed-area table of the drawing counts the drawing's pixels in the window round a pixel. A drawing is a piece with both sides `DRAWING_SIDE` sizes and what it grows to.
  const loose = pieces.flatMap((_, k) => (lettering[k] ? [] : [k])), reach = Math.round(DRAWING_REACH * size), W1 = s.w + 1, taken = new Set<number>(), groups: number[][] = [];
  const near = (group: number[]) => {
    const sat = new Int32Array(W1 * (s.h + 1)), mine = new Uint8Array(s.m.length);
    for (const k of group) for (const p of pieces[k]!) mine[p] = 1;
    for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) sat[(y + 1) * W1 + x + 1] = mine[y * s.w + x]! + sat[y * W1 + x + 1]! + sat[(y + 1) * W1 + x]! - sat[y * W1 + x]!;
    const within = (p: number) => {
      const x = p % s.w, y = (p - x) / s.w, x1 = Math.max(x - reach, 0), y1 = Math.max(y - reach, 0), x2 = Math.min(x + reach + 1, s.w), y2 = Math.min(y + reach + 1, s.h);
      return sat[y2 * W1 + x2]! - sat[y1 * W1 + x2]! - sat[y2 * W1 + x1]! + sat[y1 * W1 + x1]! > 0;
    };
    return loose.filter((j) => !taken.has(j) && pieces[j]!.some(within));
  };
  for (const k of loose) {
    if (taken.has(k) || Math.min(...side[k]!) < DRAWING_SIDE * size) continue;
    const group = [k];
    taken.add(k);
    for (let joined = near(group); joined.length; joined = near(group)) for (const j of joined) { taken.add(j); group.push(j); }
    groups.push(group);
  }
  return groups.sort((a, b) => Math.min(...a) - Math.min(...b)).map((g) => { const e = extent(g.flatMap((k) => pieces[k]!), s.w); return { x1: s.x + e.x1, y1: s.y + e.y1, x2: s.x + e.x2 + 1, y2: s.y + e.y2 + 1 }; });
}

/**
 * How far from a text box `growGlyphs` looks for the glyphs it cuts: a share of the box's longer side, on every side. A size, not a pass/fail value (a piece that
 * runs on to its edge is outline or art). The detector's box can stop a whole stroke short of a big or stylised glyph. The window has to hold the farthest tip:
 * that one lies at 0.10 of the longer side, so 0.2 leaves it room.
 */
const CUT_REACH = 0.2;
/**
 * A glyph tip lies further than this from the box (px) for `growGlyphs` to grow the box over it. The erase's trace reaches this far past a box already (`clean.ts`
 * pads the text box by 8 px, `GLYPH_MARGIN` adds 24): a glyph cut by less is traced whole, one cut by more touches the edge of the trace and goes for outline, so
 * it stays on the page; the OCR crop (a 15% margin) cuts it too, and `detach` calls a thick stroke running out of the lettering boxes art, so it is not erased
 * with the balloon's fill. THIN.
 */
const CUT_MIN = 32;
/**
 * `growGlyphs` takes a piece only when it holds at least this share of the box's ink (pass = a main part of the lettering): a big glyph is, a stray stroke of art
 * that half lies in the box and runs out of it is not. THIN.
 */
const CUT_SHARE = 0.02;
/**
 * `b` (a text box in a bubble) grown over the big glyphs it cuts. A piece of ink (8-connected, `components` reach 2, ink against the paper: the box's median colour, as the flood of `bubbleInterior` takes it) with at least `LETTERING_SHARE` of its pixels in
 * the box is lettering the box cut (`drawings` tells lettering from drawings by the same share: lettering pokes out of its box, art and outline lie beside it); it counts when it pokes further than `CUT_MIN` from the box and holds `CUT_SHARE` of the box's ink,
 * and the box grows to hold it whole. A piece that reaches the edge of the window (`CUT_REACH`) runs on past anything lettering would reach (the outline, art), however much of it lies in the box. The box returned is `b` itself when nothing grows. A box that is mostly
 * ink has no paper to measure against: left as it is.
 */
export function growGlyphs(px: Pixels, w: number, h: number, b: Box, ignore: Box[] = []): Box {
  const bx1 = Math.max(0, Math.round(b.x1)), by1 = Math.max(0, Math.round(b.y1)), bx2 = Math.min(w, Math.round(b.x2)), by2 = Math.min(h, Math.round(b.y2));
  if (bx2 <= bx1 || by2 <= by1) return b;
  const idx: number[] = [];
  for (let y = by1; y < by2; y += 2) for (let x = bx1; x < bx2; x += 2) if (!inAny(x, y, ignore)) idx.push((y * w + x) * 4); // not tuned: every second pixel is enough for a median
  if (!idx.length) return b;
  const paper = medianRgb(px, idx);
  if (idx.filter((i) => dist(px, i, paper) > INK).length > idx.length * MOSTLY_INK) return b;
  const reach = Math.round(CUT_REACH * Math.max(bx2 - bx1, by2 - by1)), x1 = Math.max(0, bx1 - reach), y1 = Math.max(0, by1 - reach), x2 = Math.min(w, bx2 + reach), y2 = Math.min(h, by2 + reach), ww = x2 - x1, wh = y2 - y1;
  const ink = new Uint8Array(ww * wh);
  for (let p = 0; p < ink.length; p++) {
    const x = x1 + (p % ww), y = y1 + ((p / ww) | 0);
    if (!inAny(x, y, ignore) && dist(px, (y * w + x) * 4, paper) > INK) ink[p] = 1;
  }
  let boxInk = 0;
  for (let y = by1; y < by2; y++) for (let x = bx1; x < bx2; x++) boxInk += ink[(y - y1) * ww + x - x1]!;
  let grown = { x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2 }, changed = false; // a side that does not grow keeps the detector's own (fractional) edge
  for (const comp of components(ink, ww, wh, 2).comps) { // not tuned: reach 2 is the 5×5 neighbourhood of `glyphMask` (bridges 1 px gaps)
    const e = extent(comp, ww), piece = { x1: x1 + e.x1, y1: y1 + e.y1, x2: x1 + e.x2 + 1, y2: y1 + e.y2 + 1 };
    if (e.x1 === 0 || e.y1 === 0 || e.x2 === ww - 1 || e.y2 === wh - 1) continue; // reaches the window's edge: outline or art
    if (Math.max(bx1 - piece.x1, by1 - piece.y1, piece.x2 - bx2, piece.y2 - by2) <= CUT_MIN) continue; // within what the trace reaches
    const inside = comp.filter((p) => { const x = x1 + (p % ww), y = y1 + ((p / ww) | 0); return x >= bx1 && x < bx2 && y >= by1 && y < by2; }).length;
    if (inside < LETTERING_SHARE * comp.length || inside < CUT_SHARE * boxInk) continue;
    grown = { x1: Math.min(grown.x1, piece.x1), y1: Math.min(grown.y1, piece.y1), x2: Math.max(grown.x2, piece.x2), y2: Math.max(grown.y2, piece.y2) };
    changed = true;
  }
  return changed ? grown : b;
}

/**
 * How far past the detector box the flood's crop reaches, in px per side (`flatInterior`): the outline of a bubble that the detector box cut short must still lie
 * inside it, and what lies beyond is not the bubble's. THIN.
 */
const CROP = 24;

/**
 * The least side (px) of the flood's crop: under it the page edge, which counts as a wall, closes the whole crop, so an isolated mark on a thin page would be "a
 * bubble" and erased.
 */
const MIN_CROP = 16;

/**
 * Where the flood is seeded, as a share of a lettering box's side from each edge: a box poking past a curved outline must not seed the panel outside it, so seeds
 * lie on a grid of 3 px within the middle (1 - 2×SEED_INSET) of the box.
 */
const SEED_INSET = 0.15;

/**
 * The slack (px) round the detector box inside which a flooded pixel counts as the balloon's own (`bx`, and the boxes of joined balloons `os`): what the flood
 * holds beyond it is a tail or a neck at best (`BEYOND`), and the gain of the loose flood is measured inside it (`LOOSE_GROW`). THIN.
 */
const BOX_SLACK = 2;

/**
 * How much looser than the paper tolerance the caption flood is: `flatCaption` floods a caption's rectangle within `PAPER + 10`, and what that finds beyond the
 * strict flood (`LOOSE_GROW`) is shading, where a bubble uses `SOFT` (a caption's edge can have less than SOFT of contrast, so only a modestly looser flood
 * rejects a tone step inside the rectangle).
 */
const CAPTION_LOOSE = 10;

/**
 * How much more the loose flood may hold than the strict one, inside the box: over this multiple of the strict area (`area`, in the detector box and the joined
 * balloons' boxes) the extra is shading, a gradient, a screentone or a soft edge, not a crisp outline, and the balloon is not flat (null; or the `shape` when the
 * extra is a soft outline, `BEYOND`). Separates a crisp-outlined balloon (loose ≈ strict) from a shaded or airbrushed one. THIN.
 */
const LOOSE_GROW = 1.2;

/** The share of the detector box (its area) that a flood may hold outside the box and the joined balloons' boxes. */
const BEYOND = 0.12;

/**
 * The share of the flooded interior (`area`) that may be ink (glyph pixels over `PAPER` from the paper, inside the eroded interior): over it the balloon holds a
 * drawing or heavy lettering, not paper with some glyphs, and painting it flat would erase them. Two readings of one number: when the ink over `SOFT` (crisp:
 * strokes, outlines, art) is over it, the interior is none (`null`, the glyphs are inpainted and the English is set in the lettering's box); when only the tint
 * between `PAPER` and `SOFT` takes it over (the glow of lettering: it is no drawing, but the paper under it is not flat) the balloon is still where the English
 * goes, so it comes back as the layout-only `shape` and the lettering is erased as before. THIN.
 */
const INK_SHARE = 0.35;

/**
 * The margin (px) at the search or page edge that a caption rectangle's bounds must clear (`flatCaption`): a component that reaches the edge of the search box is
 * closed by the edge, not by a caption boundary, so it says nothing about layout.
 */
const RECT_EDGE = 2;

/** The share of its bounds that a caption component must fill (`flatCaption`): ellipses, jagged balloons and art fill less and must not constrain layout. */
const RECT_FILL = 0.98;

/**
 * The share of a lettering box that the flooded interior must cover: ink joined to an outline or panel line, or a half-covered box, leaves source characters
 * behind and gives typesetting no room (the centre must also lie inside). THIN.
 */
const COVER = 0.6;

/**
 * How far (px) from a lettering box the paper may not be sampled for its colour (`flatInterior`): lettering and its glow (pink or black halos pass the flood
 * tolerance) are not the background.
 */
const NEAR_TEXT = 6;

/**
 * The fewest text-free samples (px) a paper colour is taken from: lettering that fills its balloon leaves none beyond `NEAR_TEXT`, so the flood 3 px clear of any
 * ink is sampled instead (the same flatness test still has to pass).
 */
const SAMPLE_MIN = 32;

function flatInterior(px: Pixels, w: number, h: number, bubble: Box, texts: Box[], others: Box[], tol: number, rectangle = false, gap = 1, leak?: { leaked: boolean }, allowSoft = false, glow = false, cross = false, detected: Box = bubble): Interior | null {
  const x1 = Math.max(0, bubble.x1 - CROP), y1 = Math.max(0, bubble.y1 - CROP), x2 = Math.min(w, bubble.x2 + CROP), y2 = Math.min(h, bubble.y2 + CROP);
  const cw = x2 - x1, ch = y2 - y1, n = cw * ch;
  // the crop side must reach `MIN_CROP` (an isolated mark on a thin page is no bubble)
  if (cw < MIN_CROP || ch < MIN_CROP) return null;
  const rgb = new Uint8Array(n * 3);
  for (let y = 0; y < ch; y++)
    for (let x = 0; x < cw; x++) { const i = ((y1 + y) * w + x1 + x) * 4, o = (y * cw + x) * 3; rgb[o] = px[i]!; rgb[o + 1] = px[i + 1]!; rgb[o + 2] = px[i + 2]!; }
  const inCrop = (b: Box): Box => ({ x1: Math.max(0, b.x1 - x1), y1: Math.max(0, b.y1 - y1), x2: Math.min(cw, b.x2 - x1), y2: Math.min(ch, b.y2 - y1) });
  // the lettering the flood is seeded from is cut at the crop of the detector's box (`detected`): the crop itself may be larger (a balloon the detector boxed in part), but lettering poking out of a closed balloon seeds no panel
  const seedFrom = { x1: detected.x1 - CROP, y1: detected.y1 - CROP, x2: detected.x2 + CROP, y2: detected.y2 + CROP };
  const ts = texts.map((t) => inCrop({ x1: Math.max(t.x1, seedFrom.x1), y1: Math.max(t.y1, seedFrom.y1), x2: Math.min(t.x2, seedFrom.x2), y2: Math.min(t.y2, seedFrom.y2) })).filter((t) => t.x2 > t.x1 && t.y2 > t.y1);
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
    // `glow`: the pale tint of lettering (past `t`, within SOFT, up to `HALO` px beyond a lettering box) may be crossed, so that the glow of lines
    // set close together does not wall the seeds in; the flood still only holds the pixels within `t` (it is sampled for the paper colour)
    const pass = glow || cross ? near.slice() : near;
    if (cross) for (const b of ts) for (let y = b.y1; y < b.y2; y++) for (let x = b.x1; x < b.x2; x++) pass[y * cw + x] = 1; // the lettering's own boxes are crossed whatever is in them: ink joined to the outline walls the paper between its strokes off
    if (glow) for (const b of ts)
      for (let y = Math.max(0, b.y1 - HALO); y < Math.min(ch, b.y2 + HALO); y++)
        for (let x = Math.max(0, b.x1 - HALO); x < Math.min(cw, b.x2 + HALO); x++) { const o = (y * cw + x) * 3; if (Math.abs(rgb[o]! - bg[0]) <= SOFT && Math.abs(rgb[o + 1]! - bg[1]) <= SOFT && Math.abs(rgb[o + 2]! - bg[2]) <= SOFT) pass[y * cw + x] = 1; }
    // seeds from the middle of each box: a box poking past a curved outline must not seed the panel outside
    for (const b of ts) {
      const mx = (b.x2 - b.x1) * SEED_INSET, my = (b.y2 - b.y1) * SEED_INSET;
      for (let y = Math.ceil(b.y1 + my); y < b.y2 - my; y += 3) for (let x = Math.ceil(b.x1 + mx); x < b.x2 - mx; x += 3) start[y * cw + x] = 1;
    }
    const m = connected(erode(pass, gap, 1), cw, ch, start);
    if (glow) for (let p = 0; p < n; p++) m[p] = m[p]! & near[p]!;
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
  const bx = inCrop({ x1: bubble.x1 - BOX_SLACK, y1: bubble.y1 - BOX_SLACK, x2: bubble.x2 + BOX_SLACK, y2: bubble.y2 + BOX_SLACK }), os = others.map((o) => inCrop({ x1: o.x1 - BOX_SLACK, y1: o.y1 - BOX_SLACK, x2: o.x2 + BOX_SLACK, y2: o.y2 + BOX_SLACK }));
  const hit = (b: Box, x: number, y: number) => x >= b.x1 && x < b.x2 && y >= b.y1 && y < b.y2;
  // Caption boundaries can have less than 70 levels of contrast; their strict rectangular/flatness checks below
  // provide the shape evidence, while a modestly looser flood still rejects shading within that shape.
  // A balloon's own box (and its joined neighbours') is where a gradient or soft edge shows as more interior; a soft or
  // dotted outline lets the loose flood out into the panel beyond it while the strict one stays shut, and that extra is
  // not shading (what the strict flood paints beyond the box is bounded below).
  const looseShut = filled(flood(rectangle ? tol + CAPTION_LOOSE : SOFT), cw, ch);
  let loose = 0, area = 0;
  for (let p = 0; p < n; p++) {
    const x = p % cw, y = (p - x) / cw;
    if (rectangle || hit(bx, x, y) || os.some((o) => hit(o, x, y))) { loose += looseShut[p]!; area += shut[p]!; }
  }
  // The extra is not shading when the loose flood got out past the box: an oval with a soft, hatched or dotted outline lets it
  // over the panel through the corners of the detector box, while the strict one stays shut. Every other check still has to
  // pass, but such an outline says nothing about the paper, so the interior is `shape` only (never painted).
  let soft = false;
  if (loose > area * LOOSE_GROW) {
    let out = 0;
    for (let p = 0; p < n; p++) { const x = p % cw, y = (p - x) / cw; if (looseShut[p] && !hit(bx, x, y) && !os.some((o) => hit(o, x, y))) out++; }
    if (!allowSoft || rectangle || out <= (Math.min(w, bubble.x2) - Math.max(0, bubble.x1)) * (Math.min(h, bubble.y2) - Math.max(0, bubble.y1)) * BEYOND) { if (leak) leak.leaked = true; return null; }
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
  let inkPixels = 0, crisp = 0;
  for (let p = 0; p < n; p++) {
    if (!inner[p]) continue;
    if (cross && ts.some((t) => p % cw >= t.x1 && p % cw < t.x2 && ((p / cw) | 0) >= t.y1 && ((p / cw) | 0) < t.y2)) continue; // the lettering is no drawing
    const d = Math.max(Math.abs(rgb[p * 3]! - bg[0]), Math.abs(rgb[p * 3 + 1]! - bg[1]), Math.abs(rgb[p * 3 + 2]! - bg[2]));
    if (d > tol) { inkPixels++; if (d > SOFT) crisp++; }
  }
  if (!rectangle && beyond > box * BEYOND && leak) leak.leaked = true;
  if ((!rectangle && (beyond > box * BEYOND || left < box * BOX_FILL[0] || left > box * BOX_FILL[1])) || crisp > area * INK_SHARE) return null;
  if (rectangle) {
    const b = bounds({ x: x1, y: y1, w: cw, h: ch, m: inner });
    // Closure at the search/page edge is not evidence of a caption boundary. A rectangular component must fill its
    // bounds, not merely have a rectangular detector box (ellipses, jagged balloons and art must not constrain layout).
    if (!b || b.x1 <= x1 + RECT_EDGE || b.y1 <= y1 + RECT_EDGE || b.x2 >= x2 - RECT_EDGE || b.y2 >= y2 - RECT_EDGE || count(inner) < (b.x2 - b.x1) * (b.y2 - b.y1) * RECT_FILL) return null;
  }
  // Every lettering box must lie inside the flooded interior, including its centre: ink joined to an outline/panel line
  // or a half-covered box leaves source characters behind and gives typesetting no room.
  for (const t of ts) {
    let covered = 0, lettering = 0;
    for (let y = t.y1; y < t.y2; y++) for (let x = t.x1; x < t.x2; x++) { lettering++; covered += inner[y * cw + x]!; }
    const cx = Math.floor((t.x1 + t.x2) / 2), cy = Math.floor((t.y1 + t.y2) / 2);
    if (covered < lettering * COVER || !inner[cy * cw + cx]) return null;
  }
  // A piece of the interior with no flooded paper in it is a pocket, not the balloon: `detach` took specks of screentone for lettering where the
  // lettering box runs past the balloon over art. Lettering is always beside the paper the flood reached; nothing is painted or laid out there.
  for (const piece of components(inner, cw, ch, 1).comps) if (!piece.some((p) => reach[p])) for (const p of piece) inner[p] = 0;
  // A rectangle (`flatCaption`) is laid out in, never painted: the flood within the paper tolerance (the interior is one paper to `PAPER` + `CAPTION_LOOSE` levels, shading beyond that is refused above)
  // and the closed, filled rectangle above are its evidence. The paint-grade tests below (one constant colour to the ΔE budget, which halftone paper or a faint gradient fails; text-free samples, which lettering
  // that fills the frame leaves none; the lettering's tint under `INK_SHARE`) say what may be painted over, not where the English may go, and refused a frame round textured paper or large lettering.
  if (rectangle) return { mask: { x: x1, y: y1, w: cw, h: ch, m: inner }, color: bg };
  // text-free evidence only: lettering and its glow (pink/black halos pass the flood tolerance) are not the background
  const sample = erode(reach, 2), idx: number[] = [];
  const nearText = (x: number, y: number) => ts.some((t) => x >= t.x1 - NEAR_TEXT && x < t.x2 + NEAR_TEXT && y >= t.y1 - NEAR_TEXT && y < t.y2 + NEAR_TEXT);
  const at = (p: number) => ((y1 + Math.floor(p / cw)) * w + x1 + p % cw) * 4;
  for (let p = 0; p < n; p++) if (sample[p] && !nearText(p % cw, Math.floor(p / cw))) idx.push(at(p));
  // lettering that fills its bubble leaves no text-free margin: take the flood 3 px clear of any ink instead (the same
  // flatness test still has to pass, so a glow around the lettering fails it)
  if (idx.length < SAMPLE_MIN) { const clear = erode(reach, 3); for (let p = 0; p < n; p++) if (clear[p]) idx.push(at(p)); }
  const color = flatSurface(px, w, idx, bubble);
  // The outline closed and the flood agrees with the box, but the paper is not one flat colour (a faint gradient, noise) or its ink is over `INK_SHARE` only
  // by its tint (the glow of lettering): nothing may be painted over it, yet the bubble's shape is still where the lettering goes (`shape`).
  return color && !soft && !cross && inkPixels <= area * INK_SHARE ? { mask: { x: x1, y: y1, w: cw, h: ch, m: inner }, color } : { mask: { x: x1, y: y1, w: cw, h: ch, m: inner }, color: bg, shape: true };
}

/**
 * The room English has in a balloon, for `interiorSpans`: the flooded interior `s` plus what the flood left out that is not art.
 * Lettering joined to the outline or to a faint
 * line across the paper (the ghost of a panel edge under the balloon) is no hole of the flood, and the gaps it leaves cut a row into
 * slivers between glyphs: `ink`, the trace of the lettering, fills them wherever it lies between the first and last interior pixel
 * of its row or of its column (lettering poking out through the outline makes no room), but only inside `area`, the lettering's box (elsewhere
 * the flood is taken as it is: an outline's dents are not the lettering's doing).
 * The flood also stops at such a line, for a pixel or two round it, and in the pockets it walls in against lettering: a run of
 * over `STAIRCASE` (see there) unset pixels between interior pixels of a column with nothing crisp (over `SOFT` from the paper colour
 * `bg`) in it is paper too when it is up to `BRIDGE` long and inside `area`. A run of any length, anywhere in the balloon, is paper when
 * every pixel of it is the same paper (within `PAPER`) as the interior pixel at one of its ends and none lies within `STAIRCASE` px of the flood in its row: a balloon
 * over a panel shows the panel's edge through it as a band, and the paper beneath is a shade of the paper above whose first rows are over the flood's tolerance
 * from the paper at the lettering (English is wider than the Japanese box, so the band cuts the room beyond it as well). The ring is the flood's own,
 * 1 px of its erosion along an outline, not a band; a break of another colour or a crisp one stays out. Rows are bridged across gaps by `interiorSpans` itself.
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
  const at = (x: number, y: number) => ((s.y + y) * w + s.x + x) * 4;
  const crisp = (x: number, y: number) => {
    const i = at(x, y);
    return Math.max(Math.abs(px[i]! - bg[0]), Math.abs(px[i + 1]! - bg[1]), Math.abs(px[i + 2]! - bg[2])) > SOFT;
  };
  // the pixels of column x from row `a` to `b` (exclusive) are all the same paper as the flooded pixel at row `e`: within `PAPER` of it in every channel
  const shade = (x: number, a: number, b: number, e: number) => {
    if (!s.m[e * s.w + x]) return false; // the reference is the flood's own paper: a row of `m` the lettering trace added is ink, not paper
    const j = at(x, e);
    for (let k = a; k < b; k++) {
      const i = at(x, k);
      if (Math.max(Math.abs(px[i]! - px[j]!), Math.abs(px[i + 1]! - px[j + 1]!), Math.abs(px[i + 2]! - px[j + 2]!)) > PAPER) return false;
    }
    return true;
  };
  // some pixel of column x from row `a` to `b` (exclusive) lies within `STAIRCASE` px of the flood in its row: the ring the flood leaves along an outline
  const ring = (x: number, a: number, b: number) => {
    for (let k = a; k < b; k++) for (let d = Math.max(-x, -STAIRCASE); d <= STAIRCASE && x + d < s.w; d++) if (s.m[k * s.w + x + d]) return true;
    return false;
  };
  for (let x = 0; x < s.w; x++) {
    let above = -1, clean = true;
    for (let y = 0; y < s.h; y++) {
      if (m[y * s.w + x]) {
        const run = y - above - 1;
        // a run of `STAIRCASE` between flood pixels is the flood's own; one beside lettering the trace filled is not
        const staircase = run <= STAIRCASE && s.m[above * s.w + x] && s.m[y * s.w + x];
        if (above >= 0 && clean && run > 0 && !staircase && ((!ring(x, above + 1, y) && (shade(x, above + 1, y, above) || shade(x, above + 1, y, y))) || (run <= BRIDGE && inArea(x, above + 1) && inArea(x, y - 1)))) for (let k = above + 1; k < y; k++) m[k * s.w + x] = 1;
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
/** The least width (px) of a run that is a lobe of a peanut balloon (`interiorSpans`). THIN. */
const LOBE_RUN = 12;

/**
 * The most rows (step 4 px) apart that two notch rows may lie and still be one notch: a waist is a stretch of joined rows between notch rows, more than this many
 * rows from the one before (so two joined rows or more; one joined row is a dropout of the notch). THIN.
 */
const WAIST_GAP = 2;

/** The notch rows needed on each side of the waist (`interiorSpans`): art biting into one side of a balloon leaves notch rows on one side only, and a single row is no lobe. */
const WAIST_SIDE = 2;

/** The share of the room's rows (first to last) that must be notch rows for two lobes: a notch that spans a short stretch of a tall room is a dent. THIN. */
const NOTCH_SHARE = 0.25;

/** How far (share of the room's widest row) a row's notch may lie from the median notch x and still agree with it (`interiorSpans`). THIN. */
const NOTCH_SPREAD = 0.1;

/**
 * The share of notch rows that must agree on one x (`NOTCH_SPREAD`) for the notch to be a waist's and not art's: a notch that wanders is a tail or art over the
 * balloon. THIN.
 */
const NOTCH_AGREE = 0.8;

/** The least share of a lobe in the two lobes' area (`interiorSpans`): a lobe under a fifth of the pair is a sliver of the balloon. */
const LOBE_SHARE = 0.2;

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
    const big = r.filter(([a, b]) => b - a >= LOBE_RUN).sort((p, q) => q[1] - q[0] - (p[1] - p[0])).slice(0, 2).sort((p, q) => p[0] - q[0]);
    if (big.length === 2) { rowsWith.push(i); notch.push((big[0]![1] + big[1]![0]) / 2); } // not tuned: the notch lies between the two widest runs
  });
  const widest = Math.max(...runs.map((r) => (r.length ? r.at(-1)![1] - r[0]![0] : 0)));
  const cut = [...notch].sort((a, b) => a - b)[notch.length >> 1]!;
  // a waist: a stretch of joined rows between notch rows, with at least two notch rows on either side of it (art biting into
  // one side of a bubble leaves notch rows on one side only)
  const waist = rowsWith.findIndex((r, k) => k > 0 && r - rowsWith[k - 1]! > WAIST_GAP);
  if (rowsWith.length < NOTCH_SHARE * (last - first + 1) || notch.filter((c) => Math.abs(c - cut) <= NOTCH_SPREAD * widest).length < NOTCH_AGREE * notch.length || waist < WAIST_SIDE || rowsWith.length - waist < WAIST_SIDE) return out;
  const part = (side: 0 | 1): SpanRows | null => {
    const spans = runs.map((r): [number, number] => {
      const mine = r.flatMap(([a, b]): [number, number][] => (side ? b > cut ? [[Math.max(a, cut), b]] : [] : a < cut ? [[a, Math.min(b, cut)]] : []));
      const l = mine.length ? [mine[0]![0], mine.at(-1)![1]] as [number, number] : [0, 0] as [number, number];
      return l[1] - l[0] >= LOBE_RUN ? l : [0, 0];
    });
    const a = spans.findIndex((r) => r[1] > r[0]), z = spans.findLastIndex((r) => r[1] > r[0]);
    return a < 0 ? null : { y0: Math.max(s.y, clip.y1) + a * step, step, spans: spans.slice(a, z + 1) };
  };
  const left = part(0), right = part(1), area = (p: SpanRows | null) => p?.spans.reduce((n, [a, b]) => n + (b - a), 0) ?? 0;
  if (!left || !right || Math.min(area(left), area(right)) < LOBE_SHARE * (area(left) + area(right))) return out;
  out.spans = runs.slice(first, last + 1).map((r) => (r.length ? [r[0]![0], r.at(-1)![1]] : [0, 0]) as [number, number]);
  out.lobes = [left, right];
  return out;
}

/**
 * How much wider than the flooded interior some row of the repaired room (`layoutRoom`) must be, in `interiorSpans` bridges (`BRIDGE` 8 px, so 16), for
 * `roomSpans` to take the repair. Separates a row cut by lettering or by a line across the paper, which gains the width of what it was cut off from, from a speck
 * of the flood's own. THIN.
 */
const REPAIR_GAIN = 2;

/** `interiorSpans` of the repaired room (`layoutRoom`) when some row gains more than `REPAIR_GAIN` bridges, or when the repair closes the notch of a peanut (the flood's two lobes were the gap the lettering stood in:
 * a two-column balloon of ink-wide holes was lettered as two lobes), else of the flooded interior as it is. */
export function roomSpans(px: Pixels, w: number, s: Mask, ink: Mask | undefined, bg: Rgb, area: Box, clip: Box, cx: number): Spans | null {
  const plain = interiorSpans(s, clip, cx), repaired = interiorSpans(layoutRoom(px, w, s, ink, bg, area), clip, cx);
  if (!plain || !repaired) return plain ?? repaired;
  const width = (r: SpanRows, y: number) => { const v = r.spans[Math.floor((y - r.y0) / r.step)]; return v ? v[1] - v[0] : 0; };
  const gain = repaired.spans.some((_, i) => width(repaired, repaired.y0 + i * repaired.step) - width(plain, repaired.y0 + i * repaired.step) > REPAIR_GAIN * BRIDGE);
  return gain || (plain.lobes && !repaired.lobes) ? repaired : plain;
}

/**
 * The cut-offs of `growBlock`, which grows a free-text box over the other lines of its block. `band` (px): the band inside the box edge in which the caption test
 * counts samples of the box's own colour; `caption`: the share of it that must be that colour for the box to be a whole caption, returned as it is; `border`: a
 * row or column inked over this share of its length is a panel border or the page beyond a caption, never lettering; `margin`: how far beyond the box, a share of
 * its width, the scan looks; `gap`: the largest blank gap to the next line of the block, in line heights; `line`: the tallest band that still is one more line, in
 * line heights (taller is art). THIN.
 */
const GROW = { band: 6, caption: 0.5, border: 0.9, margin: 0.1, gap: 1.2, line: 1.6 } as const;
/**
 * Extend a free-text box over adjacent ink lines of the same block. Detector boxes sometimes cover one line of
 * a two-line narration: the other line stayed unerased and its glyphs in the sampling ring sank `flat` to ~0.8.
 * Grows up/down across gaps under 1.2× the glyph line height (narration line spacing runs ~1×; separate blocks sit
 * a panel apart), stopping at anything taller than 1.6× (art, not a line), then widens to the ink's horizontal extent.
 * The line height is measured inside the box, not taken as the box height: for a multi-line chat block the box
 * height allowed 360 px gaps and the box swallowed the neighbouring blocks.
 * Known watermark boxes are ignored, so the scan can safely include text near either page edge. A box whose ring is not a flat surface (`FLAT_SURROUND`)
 * is left as it is: ink is measured against the ring's median colour, which only is the paper on a flat surface.
 */
export function growBlock(px: Pixels, w: number, h: number, b: Box, ignore: Box[] = [], tol = INK): Box {
  const { bg, flat } = ringStats(px, w, h, b, ignore); // on a flat surface the median lands on it: glyphs are the minority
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
      if (x - b.x1 < GROW.band || b.x2 - x <= GROW.band || y - b.y1 < GROW.band || b.y2 - y <= GROW.band) { edgeN++; if (dist(px, (y * w + x) * 4, inner) <= tol) edge++; } // not tuned: ×4 is the RGBA stride (here and below)
  if (r.length && edge >= edgeN * GROW.caption && Math.abs(inner[0] - bg[0]) + Math.abs(inner[1] - bg[1]) + Math.abs(inner[2] - bg[2]) > 3 * tol) { // not tuned: 3 × tol is `INK.captionDiff`, documented with INK
    const bw = b.x2 - b.x1, bh = b.y2 - b.y1, col = new Array<number>(bw).fill(0), row = new Array<number>(bh).fill(0);
    for (let y = 0; y < bh; y++)
      for (let x = 0; x < bw; x++) if (dist(px, ((b.y1 + y) * w + b.x1 + x) * 4, inner) > tol) { col[x]!++; row[y]!++; } // not tuned: RGBA stride
    const xs = col.flatMap((n, x) => (n > 0 && n < bh * GROW.border ? [x] : [])), ys = row.flatMap((n, y) => (n > 0 && n < bw * GROW.border ? [y] : []));
    return xs.length && ys.length ? { x1: b.x1 + xs[0]!, y1: b.y1 + ys[0]!, x2: b.x1 + xs.at(-1)! + 1, y2: b.y1 + ys.at(-1)! + 1 } : b;
  }
  // A box on art or a gradient (`flat` under `FLAT_SURROUND`, the same question as the retry in clean.ts) has no paper colour: the ring's median is one
  // tone of the surface, every row and column of the other tones reads as ink, and the box ran over the blurred gradient round it (and its doodle).
  if (flat < FLAT_SURROUND) return b;
  const sx1 = Math.max(0, Math.round(b.x1 - (b.x2 - b.x1) * GROW.margin));
  const sx2 = Math.min(w, Math.round(b.x2 + (b.x2 - b.x1) * GROW.margin));
  const rowInk = (y: number) => {
    let n = 0;
    for (let x = sx1; x < sx2; x++) if (!inAny(x, y, ignore) && dist(px, (y * w + x) * 4, bg) > tol) n++; // not tuned: RGBA stride
    return n;
  };
  const solid = (y: number) => {
    let n = 0, all = 0;
    for (let x = sx1; x < sx2; x++) if (!inAny(x, y, ignore)) { all++; if (dist(px, (y * w + x) * 4, bg) > tol) n++; } // not tuned: RGBA stride
    return all > 0 && n >= all * GROW.border;
  };
  // glyph line height: median run of inked rows inside the box (gaps as in `lineHeight`)
  const inside = Array.from({ length: Math.max(0, b.y2 - b.y1) }, (_, i) => rowInk(b.y1 + i));
  const minInk = inkFloor(inside), lh = lineHeightOf(inside, minInk) || b.y2 - b.y1;
  const inked = (y: number) => rowInk(y) >= minInk;
  let { y1, y2 } = b;
  for (const dir of [-1, 1]) {
    for (;;) {
      let y = dir < 0 ? y1 - 1 : y2, gap = 0;
      while (y >= 0 && y < h && gap <= lh * GROW.gap && !inked(y)) { y += dir; gap++; }
      if (y < 0 || y >= h || gap > lh * GROW.gap) break;
      let edge = y;
      while (edge + dir >= 0 && edge + dir < h && inked(edge + dir)) edge += dir;
      // a band inked edge to edge is a panel border or the page outside a caption box, never a text line
      if (Math.abs(edge - y) + 1 > lh * GROW.line || solid(y)) break;
      if (dir < 0) y1 = edge; else y2 = edge + 1;
    }
  }
  // widen to the glyphs' horizontal extent; a column inked on (nearly) every row is a caption-box edge or the dark
  // page beyond it, not lettering — counting it stretched a white caption's box onto the black page, so its surface
  // sampled black and the caption was painted over
  let x1 = b.x1, x2 = b.x2;
  for (let x = sx1; x < sx2; x++) {
    let n = 0;
    for (let y = y1; y < y2; y++) if (!inAny(x, y, ignore) && dist(px, (y * w + x) * 4, bg) > tol) n++; // not tuned: RGBA stride
    if (n > 0 && n < (y2 - y1) * GROW.border) { if (x < x1) x1 = x; if (x + 1 > x2) x2 = x + 1; }
  }
  return { x1, y1, x2, y2 };
}

/**
 * `growColumn`: a row is lettering when at least `COLUMN.ink` of its pixels (inside the column's x extent) lie within `INK` of the column's pen colour; the column
 * ends when the next inked row is more than `COLUMN.gap` column widths away: the widest gap inside the one title it grows is 53 rows, 0.49 of its 109 px width; it
 * never grows past `COLUMN.reach` times the length it started with, a bound against pen-coloured art, which keeps every row inked (none seen: 0 rows of the pen
 * colour outside the title in its columns on that page). `ink`: whole pixels, a row of the pen colour shorter than three is a speck, not lettering. THIN.
 */
const COLUMN = { ink: 3, gap: 1, reach: 3 } as const;
/**
 * Extend the box of a vertical column of display lettering (a title the detector found only in pieces) to where its pen colour stops. The pen is the commonest strong colour of the
 * box (`inkOf`) against the ring's surface; rows are scanned up and down over the box's own x extent, across gaps under one column width, and the box ends on the last inked row
 * before a longer gap, the length bound or the page edge. The x extent is the box's own: the glyphs may overhang it by a few px, which the erase's glyph margin takes in.
 */
export function growColumn(px: Pixels, w: number, h: number, b: Box, ignore: Box[] = []): Box {
  const x1 = Math.max(0, Math.round(b.x1)), x2 = Math.min(w, Math.round(b.x2)), cw = x2 - x1, box = { x1, y1: Math.max(0, Math.round(b.y1)), x2, y2: Math.min(h, Math.round(b.y2)) };
  const pen = inkOf(px, w, h, box, ringStats(px, w, h, box, ignore).bg);
  if (!pen) return box;
  const inked = (y: number) => { let n = 0; for (let x = x1; x < x2; x++) if (!inAny(x, y, ignore) && dist(px, (y * w + x) * 4, pen) <= INK) n++; return n >= COLUMN.ink; };
  const room = (box.y2 - box.y1) * (COLUMN.reach - 1) / 2;
  let { y1, y2 } = box;
  for (const dir of [-1, 1]) {
    for (let y = dir < 0 ? y1 - 1 : y2, gap = 0; y >= Math.max(0, box.y1 - room) && y < Math.min(h, box.y2 + room) && gap <= cw * COLUMN.gap; y += dir) {
      if (inked(y)) { if (dir < 0) y1 = y; else y2 = y + 1; gap = 0; } else gap++;
    }
  }
  return { x1, y1, x2, y2 };
}

/**
 * `PEN`: lettering of a chromatic pen is told from the lines and art round it by hue. `chroma`: the least spread of a pixel's channels (max - min, 0-255) for it
 * to have a hue at all: the dark pixels of a line have 2 at the median and 27 at the 90th percentile, the pink gradient of a panel 2 to 31, the pale glow of pink
 * lettering 40 to 63. `sat` (HSV): the least saturation of a pixel taken as the pen's ink (`ownInk`, strict) and of the pen itself: the red title it was made for
 * is 0.99 (a black pen has 0), its furigana's pen-hue pixels 0.17 to 0.61 (median 0.30: 0.25 takes 67% of them, the paler fringe goes) and the gradient behind it
 * 0.01 to 0.13 (median of a patch), so 0.25 takes the furigana and leaves the gradient. THIN.
 */
const PEN = { sat: 0.25, chroma: 40, hue: 15 } as const;
const hsv = (r: number, g: number, b: number): [number, number, number] => {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (!d) return [0, 0, 0];
  const hue = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [hue * 60, d / mx, d];
};
/** Whether the pixel at `i` has the pen's hue (`strict`: and the pen's saturation, for ink rather than its glow); null when the pen is not chromatic (a black or grey pen cannot be told from lines by hue: nothing is filtered then). */
export function ownHue(px: Pixels, pen: Rgb): ((i: number, strict?: boolean) => boolean) | null {
  const [ph, ps, pc] = hsv(...pen);
  if (ps < PEN.sat || pc < PEN.chroma) return null;
  return (i, strict = false) => {
    const [h, s, c] = hsv(px[i]!, px[i + 1]!, px[i + 2]!), d = Math.abs(h - ph);
    return c >= PEN.chroma && (!strict || s >= PEN.sat) && Math.min(d, 360 - d) <= PEN.hue;
  };
}
/**
 * The mask of a chromatic pen's own ink in `b`: every pixel of its hue and saturation (`ownHue`, strict) clearly unlike the surface `bg` (`INK`). It finds what the trace of `glyphMask` leaves of the lettering when a pale or small part sits where the
 * surface changes (furigana over a pink panel, the tail of a stroke beside a border), without taking art of another hue.
 */
export function ownInk(px: Pixels, w: number, h: number, b: Box, bg: Rgb, own: (i: number, strict?: boolean) => boolean, ignore: Box[] = []): Mask | null {
  const x1 = Math.max(0, b.x1), y1 = Math.max(0, b.y1), x2 = Math.min(w, b.x2), y2 = Math.min(h, b.y2), mw = x2 - x1, mh = y2 - y1;
  if (mw <= 0 || mh <= 0) return null;
  const m = new Uint8Array(mw * mh);
  for (let p = 0; p < m.length; p++) {
    const i = ((y1 + ((p / mw) | 0)) * w + x1 + (p % mw)) * 4;
    if (dist(px, i, bg) > INK && own(i, true) && !inAny(x1 + (p % mw), y1 + ((p / mw) | 0), ignore)) m[p] = 1;
  }
  return m.includes(1) ? { x: x1, y: y1, w: mw, h: mh, m } : null;
}
/**
 * `LINE_DARK`: a line of another hue is darker than the pen by this share (its luma under `LINE_DARK` of the pen's): a panel border is black, the glow and halo
 * that stay erased are not. THIN.
 */
const LINE_DARK = 0.8;
/** `grown` (a mask grown past the lettering `core`) without the lines of another hue: a pixel outside `core` that is clearly unlike the surface `bg` (`INK`), has no part of the pen's hue and is darker than the pen (`LINE_DARK`: a panel border under the lettering, an outline of the art) stays. */
export function keepOwn(px: Pixels, w: number, grown: Mask, core: Mask, bg: Rgb, own: (i: number, strict?: boolean) => boolean, pen: Rgb): Mask {
  const m = grown.m.slice(), dark = LINE_DARK * luma(...pen);
  for (let p = 0; p < m.length; p++) {
    if (!m[p]) continue;
    const x = grown.x + (p % grown.w), y = grown.y + ((p / grown.w) | 0), cx = x - core.x, cy = y - core.y;
    if (cx >= 0 && cy >= 0 && cx < core.w && cy < core.h && core.m[cy * core.w + cx]) continue;
    const i = (y * w + x) * 4;
    if (dist(px, i, bg) > INK && !own(i) && luma(px[i]!, px[i + 1]!, px[i + 2]!) < dark) m[p] = 0;
  }
  return { ...grown, m };
}
