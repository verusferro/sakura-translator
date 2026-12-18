// Per-box pixel work: sample the surface under the text, trace its glyphs, find a speech bubble's flat interior.
// Works on RGBA (ImageData.data). Boxes are pixel coords, x2/y2 exclusive.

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
 * unchanged. Phase 7 re-measured it exactly (59 suite pages, the 25 units that reach the retry or the route; `flat < 0.8` 21 of 25 for
 * the retry, `flat >= 0.8` 3 of 25 for the route): ja-fix nearest fail (below) 0.7878 (p011, 1.5% under the cut-off), nearest pass
 * 0.8694 (p012, 8.7% over); validation nearest fail 0.7884 (es-strip es-112 p8, 1.5%), nearest pass 0.836 (kuaikan-853722 p3, 4.5%):
 * THIN on both sides, so no fixture decides the value and it stays as inherited. Mutation (-10% / +10% / off): the retry 0 of 3 erase
 * pages, 0 of 3, off 1 unit (box, fg, glyphH, style, patch) on ≥1 of 11 pages (comic-fuz ja-44997 p1); the LaMa route 0 of 3, 0 of 4,
 * off 0 of 9 (the screening's stub inpainter cannot show a route change); suite 0 pages each. No render pair was judged (the erase
 * screening lists fields, not images). The caption test of `pipeline.ts` (`CAPTION_FLAT` 0.85) asks the same question of the same `flat` and is kept apart on evidence (phase 9): this constant at 0.85
 * ghosts the pink lettering of es-strip es-121 p2 [653,39356,958,39563] (flat 0.8143: the retry runs and leaves pink fragments, 59-page suite, that unit only, crops looked at), while `CAPTION_FLAT` at 0.8 flags 6 false
 * line continuations for 3 plausible ones (its doc comment has the pairs). ja-fix has no unit between 0.7878 and 0.8694. Phase 9 measured a nearer validation pass than the 0.836 above:
 * 0.8143 (1.8% above the cut-off: that es-121 p2 unit), so the validation side of this cut-off is THIN as well.
 * Third site, `growBlock` (a free box on art or a gradient is not grown, its ring has no paper colour to measure ink against): 39 growth
 * decisions on 16 suite pages, none on ja-fix (no ja-fix free part reached `growBlock`); 23 below (0.007 to 0.788), 16 at or over (0.82 to
 * 1.00): nearest below 0.788 (1.5%, es-strip es-112 p8, no visible change), nearest over 0.820 (2.5%, stop-smoking es-114 p1, refused by GROW_MAX
 * anyway) and 0.845 (5.6%, es-115 p3): THIN, validation only. It changes 4 pages: kuaikan-855123 p4 (0.327, gold lettering on a blurred gradient: the
 * box ran 1.9× over it, the English was set 3× too large over a doodle), es-strip es-120 p2 (0.753, text placed at its source; erased clean with the
 * ink-weighted `lineHeightOf`), ja-b1 p104 (0.264, 37 → 36 px), es-114 p1 (0.28, a request's run flag only). Test: rules-pixels-b "a box on a gradient is not grown…".
 */
export const FLAT_SURROUND = 0.8;
/**
 * How far (px) the faint halo and JPEG ringing of lettering on a flat surface reach: `soak` takes the paper-coloured pixels within it
 * into the erase, `haloMask` judges a surface flat by the pixels beyond it, and the `glow` retry of `flatInterior` lets the flood cross
 * the tint of lettering that far beyond a lettering box. It was two separate 8s. A reach, not a threshold: no
 * decision is recorded, so there is no nearest pass or fail; inherited, not tuned alone. Reached on 16 of 59 suite pages (ja-fix p011,
 * p012 and 14 validation pages). Mutation (7 / 9 / off): 1 unit (box, patch) of ja-fix p011 each, on ≥1 of 15 erase pages, suite 0
 * pages; no render pair judged. The glow site (measured on the glowing lettering of ko-strip-116 p1: the tint ends 8 to 10 px past the
 * ink, and the box sits at the ink) runs only where the plain flood failed: 5 balloons on 5 validation pages (4 found), none on ja-fix.
 */
export const HALO = 8;
/**
 * The L1 distance (sum of the channel differences, levels) from the surface colour above which a pixel is ink, not paper: the trace
 * of lettering (`glyphMask`, `haloedGlyphs`, `leavesExtremes`), the ink colour of a box (`inkOf`), furigana (`rubyInk`) and the
 * block growth (`growBlock`) all ask it, and each had its own literal 60. Inherited from the first trace and never tuned alone (no
 * page decided it). Every decision is a per-pixel distance, so pixel values land on every level: the nearest pass or fail is a
 * continuum, not a gap (0 to 5% on every page; 1.6 of 43 million decisions within 10%). Suite (59 pages, exact; pass = ink, fail =
 * paper; the 24 ja-fix pages all reach it): INK (first trace and `growBlock`) ja-fix nearest pass 63 (5.0%, p004), fail 60 (0.0%),
 * validation pass 61 (1.7%, kuaikan-855123 p4), fail 60; INK.pen (second pass: pixels within INK of the pen colour) ja-fix pass 60
 * (0.0%), fail 63 (5.0%, p004), validation pass 60, fail 61 (kuaikan-855123 p4); INK.halo (the `haloedGlyphs` retrace, 4 validation
 * pages) pass 61 (1.7%, es-112 p8), fail 60 (ja-b1 p120); INK.luma (`leavesExtremes`: pixel luma that far past the ink) ja-fix
 * nearest fail 8 (87%, p012), validation pass 60.06 (0.1%, es-112 p8), fail 60; INK.nearBg (`BG_UNLIKE * tol` = 120, 281 decisions,
 * 11 pass) ja-fix nearest fail 357 (198%, p007), validation pass 92 (23%, stop-smoking es-114 p5), fail 195 (63%, ja-b1 p120),
 * none within 10%; INK.caption (the `growBlock` caption tests) validation pass 60 (0.0%), fail 61 (kuaikan-855123 p4);
 * INK.captionDiff (`3 * tol` = 180, 17 decisions, 1 pass) validation pass 480 (167%, es-114 p1), fail 50 (72%, es-112 p8).
 * Mutation (-10% = 54 / +10% = 66): INK 8 units on ≥1 of 50 erase pages (es-strip es-121 p2: box, patch, glyphH, fg, style) / 2 units
 * (kuaikan-853722 p3), sweep ≥1 of 189 pages each, no OCR reading changed in the examples; INK.pen 1 unit (ja-fix p003: glyphH,
 * interior, rooms) / 1 unit (ja-fix p010: glyphH), off 3 units; INK.halo 4 units (ja-b1 p104; suite 1 page, 9 / 8 / 14 changes);
 * INK.luma 0 / 0 pages, off 1 unit (ja-b1 p120); INK.nearBg 0 / 0, off 2 units (ja-b1 p104); INK.caption 1 sweep page of
 * 163 / 159 / 188, erase 0; INK.captionDiff 0 sweep pages. No render pair judged (the erase screening lists fields, not images).
 * Test `rules-pixels-a1 "a pixel is lettering ink"` (57 and 63 off) for the trace; the other sites share the default.
 */
const INK = 60;

/**
 * Width (px) of the ring `ringStats` samples just outside a text box as its surface. A detector box sits on the glyphs within a few
 * px: 4 px reaches past the ink's fringe without reaching the next element of the page. Inherited, not tuned alone; a width, not a
 * threshold, so no pass or fail is recorded (351 reads on 49 pages, 24 ja-fix). Mutation (3 / 5): 2 units' surface colour (bg, patch)
 * on ≥1 of 50 erase pages each way (es-strip es-120 p2 at 3, ja-b1 p104 at 5), suite 1 page (9 / 2 changes), sweep ≥1 of 267
 * pages; no render pair judged. Every caller uses the default. Test `rules-pixels-a1 "the ring just outside the box is 4 px wide"`.
 */
const RING = 4;
/**
 * Distance (L1 levels) from the ring's median colour within which a ring pixel is flat surface (`flat`, the share the callers
 * compare with `FLAT_SURROUND` 0.8 and `CAPTION_FLAT` 0.85: two numbers on purpose), and the surface colour's own sample). Per pixel, so a continuum: 1.17
 * million decisions on 50 pages, 23,193 within 10%; ja-fix nearest pass 39 (2.5%, p004), fail 41 (2.5%, p068), validation pass 40
 * (0.0%), fail 41 (kuaikan-855123 p4). Inherited, not tuned. Mutation (-10% = 36 / +10% = 44 / off): erase 0 of 49 / 0 of 47
 * pages, off 1 unit (korean 116 p2: box, fg, glyphH, patch); sweep 1 page of 257 / 255 / 267 (a sent text); no render pair judged.
 * Test `rules-pixels-a1 "a ring pixel is flat within 40 levels"` (39 and 41 off).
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
 * The share of the 90th-percentile distance `ds` (`STRONG_PCT`) above which an ink pixel is "strong" (the weaker ones are
 * anti-aliasing and glow): 40% of it, not of the maximum: a few near-black outline or art pixels in the box otherwise set the bar so
 * high that pink lettering counts as "glow" and the English came out black. A per-pixel comparison against a bar derived per box, so no
 * nearest pass or fail is recorded (1264 boxes on 50 pages, 24 ja-fix). Mutation (-10% / +10% / off = 0, every pixel strong): 1 unit
 * (fg, style) on ≥1 of 50 erase pages (es-strip es-121 p1: a pink (232,102,134) becomes (232,95,132)) / 1 unit (fg, ja-fix p007) /
 * 16 units on ≥2 pages (unit count, removed, added, fg, glyphH, style); suite 0 pages each; no render pair judged. Behaviour test:
 * `rules-pixels-a1 "the strong bar"`.
 */
const STRONG_SHARE = 0.4;
/**
 * The percentile of the ink distances that sets the bar (see `STRONG_SHARE`): the 90th, so up to a tenth of the ink may be a darker
 * outline or art without raising it. Mutation (0.81 / 0.99 / off = 1, the maximum): 1 unit (fg, style: hyp 116 p2) on ≥1 of 50 erase
 * pages / 3 units (suite 1 page, 8 changes) / 8 units on ≥2 pages (fg, style, glyphH, interior: hyp 116 p1, p2). No decision list.
 */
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
 * How much deeper (px, mean depth inside the ink grown by 3 px) than the commonest colour a second colour must lie to be the face.
 * Separates a halo's strokes (the innermost layer) from the outline or anti-aliasing round plain lettering (shallower). A measured
 * value against a derived bar (`deepest` = mean depth of the commonest colour + this), so the nearest values are relative to a bar
 * that differs per box: 738 group comparisons on 48 pages, 727 shallower than the bar (skipped) and 11 deeper (go on to the next
 * tests), 17 within 10%; ja-fix nearest shallower 8.84 (15% under its bar, p008), none deeper; validation nearest shallower 11.747
 * (2.9%, hyp 116 p1), nearest deeper 16.49 (0.04%, hyp 116 p1): THIN, but no group that goes further is ever taken on the suite (the
 * sign test after it rejects the one that reaches it). Mutation (1 / 3 / off = 0 px): 0 of 50 erase pages each; the derived bar
 * ±10%: 0 of 8 / 0 of 4 pages, off 0 of 48: invisible. Reached on 24 ja-fix pages and 35 validation pages (630 reads). The behaviour
 * test builds the layered case (`rules-pixels-a1 "a second colour is the face only when it lies 2 px deeper"`), which flips at 1 and 3.
 */
const FACE_DEEPER = 2;
/**
 * Share of the strong ink pixels a second colour must hold to be the face: a halo's strokes are a "substantial" colour, not the few
 * pixels of a stray tick. 1627 group sizes on 50 pages against 8% of the box's strong pixels, 889 under (skipped) and 738 over; a
 * count, so a continuum: ja-fix nearest under 0.09% (419 px, p003), nearest over 0.50% (185 px, p008), validation 0.83% (ja-b1
 * p104) and 0.70% (p013). Mutation (0.072 / 0.088 / off = 0): 0 of 38 / 0 of 36 / 0 of 50 erase pages: invisible on the suite.
 * Test `rules-pixels-a1 "a second colour is the face only when it holds 8% of the ink"` (flips at 0.072 and 0.088).
 */
const FACE_SHARE = 0.08;
/**
 * L1 distance (levels) between two colours above which they are two colours, not one with JPEG noise (a low-contrast colour's own
 * noise stretches 25% along a short axis): a second colour must be this far from the commonest to be the face (L212), and the pen
 * must be this far from the commonest to replace it (L242). L212 (11 decisions on 4 validation pages, none on ja-fix): 10 under
 * (skipped), nearest 87 (42% under, stop-smoking es-114 p5), 1 over, 176 (17% over, same page); L242 (16 decisions: ja-fix p007 and
 * 4 validation pages, 6 over, 10 under): ja-fix nearest over 408 (172%, p007), no ja-fix under; validation nearest over 161 (7.3%, hyp
 * 116 p1), nearest under 145 (3.3%, hyp 116 p1): THIN, decided by validation only. Mutation (135 / 165 / off = 0): L212 0 of 4 pages
 * each (invisible); L242 0 of 2 pages / 2 units on ≥1 of 2 pages (box, fg, style, patch; suite 1 page, 11 changes) / 17 units on ≥4
 * of 7 pages (fg, style, box, interior, patch, glyphH). Tests `rules-pixels-a1 "the pen replaces"` (the pen's site) and `"two colours 147 apart"` (the face's site).
 */
const FACE_APART = 150;
/**
 * A second colour is a solid patch of art, not a halo's stroke, when more than FACE_THICK_SHARE of its pixels lie deeper than this
 * (px, distance to the nearest pixel not of its colour). 0 decisions on 59 pages: no suite page ever gets as far as this test (the
 * shares and the sign test stop every candidate before it), so it has no nearest pass or fail; mutation (5 / 7 px) invisible (never in
 * band). Kept for the black block inside a larger white component, which would otherwise become the face: tests `rules-pixels-a1 "a
 * second colour thicker than 6 px"` (flips at 5 and 7) and `pixels.test.ts "a solid black art patch ..."` (fails without the rule).
 */
const FACE_THICK = 6;
/** The share of a second colour's pixels allowed deeper than `FACE_THICK` before it is a patch; same evidence (0 decisions, never in
 * band: 0.09 / 0.11 invisible). Test `rules-pixels-a1 "a second colour thicker than 6 px"` has cases at 9.6% and 10.4% of deep pixels. */
const FACE_THICK_SHARE = 0.1;
/**
 * The pen's search starts at this position along the surface→commonest axis (1 is the commonest colour, 0 the surface): pixels
 * lighter than half way are anti-aliasing that is not the stroke's own ramp. Per pixel, so a continuum: 675,524 reads on 50 pages,
 * 498,482 over; ja-fix nearest over 0.5 (0.0%, p004), under 0.498 (0.4%, p004), validation over 0.5, under 0.5 (0.0%): no gap.
 * Mutation (0.45 / 0.55 / off = 0): 1 unit (fg, style) on ≥1 of 50 erase pages each way (suite 1 page, 1 change each) / off 1 unit (fg,
 * glyphH). Test `rules-pixels-a1 "the pen ramp"`.
 */
const PEN_RAMP = 0.5;
/**
 * How far (L2, levels) a pixel may lie off the surface→commonest axis and still be on the stroke's own ramp (a coloured fill's
 * anti-aliasing lies on the axis, an outline of another colour does not). 498,482 reads: 495,740 on the axis, 2,742 off; ja-fix
 * nearest on 0.82 (98% under, p004), validation on 39.9992 (0.0%) and off 40.001 (0.0%, hyp 116 p1): a continuum. Mutation (36 / 44 /
 * off): 1 unit (fg, style) on ≥1 of 6 erase pages (es-strip es-121 p1; suite 1 page) / 0 of 6 / 4 units on ≥2 of 6 pages (box, fg,
 * style, patch). Test `rules-pixels-a1 "the pen ramp"`.
 */
const PEN_AXIS = 40;
/**
 * Share of the ramp (the deepest, farthest along the axis) that makes up the pen's end, whose median colour is the pen. 318 reads on 50
 * pages; a share of a count, no decision list. Mutation (0.045 / 0.055): 2 units (fg, style) on ≥2 of 50 erase pages / 1 unit (fg),
 * suite 0 pages; no render pair judged. Test `rules-pixels-a1 "the pen's end is the deepest 5%"`.
 */
const PEN_END = 0.05;
/**
 * Fewest pixels the pen's end holds (the cap of `PEN_END`'s count and the guard on it): a median of fewer is not a colour. 318 reads
 * each on 50 pages, none under (nearest 3 = 0.0%, ja-fix p005 and comic-fuz ja-44997 p1): never in band for -1. Mutation (2 / 4): 0 of
 * 50 pages each at the cap, 0 of 4 / 0 of 8 at the guard: invisible. With 2 the result is the same unless the ramp holds only two
 * pixels and both lie past `PEN_REACH` (the commonest colour's own deep pixel is t = 1 and is in the ramp); with 4 a glyph of 3-7 pixels
 * changes (random scan of 3000 specks: 191 differ). Test `rules-pixels-a1 "the pen needs 3 pixels"` (flips at 4 and at 1, not at 2:
 * documented, a 2-pixel end cannot beat the commonest colour's own pixel).
 */
const PEN_MIN = 3;
/**
 * How far past the commonest colour (1 = on it) the pen's median must lie: the pen is the extreme end of the ramp, flat lettering has no
 * pixels well beyond its own colour. 318 decisions on 50 pages, 302 under (the commonest colour is kept) and 16 over, 11 within 10%;
 * ja-fix nearest under 1.0672 (15% under, p023), over 2.1429 (71%, p007); validation under 1.1974 (4.2%, kuaikan-855123 p4), over
 * 1.2605 (0.84%, hyp 116 p1): THIN, validation only. A pen that passes `FACE_APART` but not this lies at t in [1, 1.25) with the
 * axis longer than 600 levels (a random search of 3 million pens on a white surface found at most 151.6 at t = 1.2498): a sliver, kept
 * because it is exact. Mutation (1.125 / 1.375 / off = 0): 0 of 5 / 0 of 6 / 0 of 50 erase pages: invisible. Test `rules-pixels-a1 "the
 * pen must lie 1.25 beyond"` (common 52, pen 2 = t 1.246 against pen 0 = t 1.255).
 */
const PEN_REACH = 1.25;
/**
 * Colour of the lettering's face among the strong ink pixels `ps` (indices into a w × h grid, `at(p)` the RGBA offset of
 * grid pixel p). Normally the commonest strong colour (`commonColor`). Lettering that is thin strokes inside a halo
 * wider than they are (black lettering in a 5 px white halo) has the halo as its commonest colour, and the English came
 * out in the halo's colour. A halo is the outermost layer of the ink and the strokes lie inside it, so a substantial
 * strong colour far from the commonest, thin, and on average 2 px deeper than it is the face. Depth is measured from
 * outside the ink grown by 3 px (blur leaves surface-coloured pixels between a stroke and its halo). Never the face: a
 * colour shallower than the commonest (the antialiasing round plain lettering, the outline of lettering whose face is
 * the commonest colour) or a solid patch of art (not thin).
 * The pen's pixels must lie at least as deep as the commonest colour's mean depth (`core`, mutation id L233, measured against
 * measured, so a per-pixel continuum: 1.84 million reads on 50 pages, 335,096 within 10%; ja-fix nearest over 6.4142 (p003), under
 * 7.4142 (p006), both 0.01% from the bar; validation 14.4853 (hyp 116 p1) over, 6.2426 (hyp 116 p5) under). Mutation (bar -10% / +10% /
 * off): 2 units (fg, style) on ≥1 of 50 erase pages (suite 1 page, 12 changes) / 1 unit (fg) / 2 units (suite 1 page, 6 changes).
 * Tests `rules-pixels-a1 "the pen ramp"` and `"the pen's end"` fail with the bar off or raised 10% (an edge column one px shallower
 * would join the ramp); no depth lies between 0.9 and 1 times the bar in them, so -10% is not pinned.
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
 * Width (px) of the margin `glyphMask` traces beyond the box: the outline and art that reach the margin's outer edge are not
 * lettering, and lettering that pokes out of a box that sits off its glyphs (detector boxes sat ~20 px off the glyphs of a 26k px page)
 * is still found. A width, not a threshold: 319 reads on 50 pages, no decision list. Mutation (22 / 26 / off = 0): 6 units (glyphH)
 * on ≥1 of 50 erase pages each way / 3 units (box, glyphH, stroke, pending, patch); suite 0 pages each. An integer pixel count BY
 * CONTRACT: `bw` and `bh` are array lengths, and the mutants at 21.6 and 26.4 threw `RangeError: Array length must be a positive
 * integer` (zh-soshiki-2 p006) from `lineHeight`'s `new Array(h)`. At the shipped 24 with the integer boxes every caller passes
 * (`pipeline.ts` rounds every box, `clean.ts` pads it by whole pixels, `ix2 > ix1` is checked first) `bw` and `bh` are positive
 * integers, so no non-positive or fractional length is reachable; a fractional box or margin would be a caller's bug, not an input.
 * It is also the reach within which a hairline light piece of the face tone near the faces joins `outlinedLetters`' mask on a plate (ruby).
 */
const GLYPH_MARGIN = 24;
/**
 * How far (px) a component of the second pass may lie outside the text box and still be lettering: the ink-colour pass matches the black
 * bubble outline too, whose anti-aliased stroke breaks into fragments that never reach the outer edge, and they lie right at the box.
 * 301 reads on 50 pages, no decision list. Mutation (3 / 5 / off = 0): 0 of 50 erase pages / 1 unit (glyphH) / 4 units (glyphH, box,
 * stroke, pending, patch, interior; suite 1 page, 6 changes). Test `rules-pixels-a1 "a fragment of the second pass"`.
 */
const GLYPH_WITHIN = 4;
/**
 * A leftover component is a dot or accent (kept with the glyphs) when it is at most this many px wide and tall (width and height use one
 * number: 8650 decisions on 49 pages, 8367 within, 283 over, 143 within 10%; ja-fix nearest within 10 (0.0%, p004 [770,88,824,214]),
 * over 11 (10%, p007 [969,417,1085,608]); validation within 10 (ja-b1 p013), over 11 (10%, ja-b1 p120): THIN, a continuum of
 * whole pixels. Mutation (9 / 11 / off): 2 units (box, glyphH, patch) on ≥1 of 34 erase pages / 0 of 36 / 1 unit (box, patch; suite 1
 * page, 9 changes); no render pair judged. Test `rules-pixels-a1 "a dot or accent"`.
 */
const DOT_SIZE = 10;
/**
 * A dot is compact: its longer side at most this many times its shorter (hatching strokes and outline fragments are thin and elongated
 * and stay). 4106 decisions on 49 pages, 3636 compact, 470 not; 60 within 10%; ja-fix nearest compact 0.0% (10 against 10, p004
 * [284,1510,343,1611]), not 6.7% (p004 [1166,46,1214,129]); validation compact 0.0% (ja-b1 p013), not 6.7% (ja-b1 p104): THIN.
 * Mutation (2.25 / 2.75 / off): 2 units (patch) on ≥2 of 29 erase pages / 1 unit / 3 units (suite 0 / 1 / 1 pages); no render pair judged.
 */
const DOT_ASPECT = 2.5;
/**
 * A dot fills its bounding box: at least this share of it is ink (a thin diagonal stroke does not). 3636 decisions on 49 pages, 3132
 * fill it, 504 do not; 87 within 10%; ja-fix nearest fill 0.0% (4 against 4, p010 [923,137,1019,290]), not 2.8% (p004
 * [284,1510,343,1611]); validation fill 0.0% (ja-b1 p013), not 4.8% (zh-b1 p119): THIN. Mutation (0.36 / 0.44 / off): 1 unit
 * (box, patch) on ≥1 of 34 erase pages / 2 units (patch) on ≥2 of 28 / 1 unit (glyphH); suite 0 pages each; no render pair judged.
 */
const DOT_FILL = 0.4;
/**
 * How far (px) from the kept glyphs' extent a dot may lie and still go with them ("¡¿" above the box): a floating mark belongs to its
 * letters only when it sits near them. 615 reads on 50 pages, no decision list. Mutation (11 / 13 / off): 3 units (box, patch) on ≥1 of 50
 * erase pages (suite 1 page, 7 changes) / 2 units (box, patch; suite 1 page, 12 changes) / 1 unit (fg, glyphH). Test
 * `rules-pixels-a1 "a dot or accent"`.
 */
const DOT_NEAR = 12;
/**
 * The bar for "strong ink" in `glyphMask`'s mostly-ink gate, as a share of the STRONGEST ink (not `strongBar`'s 90th percentile: for
 * black lettering in a white halo over speed lines the percentile bar fell so low that the halo counted as strong and the box read
 * 0.5 to 0.85 mostly ink on ja-b1 p104/p120, which lost their erase). 319 reads, no decision list. Mutation (0.36 / 0.44 / off
 * = 0): 0 of 50 erase pages each at ±10% (invisible) / 2 units (fg, glyphH, style, patch, box; suite 1 page, 10 changes). Test
 * `rules-pixels-a1 "a box that is mostly strong ink"`.
 */
const GLYPH_BAR = 0.4;
/**
 * Share of the padded box that strong ink may fill before `bg` is taken to come from outside a differently coloured panel (a dark
 * game-UI box on a pink gradient: nothing was erased and the English was drawn over the original); the pale glow of pink lettering
 * filled 55% of its bubble, so only strong ink counts. 319 decisions on 50 pages, 5 over (no lettering is traced) and 314 under: ja-fix
 * nearest under 11.4% below the cut-off (p030 [1077,512,1227,754]), no ja-fix over; validation nearest over 31.7% (zh-b1 p022
 * [1051,53,1150,279]), under 14.2% (zh-b1 p009 [570,1027,829,1637]): not THIN, but only 5 units are ever over. Mutation (0.45 / 0.55
 * / off = 1): no page in band at ±10%; off 1 unit on ≥1 of 4 erase pages (box, fg, glyphH, interior, stroke, pending, patch; suite 1
 * page, 25 changes). Test `rules-pixels-a1 "a box that is mostly strong ink"`.
 */
const MOSTLY_INK = 0.5;
/**
 * The factor of `tol` (INK) by which the traced face colour must differ from the surface: ink barely unlike the surface means the
 * real glyphs joined an outline or panel through their glow and were kept, only the glow would be erased (pink streaks under near-white
 * English). The numbers are INK.nearBg of the `INK` doc: 281 decisions, 11 under (null), ja-fix nearest over 357 (198% over the 120),
 * validation under 92 (23%), over 195 (63%): none within 10%. Mutation (108 / 132): no page in band; off: 2 units (box, fg, glyphH,
 * patch). Test `rules-pixels-a1 "ink barely unlike the surface"` (faces at 117 and 123 from the surface, flips at 108 and 132). The trace the gate drops is not lost:
 * `haloedGlyphs` adds it to its retrace (`glyphMask(..., pale)`, test `rules-pixels-a1 "the pale ink the gate drops ..."`).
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
  // The components of candidate mask `m` that are glyphs, per the rules above, as a new mask; everything else is left out.
  // `within`: only components lying inside the text box (±4 px) — the ink-colour pass matches the black bubble
  // outline too, whose anti-aliased stroke breaks into fragments that never reach the outer edge.
  // 5×5 neighbourhood: bridges the 1 px gaps JPEG leaves in thin outline strokes, whose loose fragments otherwise
  // passed for glyphs and were cut out of the outline.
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
 * Fewest pixels of `b` beyond the traced ink (and beyond its 2 px growth) that are `INK` more extreme than the ink for the trace to
 * count as having latched onto the wrong structure: a stray speck or a JPEG-ringing pixel is not black strokes left over. 30
 * decisions on 13 pages (2 ja-fix: p011, p012), none recorded with a pass or fail count. Mutation (21.6 / 26.4 / off = 0, with the
 * share): 0 of 19 erase pages in every cell: invisible on the suite, whose retraces are decided by the first test of `haloedGlyphs`
 * (the trace missing). Test `rules-pixels-a1 "a trace leaves extremes"` (23 and 24 pixels, flips at 22 and 26).
 */
const EXTREMES_MIN = 24;
/**
 * The share of the box's area that the leftover extreme pixels must reach when that is more than `EXTREMES_MIN` (a big box is allowed
 * proportionally more specks); `0.02 * w * h` keeps its operand order. Same 30 decisions; mutation (0.018 / 0.022 / off): 0 of 19 pages.
 * Test `rules-pixels-a1 "a trace leaves extremes"` (a 100 x 100 box: 199 and 200 pixels).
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
 * The share of the box's pixels, lightest first (then darkest), whose median colour is the halo's tone (a lone bright spot is no halo,
 * a quarter of the box is more than a halo). 13 reads on 6 pages, all validation (0 on ja-fix: the retrace is reached only by
 * 7 validation pages). Mutation (0.135 / 0.165 / off): 0 of 5 erase pages / 1 unit (box, patch; suite 1 page, 18 changes) / 4 units (fg,
 * glyphH, style, patch, box; suite 1 page, 18 changes). Test `rules-pixels-a1 "the halo's tone"`.
 */
const TONE_SHARE = 0.15;
/**
 * L1 distance (levels) of the box's lightest or darkest tone from the ring colour below which the ring already is that tone and the
 * retrace would repeat the first trace. 17 decisions on 6 pages (none ja-fix): 2 under (skipped), 15 over; nearest under 20 (0.0%,
 * stop-smoking es-114 p5 [549,2922,684,3006]), nearest over 21 (5.0%, ja-b1 p104 [1094,1173,1166,1276]): THIN. Mutation (18 / 22 /
 * off): 0 of 1 / 0 of 2 / 0 of 2 erase pages: invisible. Test `rules-pixels-a1 "the ring already is that tone"` (20 skipped, 21 retraced).
 */
const TONE_NEW = 20;
/**
 * The halo is grown `round(GROW_K * area / edge)` px (about two stroke widths: stroke width = 2 × area / perimeter of the traced face),
 * at most `GROW_MAX`: a halo is a ring about a stroke wide, scale-free and unaffected by the column layout. `area / edge` is at least 1
 * (every edge pixel is a mask pixel), so the growth is at least 4 px and the old floor `Math.max(3, ...)` (mutation id L369.min, 2 / 4:
 * 0 of 3 erase pages) never decided: deleted, (b) unreachable: a traced face has area ≥ 1 (glyphMask returns null without ink), a
 * non-empty mask has an edge pixel (its first pixel has no neighbour above), so `4 * area / edge ≥ 4 > 3`. 9 reads on 4 validation
 * pages (0 ja-fix), no decision list. Mutation of the 4 (3.6 / 4.4): 3 units / 2 units (box, patch) on ≥1 of 3 erase pages (suite 1
 * page, 18 / 11 changes). Test `rules-pixels-a1 "the halo grows"`.
 */
const GROW_K = 4;
/** Most px the halo grows (a wide stroke's halo is not the page). Mutation (7 / 9): 1 unit (box, patch / box, style, patch) on ≥1 of 3
 * erase pages each (suite 1 page, 6 / 4 changes). Test `rules-pixels-a1 "the halo grows"`. */
const GROW_MAX = 8;
/**
 * Share of the box's edge within `tol` of a dark tone above which that tone is the dark surround/art (a plate), not a halo of the
 * lettering: a halo is a ring round the faces, while a dark plate or foliage reaches the edge of the box. Tuning on ja-fix: the retrace
 * is reached on no ja-fix page (0 decisions, as `TONE_SHARE`); validation: p104-Hah 0.183 (-39%), es-120 p002 two units 0.000 (-100%);
 * held-out ja-dandadan-1 p001 dd-L 0.39 (+30%); nearest sides are the validation fail at -39% and the held-out pass at +30%, not within 10%.
 * A synthetic test pins the cut-off (30.0% vs 29.7%).
 * Test `rules-pixels-a1 "a dark background reaching the box edge is no halo: a tone covering 30.0% ... 29.7% ..."`.
 */
const HALO_BORDER = 0.3;
/**
 * Lettering with a halo over textured art: the ring around the box is a mix of tones, not a surface, and tracing against
 * its median ties the dark face, its light halo and any dark art touching the halo into one blob that is dropped as art
 * (no mask), or leaves only the halo's fragments read as an ink of the wrong colour. The halo is a surface of its own
 * around the face, so trace against the box's lightest (then darkest) tone instead, and take the halo (pixels of that
 * tone within a few px of the face) with it. `first` is the ordinary trace against `ring`: kept unless it is missing or
 * leaves clearly more extreme pixels untraced, so lettering that already traces cleanly is unchanged.
 * Glow lettering (a white core in a coloured glow, over a gradient): the ordinary trace is the whole lettering, but its commonest ink colour is the
 * glow's pale outskirts, which `glyphMask`'s gate (`BG_UNLIKE`) takes for glow fragments, so `first` is missing; and the tone retrace takes the lightest tone,
 * the white core, for the surface: it traces only the part of the glow that stands out of the gradient and reaches the cores through the tone pixels beside it
 * (grown at most `GROW_MAX`; the rim round a core is no tone). Wherever the glow fades into the surface the cores are left outside the mask. So when `first` is
 * missing, the pieces of the ordinary trace the gate dropped (`glyphMask(..., pale)`: pixels far from the surface, rims and cores that stand out included) that touch the
 * retrace are added to it (a glow surrounds its cores; the speckle, chains and speed lines of the art round the lettering do not touch a traced glyph: unrestricted, the gated
 * traces of ja-b1 p104 and p120 put 600 to 14,000 px of such art into 5 units), and the holes the two enclose, the cores the glow surrounds, are filled. Only that case changes: the
 * mask grows, the ink colour stays the retrace's. No cut-off: the touch reach is one pixel.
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
 * Margin of `outlinedLetters`' window: the box (the OCR's) grown by this many px on each side, because the outline of a letter reaches past the tight box. A face cut by the window's edge touches the
 * border and is dropped, so the pad also decides which faces count: one ending 5 px past the box is traced, one ending 6 px past is not. There is no decision value (a size). Mutation: 5 px changes no
 * reading on 252 pages and no unit of the 33 suite pages that run it, 7 px changes 1 unit (box, fg, glyphH, style, patch), off 1 unit (box, patch); no reading changes in any of them, nothing judged.
 * Test: rules-pixels-a2.test.ts "a face is found up to 5 px past the box, the window being the box grown by 6".
 */
const OUTLINE_PAD = 6;
/**
 * Luma cut-offs (0-255, the byte of `luma`) of outlined lettering. `faceDark`: a pixel under it is dark face; `faceLight`: over it is light face; `ringOfDark`: the outline round a dark face is over it;
 * `ringOfLight`: the outline round a light face is under it. One scale, the outer thirds at 85 and 170 on both polarities, four ids because a face must lie clear of the middle and an outline beyond it.
 * The decisions are pixels, so there is no gap: every page has pixels one level either side (nearest on ja-fix: faceDark 83 under / 85 not, faceLight 171 over / 170 not, ringOfDark 171 / 170, ringOfLight
 * 83 / 85: 0.6-2.4% of the cut-off; validation 0.6-1.2%), THIN per pixel, and what a move changes is how many pixels of a letter's edge qualify, so it is judged on the readings. OCR path, 104 pages
 * (42 ja-fix): faceDark 12.96M pixels on ja-fix (26% dark, 1.2% within 10%) and 26.07M on validation (23%, 2.6%); faceLight 67% / 66% light (4.4% / 4.6% within 10%); ringOfDark 0.98M / 1.32M pixels
 * (95% / 89% outline, 1.6% / 2.8%); ringOfLight 0.56M / 1.20M (53% / 68%, 2.7% / 4.0%). Mutation -10% / +10% (pages of ~250 where it ran): faceDark 40+ / 41+ pages change a reading (r53 s58 c23, r53 s63
 * c20; hand-read crops 1 / 4 of 6 change; 1 / 2 erase units), faceLight 16+ / 15+ (r22 s33 c35, r22 s26 c1; truth 1 / 0 of 40), ringOfDark 9+ / 9+ of ~190, ringOfLight 10+ / 11+ of ~185 (truth 1 / 0
 * of 40). Looked-at pairs (all validation): faceDark -10% 2 better 3 neutral, faceLight -10% 3 better 2 neutral, ringOfDark -10% 2 better 3 worse, ringOfLight -10% 1 better 2 neutral 2 worse.
 * Mis-set candidates faceDark -10% (76.5) and faceLight -10% (153), whose better pairs are validation-only, looked at on ja-fix (42 pages): faceDark -10% changes 11 pages, 2 worse (p3 loses the real
 * 'でも明かに / イベント用 / だろうしな', p66 loses 'なんて / 粗野な / …ッ♥♥'), 1 better (p85 drops the junk 'NK' from a squiggle), 8 neutral (junk read as other junk on p38, p39, p41, a stray 'y' sent on p69, the
 * same texts on a moved crop on p21, p43, p53, p80); faceLight -10% changes 1 page (p41: the real '何が / 起きた!?' now comes from a wider crop and the tight one reads '1'; the texts sent are the same):
 * neither is supported, not moved. Test: rules-pixels-a2.test.ts "a light face is over luma 170 and a dark one under 85" and "its outline is under 85 round a light face and over 170 round a dark one".
 */
const TONE = { faceDark: 85, faceLight: 170, ringOfDark: 170, ringOfLight: 85 };
/**
 * A piece of face tone is lettering when its stroke (twice its area over its perimeter px) is at least `min` px (a hairline of art is thinner) and at most `maxShare` of the box's short side (a block
 * of art is thicker), and it has `minArea` px (a speck of tone is none). `min`: ja-fix kept 2.5 (p23), dropped 2.4957 (p11, 0.17%); validation dropped 2.4906, kept 2.5: THIN, strokes of small pieces take
 * few values (a plus of 5 px is 2.5 exactly); ja-fix 19295 pieces (354 / 244 of the 598 within 10% dropped / kept), validation 16933 (332 / 291 of 623); mutation -10% / +10% / off: 28+ / 32+ / 53+ of
 * ~200-243 pages change a reading (r35 s41 c6, r44 s42 c23, r77 s112 c28; truth 0 / 0 / 1 of 40; off 5 erase units), examples (validation): 埃……！？ better, 唔啊馬 worse, ふむ equally wrong.
 * `maxShare`: ja-fix 1573 pieces in the suite all kept (nearest 9.9% below, p23: stroke 18.9 against 21.0), 2 dropped in the OCR path (nearest 22% over, p48), validation 1 dropped (1.4% over, ja-b1 p92) and the
 * nearest kept 6.1% below (p125): THIN on validation; invisible (0 of 3-5 pages change at -10%, +10%, off), so it stays on a synthetic test. `minArea`: whole numbers, ja-fix dropped 11 (OCR, 8.3%), kept 12;
 * validation dropped 11 (p104), kept 12; ja-fix 1573 pieces (36 dropped, 8 within 10%), validation 1834 (38, 40); mutation 11: 0 of 38 pages, 13: 1+ of 54 pages (r1 s2), off 3+ of 74 (r4 s6; truth 0 of
 * 40). Mis-set candidate minArea off, whose better pairs are validation-only (025 loses a stray ，, 030 gets ？ and ラ): on ja-fix 1 page changes (p53: 'な……可' weak becomes 'な…', the crop reads
 * 'な……っ'; neither is right and the after loses two dots: neutral), so not moved. Tests: rules-pixels-a2.test.ts "a face needs a stroke of 2.5 px", "... no wider than 0.3 of the box's short side",
 * "... 12 px".
 */
const FACE_STROKE = { min: 2.5, maxShare: 0.3 }, FACE_MIN_AREA = 12;
/**
 * Where the outline is looked for: the Chebyshev distance of a pixel from the piece, `near` to `far` px (the antialiasing next to a face is at 1, the outline of a letter at 2-4; thinner or wider
 * outlines are art, and the same `far` bounds the search window round the piece). Integer distances, so no gap: 1 px is the fringe, 2 the first outline px. Mutation near 1 / 3 / 0: 23+ / 29+ / 23+ of
 * 236 pages change a reading (r32 s45 c51, r42 s57 c51; truth 1 of 40 each; 1 hand-read crop each, error 0), examples: newly reads 嗯咕 but 烟店 and 唔一 are worse, the spine neutral; far 3 / 5: 23+ / 26+
 * of 252 pages (r33 s42 c3, r40 s50 c36; truth 0 / 1 of 40): adds 猫 and 嗯咕, 烟店 worse, spine junk. Test: rules-pixels-a2.test.ts "the outline is read 2 to 4 px out from the face".
 */
const OUTLINE_RING = { near: 2, far: 4 };
/**
 * A piece is lettering when at least this share of the pixels `OUTLINE_RING` away from it is outline tone (an art line or a pane has half its surround in the face's own tone). The share is a continuous
 * ratio: ja-fix 1537 pieces (927 qualify, 610 not, 219 within 10%), validation 1796 (1098, 698, 186), OCR path ja-fix 2844 (320 within 10%), validation 5230 (689); nearest on ja-fix qualify 0.00% /
 * not 0.41% (p22 / p68), validation 0.12% / 0.25%: THIN, 13% of the decisions are within 10%. Mutation -10% / +10% / off: 24+ of 121 / 34+ of 132 / 60+ of 211 pages change a reading (r32 s44 c7, r49 s64
 * c51, r85 s96 c18; truth 0 / 1 / 0 of 40; off: 2 of 6 hand-read crops, error -7). Mis-set candidate -10% (0.675), whose better pairs are validation-only (spines gain 猫, 嗯, 聖女となり): on ja-fix 1 page
 * changes (p38: the jagged SFX read 'ルツ', near its ル and ッ, becomes '塔店': worse), so not moved; the cut-off sits in the densest part of the data and is a lockbox check. Test: rules-pixels-a2.test.ts "three
 * quarters of the band must be outline".
 */
const RING_SHARE = 0.75;
/**
 * The opposite-tone ring round light faces is the dark background/plate, not the lettering's own outline, when its pixels within `INK`
 * of the ring tone connect to the faces, reach the window's edge, and cover at least this share of the window: an outline is a bounded
 * band round the faces, while a dark plate or foliage behind white lettering fills the box. Light faces only: dark faces on light paper
 * are the common black-with-white-halo lettering, where white paper and the halo merge and this fill test cannot tell them apart.
 * Tuning on ja-fix: p022 light faces (OCR crop) share 0.259 at the window edge fails to reach it (-13.7%); no ja-fix call passes. Validation
 * and held-out: cf3 .22 at the edge fails (-27%), dd-L .37 passes (+23%), dd-R .56 passes, p120-TL .18, p120-TR .15, p120-L .23 fail
 * (edge 0); p104-hah .43 edge 0 fails. The nearest sides are 13.7% (ja-fix p022) and 23% (dd-L), not within 10%. Occluded/black plates:
 * see `haloedGlyphs`' `HALO_BORDER`. Test: `test/rules-pixels-a2.test.ts` "a dark plate or background round the faces is no outline".
 */
const RING_BACKGROUND = 0.3;
/**
 * Face pixels of both polarities' lettering in one box: below this the box has none (a few faces by chance in art). ja-fix 124 boxes (87 qualify, nearest 37; the other 37 hold 0), validation 204 (121; nearest qualify 25, ja-b1 p105, 4.2%; nearest not 21, p104, 12.5%): THIN on validation, none within 10% on ja-fix. Mutation: off 60+ of 211 pages change a reading (r85
 * s96 c18; hand-read 2 of 6, error -7; truth 0 of 40): the readings of 唔阿, 哈, the kana title are lost or corrupted, はあ gains nothing: worse; ±10% (21.6, 26.4): no page in band (0 of 3 pages). Test:
 * rules-pixels-a2.test.ts "a box needs 24 face pixels".
 */
const FACE_TOTAL = 24;
/**
 * Luma cut-offs of the outline's extent, looser than `TONE` because the outline fades: round a light face it grows through pixels under `light`, round a dark one through pixels over `dark`. Per pixel,
 * no gap: nearest kept / not on ja-fix 138 / 140 (light, 1.4%) and 116 / 115 (dark, 0.9%), validation 139 / 140 and 116 / 115; OCR path dark: ja-fix 3.57M pixels (4.4% within 10%), validation 3.40M
 * (4.9%); light: ja-fix 1 page (324k, 6.6%), validation 17 pages (1.94M, 7.7%). Mutation -10% / +10%: no reading changes (0 of 184 / 185 pages dark, 0 of 46 light), the erase mask moves on 1 unit of 26 (dark)
 * and 4 (light) suite pages (patch, style). Test: rules-pixels-a2.test.ts "the outline grows through luma under 140 round a light face and over 115 round a dark one".
 */
const GROW_TONE = { light: 140, dark: 115 };
/**
 * Outline thickness is measured by walks from a face's edge through outline tone: a walk that has not ended within `RUN_CAP` px runs into a band of art and is no outline (not counted). No decision
 * value is recorded (a loop bound); mutation 11 / 13 / off: no reading changes on 211 pages, the erase patch moves on 1 unit of 27 (2 / 1 / 1 units). Test:
 * rules-pixels-a2.test.ts "a band of art 12 px or thicker is no outline".
 */
const RUN_CAP = 12;
/**
 * The outline grows at least this many px even when the faces' own edges have no outline run (an antialiasing fringe over the outline tone makes the walk end at 0): invisible on the corpus (0 of 211
 * pages, 0 of 27 suite pages for 0, 1, 3), reached only by a face whose edges mostly carry a fringe while a few sides carry the outline. Test: rules-pixels-a2.test.ts "an outline grows at least
 * 2 px", which fails without it.
 */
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

/** The fewest rows of a run that make a text line (`lineHeightOf`): a shorter run of rows holding ink is a speck, a serif or an underline. Whole numbers: kept 3 (ja-fix p4, 38 of 28513 row runs of the suite
 * pass at exactly 3), dropped 2 (33% below); validation the same (82 of 60403 at 3). Shared by `lineHeight` (glyphMask, outlinedLetters, artMask) and growBlock. Mutation 2 / 4 / off: 1 / 0 / 0 of ~100-290 pages
 * change a reading (s1), the suite's glyphH field changes on 1 / 1 / 3+ of 35-50 pages (off: 15 units, glyphH, box, patch fields); no looked-at pairs. Test: rules-pixels-a2.test.ts "a run of 3 rows is a
 * text line, a run of 2 rows a speck". */
const LINE_RUN_MIN = 3;
/** Line height from per-row ink counts: each run of rows holding at least `floor` ink is a candidate line (runs under `LINE_RUN_MIN` rows are specks), and the line height
 * is the median of the runs' lengths WEIGHTED BY THEIR INK, so a crack, a frame's edge or a few strokes of art the trace took count by their pixels, not one vote each
 * (one vote each: lettering slanted over a plum screen with a frame parallel to it had 3 specks beside the one run of its 72 rows, a line height of 5, so the erase mask grew
 * 1 px instead of 4 and left the dark ring of every letter, and the English cap and outline share were computed from 5). No cut-off: for runs of equal ink it is the plain
 * median (the upper one of two, as before). 0 if none. Of the 683 distinct calls on the 59 suite pages 235 change (142 by more than 15%, 138 of them on ja-fix, where a line
 * of 20 reads 21 or 22: the unweighted median counted every small run); 17 pages show a changed unit. ja-fix (tuning): only p39 'Hah' changes visibly, 11 → 19 px (a size under
 * the page minimum fixed). Validation: es-120 p2 erased clean (no ghost of the source letters), es-112 p8 glow cores gone, ja-b1 p120 and zh-b1 p119 remnants gone,
 * es-121 p1 'WAH!' 61.5 → 79.5 px, korean-116 p3 re-wrapped 'Ugh, I've taught her a pretty weird habit…' at a similar size, ja-b1 p104 'You damn pervert…!' 20 → 14 px
 * (a tall unit: its size cap ignores the line height; the larger erase margin, 1 → 2 px, widens its erase box and room by 1 px, and the whole-word stack there reaches `WHOLE_FROM` × the minimum, 1.16, by a hair). Test: rules-pixels-a2 "a line of lettering keeps its own height beside the specks of art…" (fails on HEAD: 3). */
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
/** A row counts as a gap when its ink is under 15% of the busiest row's (and under 2 px), not a fixed share of the width: dense chat lines touch (ascenders, descenders, JPEG noise), and with a fixed
 * threshold the whole block read as one giant line. No decision value is recorded (the floor is derived); mutation share -10% / +10% / off: 1+ of 324 pages change a reading (s1; off 3: s3), the suite's
 * glyphH changes on 3+ of 50 pages (6 / 6 / 13 units); `min` 1 / 3 / off: no reading, 0 / 1 / 0 of 50 pages (glyphH); no looked-at pairs. Shared with growBlock (`rowInk >= minInk`). Tests:
 * rules-pixels-a2.test.ts "two lines joined by a connector under 15% of the widest row are two lines", "a floor of 2 px of ink keeps a 1 px tail out of a line and a 2 px one in". */
const INK_FLOOR = { min: 2, share: 0.15 };
/** A row counts as a gap when its ink is under 15% of the busiest row's, not a fixed share of the width: dense chat lines touch
 * (ascenders, descenders, JPEG noise), and with a fixed threshold the whole block read as one giant line. */
const inkFloor = (rowInk: number[]) => Math.max(INK_FLOOR.min, Math.max(0, ...rowInk) * INK_FLOOR.share);

/** Line height from the row projection of a w × h mask (see `lineHeightOf`); `fallback` when no run of rows is a line. */
function lineHeight(m: Uint8Array, w: number, h: number, fallback: number): number {
  const rowInk = new Array<number>(h).fill(0);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rowInk[y]! += m[y * w + x]!;
  return lineHeightOf(rowInk, inkFloor(rowInk)) || fallback;
}

/**
 * Margin of `artMask`'s window: the box grown by this many px each side, so lettering a little outside the OCR's box is traced; a mark 7 px past the box is in the mask, one 8 px past is not. A size, no
 * decision value; erase path only (16 of the 59 suite pages run it, 2 ja-fix). Mutation 7 / 9 / off: 2+ / 2+ / 1+ of 15 pages change the erase patch (2 / 2 / 1 units); no reading changes (not run by the OCR);
 * nothing judged. Test: rules-pixels-a2.test.ts "a mark 7 px past the box is traced, one 8 px past is not".
 */
const ART_PAD = 8;
/**
 * The window of the running median that stands for the art behind lettering in `artMask`: radius `share` of the window's short side, within `min`..`max` px. Strokes thinner than the window's half are
 * lettering; a stroke over `r` px thick takes over the median and is left as art. `max`: a bar 19 px wide in a 100 px box is traced, one 22 px wide is not; `share`: in a 50 px window a bar 15 px wide is
 * traced, one 16 px wide is not; `min` reaches only a box cut by the page's edge (any other window is at least 16 px, 0.3 of it rounds to 5): a 5 px bar at the left edge of a page is traced
 * with 5, lost with the 3 of the plain share. All three are sizes, no decision value; erase path only. Mutation (15 pages): `max` 18 / 22: 1+ / 2+ pages change the patch (1 / 2 units; style), `share`
 * -10% / +10%: 1+ / 0, `min` 4 / 6: 0 / 0 (invisible: no suite box is clipped that way); nothing judged. Tests: rules-pixels-a2.test.ts "a bar 19 px wide in a box of 100 is traced, one 22 px wide is not",
 * "in a window of 50 ...", "a narrow box at the page's edge ...".
 */
const ART_RADIUS = { min: 5, max: 20, share: 0.3 };
/**
 * The ΔE76 (Lab) that a pixel must differ from the median of the window round it to count as lettering (`delta`), and the larger difference of the pixels whose colour is the lettering's own (`strong`:
 * inside the box, they pick the ink colour; none means no lettering). `delta`: per pixel, no gap: ja-fix 147k pixels (2 pages; 0.9% within 10%), validation 2.70M (14 pages; 2.4%), nearest ja-fix
 * 5.9973 (0.05%) / 6.0082 (0.14%); mutation -10% / +10%: 1+ / 2+ of 15 pages change the patch (1 / 2 units), no off (the whole crop would be a candidate). `strong`: ja-fix 26k candidates (8.3% within
 * 10%), validation 823k (6.1%); mutation -10% / +10%: 0 of 15 pages, off: 1+ pages, 5 units (unit count, removed, added, pending); a piece with no pixel of 15 is a faint smudge, not lettering. Nothing
 * judged. Tests: rules-pixels-a2.test.ts "a mark 5.9 ΔE from the page is not lettering, one 6.25 is", "a mark 14.4 ΔE from the page gives no ink colour, one 15.4 does".
 */
const ART_DELTA = 6, ART_STRONG = 15;
/**
 * Enclosed gaps of the mask (the counter of a letter, the middle of a thick stroke) join it when they hold at most `max(min, share * the window)` px, so an outline that closes a whole balloon is not
 * turned into lettering. `min`: holes of 143 px are filled, of 156 not, in a window of 2576 px; `share`: in a 216 px window 900 px are filled, 960 not. Sizes with no decision value; mutation (15 pages):
 * `min` 135 / 165 / off: 0 / 0 / 0 pages change (invisible), `share` -10% / +10% / off: 0 / 0 / 4+ pages (6 units; patch, style); nothing judged. Tests: rules-pixels-a2.test.ts "a hole of 143 px in a
 * ring of lettering is filled, one of 156 is not", "a hole of 900 px in a window of 46656 px is filled, one of 960 is not".
 */
const ART_HOLE = { min: 150, share: 0.02 };
/**
 * The mask is lettering when it holds at least `min` px (one speck dilates to 9 px, two marks to 12) and at most `maxShare` of the window (hatching or a dark patch dilates to nearly all of it).
 * `min`: no page in the suite is in band (smallest mask 4151 px, 34000% over); a single speck is erased and repainted without it. `maxShare`: 3 of the 46 validation masks pass (are dropped), at 0.84%
 * over (ja-b1 p104) and 5.0% under (ko-strip-116 p1), ja-fix has 3 masks all kept (nearest 54% under, p11): THIN on validation, the 2 ja-fix pages do not decide it; mutation -10% / +10% / off: 3+ of 4 /
 * 1+ of 3 / 1+ of 3 pages change (5 / 1 / 1 units; pending, patch, fg, interior, style), nothing judged. Tests: rules-pixels-a2.test.ts "one speck is no lettering, two marks are", "hatching that fills
 * 75% of the window is art, hatching that fills 66% is lettering".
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
 * How many px of ringing `rubyInk` takes beside a furigana column's own ink: the mask is padded by this much, grown in this many 1 px
 * steps, and a grown pixel must lie within this many px of a ruby box (one number for three sites, they were three literal 2s). It
 * separates the glow and antialiasing of the ruby column, which is erased with it, from the art beyond, which is left. Inherited and
 * never tuned: it is a size, so there is no pass/fail decision value, and only two suite pages reach a ruby box (ja-fix p012 and
 * validation ja-b1 p104), so there is no nearest pass or fail. Mutation (zero-LLM renders of this tree, `rules/RUBY_HALO`): 1, 3 and
 * 0 (off) each change the erase patch of the one ruby unit of ja-b1 p104 (4644 / 15239 px of the 720 px render at 1 / 3, 0.6% / 2.1%
 * of the page) and nothing on ja-fix p012; no visible change under the English lettering, verdict neutral. Test: `rules-pixels-b "ruby
 * ink takes two pixels..."` (ringing 1 to 5 px beside the pen: 2 taken, the third not; fails for 0, 1 and 3).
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

/**
 * How far a surface model (a constant colour, or the quadratic plane of `smoothSurface`) may be from the pixels it stands in for:
 * ΔE76 p95 ≤ `SURFACE_P95` and p99 ≤ `SURFACE_P99` over its samples; a line, texture, gradient the model does not follow or an art edge
 * shows as a tail. `flatSurface` also holds each tile's median to `SURFACE_P95` of the global one. It was 2/4 for the constant and
 * 2.5/5 for the plane, two answers to one question; the merge changed about 8 of 529 constant-colour tests (1.5%) in bubbles of
 * es-strip es-120/121 and korean-116 (a whole-interior fill instead of a ring fill; korean-116 p3 got more room, 33 to 39.5 px), all
 * judged equal or better from the crops.
 * Measured on the 59 suite pages (exact decision values of this tree). p95: 640 tests, ja-fix (24 pages) 165 pass / 4 fail, the other 35
 * pages 352 / 119, 9 within 10%. Nearest pass 2.4247 (-3.0%, es-121 p002 [500,2324,1035,2625]), nearest fail 2.5399 (+1.6%, korean-116
 * p001 [58,8896,364,9002]); on ja-fix the nearest pass is 0.69 and the nearest fail 2.7679 (+10.7%, p011 [83,261,261,518], hatching
 * behind a bubble). p99: 517 tests, ja-fix 165 / 0, the others 332 / 20; nearest pass 4.9344 (-1.3%, es-121 p001 [573,10236,998,10497]),
 * nearest fail 5.2118 (+4.2%, es-121 p002 [328,13480,748,13662]). Tile medians (`SURFACE_P95.tile`): 3468, never over, nearest 2.3559
 * (-5.8%, korean-116 p003 [44,4493,291,4659]; ja-fix at most 0.3451). THIN on both sides of both: there is no gap in the data to put a
 * cut-off in, it is a convention (ΔE76 2.3 is the usual just-noticeable difference, 2.5/5 the budget the plane shipped with), kept
 * and not moved. Held out: every page but ja-fix.
 * Mutation (zero-LLM renders of this tree, `rules/SURFACE_P95`, `SURFACE_P95_TILE`, `SURFACE_P99`): p95 2.25 changes two erase patches of
 * kuaikan-853722 p003 by a few specks (neutral); 2.75 and off change four on korean-116 p001, no visible change (neutral); the tile
 * median at 2.25 changes korean-116 p003: its "DID YOU SEE THAT?" bubble is no longer constant-filled and its lettering shrinks from 3
 * lines to 2 (worse); the tile median at 2.75 and off: no page in band. p99 4.5 changes 19 patches on es-121 p001/p002 (bubble
 * interiors filled another way, a faint grey band at the top of one bubble: neutral); 5.5 and off change 6 on kuaikan p003 (two
 * bubbles re-wrapped, both readable: neutral). Tests: `rules-pixels-b "a constant surface tolerates a 6% tail..."` (2.4 / 2.6 and 4.7 / 5.3,
 * fails for p95 2.25 / 2.75 / off and p99 4.5 / 5.5 / off) and `"a tile whose median is 2.4 off..."` (fails for the tile cut-off at 2.25 / 2.75).
 */
const SURFACE_P95 = 2.5, SURFACE_P99 = 5;
/** Do the errors `es` (ΔE76) of a surface model stay within the surface budget? p95 and p99 are the elements at ⌊0.95 n⌋ and ⌊0.99 n⌋ of the
 * sorted errors (the meaning of the two names, not cut-offs). False when there are none. */
function withinBudget(es: number[]): boolean {
  es.sort((a, b) => a - b);
  return es[Math.floor(es.length * 0.95)]! <= SURFACE_P95 && es[Math.floor(es.length * 0.99)]! <= SURFACE_P99;
}

/**
 * The evidence a constant fill needs before `flatSurface` trusts its samples: `samples`, at least this many (one white ring pixel
 * that survived `ignore` over texture is not a surface); `tile`, a tile of the 3×3 grid of the box votes only with this many (fewer
 * say nothing of their tile); `tiles`, at least this many voting tiles (64 white samples in one tile say nothing of the rest of the
 * mask, which may cross shading). Each separates a surface seen from several places from one seen from a few: the rest goes to the
 * plane or the inpainter. Inherited literals, never tuned alone; all three are whole numbers, so a margin is a count. Exact values
 * on the 59 suite pages, ja-fix (24 pages) and the other 35:
 * `samples` 32 (guard, pass = fewer): 543 fills, none fewer (ja-fix 167, others 376); nearest fail 94 samples (+194%, ja-fix p023
 * [1050,247,1132,359]; validation kuaikan-853722 p003 [346,110,502,203]). Never in band, kept (without it 8 to 31 samples in two tiles
 * pass; mutation.md lists a 1% bucket 19% from its bef6a2a run, this tree's exact values reach 94); no pass crop: synthetic test.
 * `tile` 4: 4887 tiles, 1247 / 256 on ja-fix (nearest pass 4, 0%, p010 [415,449,580,707]; nearest fail 3, -25%, p004 [1021,1408,1095,1540]),
 * 3013 / 371 on the others (4: zh-b1 p125 [817,1125,928,1260]; 3: zh-b1 p013 [1082,214,1257,504]); THIN on the pass side
 * (many tiles hold exactly 4). Mutation: 3 and 5 change no page (0 of 11 and 12); off (an empty tile votes too, so no bubble with an empty
 * tile is constant-filled) changes 3 of 3 pages (41 differences on kuaikan p003 and zh-soshiki-2 p006/p039; one bubble keeps a leftover
 * mark, worse, the rest near identical).
 * `tiles` 2: 543 fills, all with 2 or more voting tiles (nearest 2, 0%: ja-fix p010 [1165,1115,1251,1260]; validation korean-116 p003
 * [207,3260,509,3382]); the fail side never occurs on the suite, so it is never in band on that side and carries a synthetic test.
 * Mutation: 1 changes no page (0 of 4 in band), 3 changes ja-fix p003 by one patch box (3 differences, a few pixels: neutral).
 * Tests (`rules-pixels-b`): "a constant surface needs 32 samples in two tiles..." (32 / 31, one tile of 32; fails for 0, 29, 31, 33, 35
 * and tiles 1, 3, 0), "a tile of three samples says nothing, a tile of four vetoes" (fails for tile 3, 5, 0). Crops: `FLAT_EVIDENCE_SAMPLES`,
 * `FLAT_EVIDENCE_TILE`, `FLAT_EVIDENCE_TILES`.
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
 * What `smoothSurface` needs before it trusts a quadratic plane: `wall`, a pixel with R+G+B under this (mean level under 50) is an
 * outline or panel line and, with the 2 px round it, ends the surface (what lies beyond is other art); `samples`, at least this many
 * training and as many held-out pixels (a ring left by `ignore` boxes or a page edge can pass the tile test on a few patches while the
 * parts it never sampled cover different art); `tile`, a 3×3 tile is judged only with this many held-out pixels; `tiles`, at least this
 * many judged tiles. Inherited literals, never tuned alone. 22 suite pages reach it (ja-fix p011 and p012, 20 others); exact values:
 * `wall` 150: 4,970,984 pixels, 493,857 dark; per-pixel values form a continuum, so THIN by nature: nearest pass 147 (-2.0%, ja-fix
 * p012 [178,1349,472,1706]), nearest fail 150 (0.0%, same box); validation 149 (-0.7%, kuaikan-855123 p004 [528,722,1242,999]) and 150.
 * Mutation: 135 and 165 change no page (0 of 19); off (no wall) changes kuaikan-853722 p003 by two erase patches of a few specks (neutral).
 * `samples` 64 (guard, pass = fewer): 118 fits, none fewer (fewest 109, +70%, es-114 p005 [136,5412,694,5522]; ja-fix 4320): never in
 * band, kept; synthetic test; no mutation page.
 * `tile` 8: 531 tiles; ja-fix 18 judged / 0 not (nearest pass 152, p011 [62,249,302,565]); validation nearest pass 13 (+62.5%, es-120 p002
 * [3,6441,328,6625]), nearest fail 6 (-25%, korean-116 p001 [273,703,590,849]). Mutation: 7 changes no page (0 of 1 in band), 9 none in
 * band, off (every tile judged, an empty one fails) changes kuaikan p003 by two erase patches, a few specks (neutral).
 * `tiles` 4: 59 fits, 8 with fewer; ja-fix 0 fewer / 2 enough (nearest 9, +125%, p012 [178,1349,472,1706]); validation nearest fewer 2
 * (-50%, kuaikan-853722 p003 [235,2,418,128]), nearest enough 4 (0%, p003 [290,0,507,66]): THIN, the cut-off is the nearest pass.
 * Mutation: 3 changes no page (0 of 2), 5 changes two patches of kuaikan p003 (specks, neutral), off 0 differences in these renders
 * (mutation.md saw a pending/patch change on that page in its bef6a2a run with a stub inpainter; not reproduced).
 * Tests (`rules-pixels-b`): "a smooth surface stops at near-black lines..." (RGB sum 138 walled, 162 sampled; fails for 135, 165, 0),
 * "...needs 64 training and 64 held-out pixels" (64/64 pass, 63 either side not; fails for 0, 58, 63, 65, 70), "a held-out tile counts from
 * 8 pixels and the plane needs four tiles" (7 vs 8 held-out pixels of art in a fifth tile, three vs four tiles; fails for tile 0, 7, 9 and
 * tiles 0, 3, 5). Crops: `SMOOTH_PLANE_WALL`, `_SAMPLES`, `_TILE`, `_TILES`.
 */
const SMOOTH_PLANE = { wall: 150, samples: 64, tile: 8, tiles: 4 } as const;
/**
 * How far (ΔE76, `delta` of the median) the 3 px just outside the mask may lie from the plane fitted to the ring beyond them. The fit skips those 3 px
 * (the lettering's glow and antialiasing sit there), but they are still the surface the plane is painted over: when their median is another colour,
 * the lettering sits on art the ring beyond does not describe, and the plane paints a patch of the wrong surface over it. The case: white lettering on a
 * dark hatched strip as wide as the mask, so the only pixels the fit may sample (the dark hatching is wall, `SMOOTH_PLANE.wall`) are the white
 * margin beyond the strip; the plane came out white and the English was lettered on a white blotch. Pass = plane kept (`median <= SMOOTH_BESIDE`), over = refused: the net repaints
 * the lettering from the art around it. Per call, the median over the pixels beside the mask: the nearest pass and fail are the two ends of a gap and no call lies near the cut-off (**never in band**).
 * Measured headless (every detection erased as speech, stub net; the 60 suite pages and the 96 held-out pages of P9OutlineSmear, 247 `smoothSurface` calls, 15 of which fit a plane before this rule): 14 pass with a median of 0.0 to 1.0
 * (nearest pass 1.0, -95%: korean-116 p1 [74,19393,462,19577], suite; kuaikan-853722 p5 [579,241,723,277] and [137,336,281,372], held-out, whose bubble outline lies in that ring: 0.0) and 1 fails with 74.4 (+272%: zh-soshiki-2 p6 [1020,182,1084,534], the strip above, suite).
 * ja-fix (5 calls, none a plane) has no decision. The share of those 3 px more than 40 off the plane is 0.00 to 0.16 for the passes and 0.60 for the fail. Mutation: 18 and 22 (±10%) change no call; off (no check) is the strip's one unit
 * (erased by the net now instead of the white plane, see the suite crops). Tuned on none: no ja-fix call, and a gap this wide needs none. Tests: rules-pixels-b.test.ts "a plane is refused when the 3 px beside the mask are another colour ..." (fails at 0, 18, 22 and with the rule off; 183 and 185 grey beside the mask are 20.38 and 19.65 off) and "white lettering on a dark hatched strip ..." (the strip; fails with the rule off).
 * Validation (every page but ja-fix; the tuning set has no decision): over the 60 suite and 96 held-out pages this rule refuses 1 plane, the strip's, and no other; re-measured on the JMerge tree (zero LLM calls): 74.42 (strip), 1.01 (korean-116 p1), 0.00 and 0.00 (kuaikan-853722 p5). Crops: `SMOOTH_BESIDE/`.
 */
const SMOOTH_BESIDE = 20;
/**
 * Smooth background behind a glyph mask: a quadratic RGB surface fitted to the unmasked pixels within 9 px (the 3 px
 * next to the mask, where lettering glow sits, and near-black outline pixels are not samples). Alternate pixels are held
 * out, and the fit may trim at most a fifth of its training samples but never a held-out one: in every judged 3×3
 * tile of the mask the held-out ΔE76 must stay within the surface budget (`SURFACE_P95`, `SURFACE_P99`), so lines, texture and art
 * edges fail and go to the inpainter, and so does a plane the 3 px beside the mask disagree with (`SMOOTH_BESIDE`). The evidence it needs is `SMOOTH_PLANE`. `ignore` pixels (watermarks) are skipped.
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
 * How wide (px) the ring of pixels round the glyph mask is whose colours `maskRing` takes as the surface. Separates the surface the
 * lettering sits on (the ring: past the glyph's own antialiasing, inside the 8 px of faint halo `soak` then takes) from the art
 * beyond. It was a default parameter nobody passed (clean.ts calls `maskRing(px, w, grown, ignore)`), so a parameter was dropped for
 * this constant. It is a width: no pass/fail decision value, and moving it by 1 changes nothing: mutation 3 and 5 change 0 of 20 pages
 * (no off mutant, a ring of 0 has no samples), so it is invisible on the suite; the test builds the case (a streak 4 px from the mask is
 * sampled, one 5 px away is not) and fails for 3 and 5. Inherited, never tuned. `maskRing` (73 calls on 24 suite pages; the ring carries
 * `flatSurface`'s evidence guards, `FLAT_EVIDENCE`). Test: `rules-pixels-b "the ring is four pixels wide..."`. Crops: none (synthetic).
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
 * How far past the lettering `glowMask` looks for the end of a glow, in lines of its text (`lineH`): 1.5. The last three shells inside it stand for the surface the fade ends in, so a fade still running there (`end > last - 3`) is no glow of the lettering. A size: the 4 accepted glows of the
 * suite (all ja-b1 p120, validation) end 6, 4, 9 and 15 px out on lines of 29, 25, 33 and 17 px, so the widest needs a reach of 1.06 lines (the value is +42% above it). No real unit is refused by the guard alone (the one that reaches it, zh-b1 p13 [805,374], end 32 of 33, is refused by `GLOW_CORE` too).
 * ja-fix has no glow. Test: clean.test.ts "a glow attached to the lettering is taken ..." (a fade 11 px long is taken by a 9 px line, whose reach is 14, and not by an 8 px line, whose reach is 12; fails at 1.1, 1.4, 1.7 and 2).
 */
const GLOW_REACH = 1.5;
/**
 * The deepest shell of a glow is at least this many luma levels off the surface (pass = glow). The suite's 49 calls on the 21 pages that send a mask to the net (not a bubble fill's specks): 4 pass every test (depth 22, 29, 53 and 97, all ja-b1 p120, validation); nearest pass 22 (+37%, [982,107]).
 * Of the calls that clear `GLOW_CORE` and `GLOW_REST` and fail only this, the nearest is depth 6 (-62%, kuaikan-855123 p4 [582,722]), then 5 (es-112 p8 [517,1153]) and 1-3 (ko-strip-116 p1, es-120 p2, ja-fix p11 [62,249], depth 1): nothing between 6 and 22, no decision within 10%. ja-fix: p11 (fail, depth 1), p12 and p39 (decided by `GLOW_CORE`).
 * From the logged values 14.4 and 17.6 change no unit (not re-rendered). Tuned on none (validation only). Test: clean.test.ts "a glow attached to the lettering ..." (a deepest shell 16 off is glow, 15 is not; fails at 15 and 17).
 */
const GLOW_MIN = 16;
/**
 * The deepest shell lies at most this many shells from the mask (pass = attached to the lettering: the fade starts at its edge). A deeper one is a ring of other art (a bubble's outline with paper between it and the lettering) or a band of tone further out. The 4 accepted glows have it at shell 1, 1, 1 and 4 (ja-b1 p120 [982,107], [1078,1110], [0,179] and [29,1250]:
 * nearest pass 4, -20%). Calls that clear the other tests and fail here: ja-fix p39 [1017,53] at shell 7 (nearest fail, +40%): the black outline of the jagged bubble with 6 px of paper between it and the text (depth 86, fading to 1 off the surface). Without this test that unit's bubble paper goes to the net (the first run of this change, which had no such limit, repainted it as dark
 * hatching: worse); then 28 (zh-b1 p13 [805,374], depth 20, rest 0). Others fail more tests: 15, 16, 20, 30, 40. One decision on ja-fix (p39, fail). Test: clean.test.ts "a glow attached to the lettering ..." (the deepest shell 5 out is taken, 6 is not; fails at 4 and 6).
 * Held-out (96 random pages outside the suite, every detection erased as speech, real LaMa on the accepted ones; P9OutlineSmear): 142 calls, 4 accepted: 3 better (ja-b1 p89 white text on grey, kuaikan-853722 p5 outlined text on green,
 * es-112 p26 a site banner) and 1 false accept exactly at this cut-off (b2 p7 [3701,4281], core at shell 5, a box of tone and line art with no lettering, lineH 9: the tone became a smoother wash).
 * 4 would refuse it but also the p120 unit at shell 4: no margin on either side. All the glow constants are tuned on validation (p120) only; ja-fix has no glow lettering.
 */
const GLOW_CORE = 5;
/**
 * The fade's last shell is within this many levels of the surface (pass = the fade reached the surface, so the hole ends on it). A step edge (the lettering beside a dark panel, a tone the far shells do not share) never gets there. The 4 accepted glows end 2, 2, 2 and 0 off (nearest pass 2, -75%); calls that clear the other tests and fail here: 14 (+75%, stop-smoking es-114 p1 [182,1047], depth exactly 16),
 * 18 and 21 (ja-b1 p104 [78,996], [1088,1167]) and 29 to 226 (the rest). Nothing between 2 and 14. ja-fix p39 [1017,53] ends 1 off (pass; refused by `GLOW_CORE`). Tuned on none. Test: clean.test.ts "a glow attached to the lettering ..." (a fade ending 7 off is taken, 8 is not; fails at 7 and 9).
 */
const GLOW_REST = 8;
/**
 * Px the hole goes past the end of the ramp (a size). The ramp ends where its median stops approaching the surface, which is not where the net stops seeing it (2 off the surface at [1078,1110], 0 at [29,1250]); a hole that ends there keeps a faint ghost where each glyph was. Measured on ja-b1 p120 [1078,1110] and [29,1250] (validation, headless real LaMa, ramps ending 4 and 15 px out):
 * 0, 1 and 2 px leave grey fragments, 3 and 6 are clean; 4 is the largest growth of the trace (`DILATE_MAX`, clean.ts). Nearest fail 2 (-50%), nearest pass 3 (-25%), THIN on the pass side (two units of one page). No ja-fix evidence (no glow). Test: clean.test.ts "a glow attached to the lettering ..." (the hole is 4 px past the end; fails at 3 and 5).
 */
const GLOW_PAD = 4;
/** The fewest pixels a shell of `glowMask` holds to have a median (a sliver at a page edge says nothing). A size guard, not a pass/fail on any unit. Test: clean.test.ts "a glow attached to the lettering ...". */
const GLOW_SHELL = 32;
/**
 * `s` (lettering the net will repaint) grown to the end of its glow. A blur or shadow round the lettering fades into the art over a few px; a hole that stops inside the fade hands the net a ramp to extend inward, and it paints a dark (or pale) smear where each glyph was (ja-b1 p120 'やっべぇいい…', '本当に気持ちいい…').
 * The fade is read from the pixels: the median luma of each shell of pixels `k` px from `s` (chamfer distance, k = 1 to `GLOW_REACH` lines of text, `lineH`) against the surface beyond it (the median of the last three shells). The shell farthest from the surface is the glow's core. It is a glow when the core is at least `GLOW_MIN` levels off
 * the surface (`GLOW_MIN`), within `GLOW_CORE` shells of the mask (attached to the lettering) and its ramp approaches the surface shell by shell until within `GLOW_REST` of it, inside the reach; the mask then grows to the end of the ramp plus `GLOW_PAD`. Lettering with no glow (every shell at the surface), a gradient (a shell's median is its mid value), a step edge
 * and a ring of art beyond paper are returned unchanged. Speed lines and tone are thin or speckled: the median ignores them.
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
 * The search window of `flatCaption` round a free text: this many px (`min`) or this share of the text's own size (`share`, per
 * side), whichever is larger. A caption that ends inside the window, with a closed flat rectangle round the text, gets its box as the
 * lettering room; one that ends beyond it keeps the normal art layout ("search one text-sized margin"). The flood then works in the
 * window grown by 24 px (`flatInterior`'s crop), so a caption is found up to `min` + 24 px (or `share` + 24) from the text. This is a
 * lettering-room function of the erase file: `layout-mutation.md` has no row for it (`layout-numbers.md` lists L100 and L101 as
 * UNTESTED). `flatCaption` ran on 10 suite pages, 38 calls, no pass/fail decision value; mutation (-10%, +10%, off for each): 0 of 6 pages
 * change, so the window is invisible on the suite; the tests build the cases (a caption 84 px from a 40 px text is found, 92 is not; one
 * 170 px from a 300 px text is found, 180 is not) and fail for min 57.6, 70.4, 0 and share 0.45, 0.55, 0. Inherited ("ponytail"), never
 * tuned. Tests: `rules-pixels-b "a caption box is found when it ends within 64 px..."` and `"...within half the text's own width..."`.
 */
const CAPTION_SEARCH = { min: 64, share: 0.5 } as const;
/**
 * How far (px) beyond a caption container the frame is looked for (`flatCaption`'s `frame`): the longest stroke plus antialiasing a frame may have. A cap, not a pass/fail: the measured run
 * stops at the paper beyond the frame (es-114 p1's 3 px white frame: 5 px from the flood's eroded edge). Never tuned; one page measured.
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
 * The largest channel difference (levels) from the paper colour that a gradient, screentone, soft edge or ghost line stays within and
 * an outline, lettering or line art exceeds. Four sites, one question ("is this still faint paper?"): `layoutRoom` calls a pixel
 * crisp (a wall for the column repair) when it is over SOFT from `bg` (mutation id `SOFT.crisp`), and `flatInterior` floods the loose
 * flood within SOFT of the paper colour, whose extra over the strict `PAPER` flood is what `LOOSE_GROW` reads as shading (`SOFT.flood`;
 * a caption uses `PAPER + CAPTION_LOOSE` instead). Inherited from the flood and not tuned on its own: both sites take every
 * pixel of the balloon crop, so the decisions form a continuum of whole levels with no gap. Crisp site (46 pages, 10.6M pixels):
 * 4.9M over, 5.7M at or under; nearest over 71 and at-or-under 70 (1.4%, ja-fix p004 and raw-review p2), 299,048 pixels within 10%.
 * Flood site (54.9M pixels): 48.7M within, 6.2M outside; nearest 70 within and 71 outside, the same pages. The one measured faint line
 * is the ghost of a panel edge under the "AH, BUENO" balloon (es-strip es-120 p2), 29 levels off the paper, 41 under the cut-off;
 * the synthetic 150 of test/clean.test.ts is the crisp side. Tuning pages (ja-fix): none decides it. Validation: no page has a
 * gap. THIN only in the sense that every level is a decision. Mutation (49 pages, units whose planned fields change): crisp -10%
 * (63) 1 unit of es-121 p3 [interior], +10% (77) 2 units on es-121 p2-3, off 1 unit (zh-soshiki-2 p6: one row across the balloon's
 * neck widens, neutral); flood -10% 6 units of ja-fix p011 [unit count, removed, added], +10% 2 units of ja-fix p010 and p012
 * [interior, patch] (the room is identical, only the erase mask moves), off 11 units on ja-fix p010-p012 (p011: the touching
 * balloons regroup, the left unit's box grows over the lower balloon; neutral). Tests: test/clean.test.ts "the repair leaves out a
 * crisp break..." fails with the crisp site off; "a bubble with a soft outline..." fails with the flood at the strict tolerance.
 * Third site, `glow` in `flatInterior` (`SOFT.glow`): a pixel within SOFT is the tint of lettering, which the retry may cross within `HALO`
 * px of a lettering box. A reach of the same level, no decision of its own: 5 balloons of the suite retry (ko-strip-116 p1 and p2, es-120 p2,
 * es-121 p1 and p2), none on ja-fix. Test: test/rules-room.test.ts "a glow ringing the lettering does not wall the flood in" (fails with the retry off).
 * Fourth site, the crisp reading of `INK_SHARE` (`SOFT.ink`): ink over SOFT is a drawing, ink between `PAPER` and SOFT is the glow of lettering; the
 * decisions and nearest values are in its doc.
 */
export const SOFT = 70;

/**
 * The flood's own staircase, in px: the 1 px erosion (`erode(shut, 1)`) the flood leaves round every speck, glyph and outline. Two sites in `layoutRoom`:
 * (1) unset pixels in a column between two pixels of the flooded interior: a run this long or shorter is left alone (a run beside lettering the trace filled
 * is no such staircase: it is a crack of the lettering's own gaps, paper like any other); (2) a pixel of a shade band within this many px of the flood in
 * its row is the ring along an outline, not part of a band, and stays out. Whole-pixel run lengths (1): of 9.87M runs seen (46 pages) 1,665 are longer than 1 and a candidate for the repair; nearest
 * over: 2 (zh-b1 p13) and 3 on the tuning set (ja-fix p007); nearest at or under: 1 (zh-b1 p13), 0 on ja-fix p004. The
 * margin is one pixel by construction (no 10% below 10). Mutation: 0 changes 1 unit of zh-b1 p13 [interior], 2 changes 1 unit of
 * ko-strip-116 p3 [interior], off (always repair) the same unit of p13; none on ja-fix. Site 2: a distance of 1 to 3 px changes none of ja-fix p8 / p68, zh-b1 p9
 * (their shade band fills along the outline, 1 to 2 px each way, which flips a wrap: with the guard off 'mostly in' becomes 'mostly / in', 'No, me!!' two lines) and
 * moves the ja-b3 p2 lobe 22, 21 and 19.5 px (the guard off: 21.5). Tests: test/clean.test.ts "a single unset
 * pixel across the interior is the flood's staircase..." fails at 0 and at 2; "a one-row crack between rows the lettering trace filled..." fails when the run beside the trace is left alone;
 * "the flood's ring along an outline is no shade band..." fails with site 2 off.
 */
const STAIRCASE = 1;

/**
 * The widest run of unset pixels, in px, that still counts as paper when English is laid out in a balloon: `layoutRoom` fills a
 * run of up to this many between interior pixels of a column (a longer one only where it is a shade of the paper, see there), `interiorSpans` joins runs of a row split by a gap of up to this
 * many (a speck of ringing, a glyph's antialiasing the flood left out), and `REPAIR_GAIN` counts the repair in multiples of it.
 * It was two separate defaults of 8 (`reach`, `bridge`); there is no evidence for either alone, so they are one number. Whole
 * pixels: 345,243 gaps seen (46 pages), 284,094 within and 61,149 over; nearest within 8 and over 9 (12.5%, ja-fix p004 and
 * raw-review p2); 31,025 gaps at exactly 8 sit on the cut-off. Mutation: 7 changes 1 unit [interior] of zh-soshiki-2 p39, 9 changes
 * 2 units [interior, parts] of zh-soshiki-2 p6, off (never bridge) 9 units on zh-soshiki-2 p6/p39 and kuaikan-853722 p3; none on
 * ja-fix. Looked-at example (off, soshiki p6 unit 1): a row cut at a glyph gap, the lettering room loses a pixel run: worse; -1 and +1
 * move one row of one unit by a few px. Tests: test/clean.test.ts "a row of a bubble's interior is one run across a speck gap..." and
 * the ghost-line tests fail at 0; the ghost-line tests also fail at 9 (their 9 px break would be bridged); 7 changes no test.
 */
const BRIDGE = 8;

/**
 * The largest per-channel difference (levels) from a flat colour that is still the same paper: JPEG noise and a gradient's slope, not an
 * outline or lettering. Sites (mutation id `PAPER`, one id with four ops): the strict flood of `flatInterior` (`<=`) and the caption
 * flood of `flatCaption`, the `dark` ink of `detach` and the `inkPixels` of `INK_SHARE` (`>`), and `soak`'s faint halo (`>`, slice B).
 * Fifth site, `layoutRoom`'s shade (`PAPER.shade`, `<=`): a run of unset pixels in a column is the same paper as the interior pixel at its end when none is over this from it.
 * Decisions on the one page that has it (ja-b3 p2, the lower lobe; 65 long runs between interior pixels, 29 of them the flood's ring): of the 36 away from the flood 24 pass and 12 fail; nearest pass 25 levels (0%, 13 runs),
 * nearest fail 26 (+4%, 9 runs): THIN, one page, a continuum like the flood's own cut. Corpus (60 pages, zero LLM): no other unit changes. Test: test/clean.test.ts "a band the flood's tolerance cut off, of the same paper as the shade under it..." fails with the shade off.
 * `soak` and the flood were 24 and 25, two values for one question; they are one number now. Per-pixel decisions in whole levels over
 * 49 pages (93.9M, 59.0M over / 35.0M within; 1.09M within 10%): nearest 24 and 26 on the tuning set (4.0%, ja-fix p004), 25 on both
 * sides on validation (0.0%, kuaikan-855123 p4, a caption). A continuum, no gap; no page decides it by itself. Mutation -10% (22) and
 * +10% (28): 15 units on 3 validation pages (zh-soshiki-2 p6: 8 units [box, interior, patch, parts], zh-soshiki-2 p39, kuaikan-853722
 * p3); none on ja-fix at the screened pages. Looked-at example (-10%, soshiki p6): every row of the room moves by a few px, no row
 * opens or closes: neutral. No test pins the number; the flat/shape tests of test/clean.test.ts hold for 22 to 28.
 */
const PAPER = 25;

/**
 * The share of the detector box (its area) that the flooded interior may hold inside the box (±`BOX_SLACK` px) of a bubble: `[min, max]`.
 * A flood of under a quarter of the box is a sliver (a closed pocket of the lettering, a counter) and the rest of the box is not paper;
 * over 1.1 times the box the interior is another region than the detection (a 40×40 box in a closed 44×44 paper region, ratio 1.21,
 * would repaint the strip round it). Inherited from the first version (the literals 0.25 and 1.1). Never in band: of 255 flat-fill
 * decisions (46 pages) none rejects. Nearest accepted ratio to the minimum: 0.38 on the tuning set (ja-fix p012, 52% over), 0.30 on
 * validation (ja-b1 p104, 21% over); to the maximum: 0.91 (ja-fix p081, 17% under) and 0.87 (ko-strip-116 p5, 21% under). No
 * mutant changes any page (invisible, never in band). Kept for the two off-suite cases above, each pinned by a synthetic test:
 * test/pixels.test.ts "a detection holding only a closed 20×30 pocket of paper is no bubble" (fails with min 0) and "a 40×40 box in
 * a closed 44×44 paper region is no bubble" (fails with max off).
 */
const BOX_FILL = [0.25, 1.1] as const;

/** A bubble's flooded interior and its colour. `shape`: the paper is not flat, so the mask is for layout only, never painted. */
export type Interior = { mask: Mask; color: Rgb; shape?: true };

/**
 * How many tries `bubbleInterior` makes when the flood leaks: try `gap` 1..LEAK_CLOSE, each time with the outline thickened by `gap - 1`
 * more px (closing a gap up to 2×gap px wide), so at most 3 extra px. A parameter of a loop, not a comparison: no pass/fail values
 * exist; the evidence is the mutation (49 pages): 3 tries change 4 units of ja-fix p011 [unit count, removed, added], 5 tries 4 units
 * each on ja-fix p011 and p012 (so ±1 is THIN, 25%), no retry (1) 1 unit of raw-review p1 [box, interior, stroke, pending, patch]:
 * looked-at example (off, raw-review p1): the elliptical balloon is not flat-filled any more and falls back to inpainting its
 * glyphs: worse. The ja-fix regroupings (crops `mut-L830.gaps*`) were not judged. Test: test/clean.test.ts "a balloon whose outline
 * is a dotted ring is filled inside it..." fails with 1 or 3 tries (the 6 px gaps of its ring need the fourth); 5 changes no test.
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
 * The largest radius (px) of the disc `detach` fits to tell art from lettering: the radius grows from 1 while the disc still leaves
 * more than `ART_INK` of the glyph ink, so strokes thinner than 2×radius are lettering and thicker ink is art; 8 caps the growth.
 * A loop bound, no pass/fail values; mutation: 7 and 9 change 1 unit of
 * zh-b1 p9 [interior, patch], off (radius 1) 4 units of zh-soshiki-2 p6 and 1 of p39 [interior, patch]. Looked-at example (off,
 * soshiki p6): the bottom row of the room changes by a few px: neutral. Test: test/clean.test.ts "lettering overlapping a thick art
 * stroke that leaves its box is erased..." fails at radius 1; 7 changes no test.
 */
const ART_DISC = 8;

/**
 * The share of the glyph ink the opening disc may still leave (`detach`): while the eroded glyphs keep more than this share of
 * their pixels the disc grows, so the radius ends at the thickest stroke of the lettering. Per radius step (665 calls, 43 pages): 454
 * keep more (grow), 211 keep ≤10%; nearest grow 0.25% over (ja-fix p068), nearest stop 0.52% under (ja-fix
 * p023); validation 7.5% over (zh-soshiki-2 p39) and 0.0% under (comic-fuz ja-44997 p1): THIN on both sides, a continuum of pixel counts.
 * Mutation: -10% 1 unit of es-121 p2 [interior, patch], +10% 1 unit of es-114 p5, off 4 units of soshiki p6 and 1 of p39; none on
 * ja-fix. Looked-at examples: not judged (patch-only changes). Test: test/clean.test.ts "lettering overlapping a thick art stroke..."
 * fails at 20%; 5% changes no test. Not moved (no ja-fix evidence).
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
 * How many times the typical size of a bubble's lettering (`drawings`: the longer side that half of its ink lies in pieces up to) both sides of a piece of ink outside the lettering boxes must
 * reach for it to be a drawing in the balloon, a small head or chibi face, and stay (pass = drawing). Lettering is glyph-sized pieces; what the reader missed (a stray "…", a heart, a neighbour's glyph the
 * flood reached) is about a glyph across; a head is a few glyphs. Measured with the ratio shorter side / size over the 22,043 pieces of at least 12 px of every flat balloon job on 140 pages (45 suite pages, 23 of them ja-fix, the tuning set, 4,039 pieces; and 95 jump pages): 192 lie outside the boxes. Two pass, both validation (Dandadan p9 the ponytail head 54 × 58 against a size of 23, ratio 2.35, +57%; Dandadan p8 the head 46 × 45 against 22, 2.05, +37%); nearest fails 1.13
 * (-25%, Dandadan p9, a 26 × 30 dark wedge mark above-left of the head, which joins the head by `DRAWING_REACH`), then 1.12 and 1.04 (Dandadan p14, a 29 × 47 piece beside the lettering), 0.96 and 0.95; ja-fix (tuning): 52 pieces outside the boxes, the largest 0.87 (-42%, p11, 20 × 22 against 23), none passes. Not THIN by margin, but the passing side is two drawings. The cut-off lies
 * in the empty range 1.13 to 2.05 of the data, so it is not tuned on ja-fix (which holds no drawing) and is the validation's to confirm. Mutation (decision list, no piece lies between 1.13 and 2.05): 1.35 (-10%) and 1.65 (+10%) change no decision on any page. Test: rules-pixels-b.test.ts "a piece outside the lettering boxes
 * with both sides 1.5 times the lettering's size is a drawing" (36 px against 24 passes, 35 fails; fails at 1.4 and 1.6); clean.test.ts "a small drawing floating in a bubble's paper ..." (fails without the rule: the head is erased). Validation result: both heads kept (Dandadan p8, p9: the 2 pages whose erase pixels changed), 60 suite pages 0 differences. Crops: `DRAWING_SIDE/`.
 */
const DRAWING_SIDE = 1.5;

/**
 * The share of a piece of ink that must lie in a lettering box for it to be lettering (`drawings`; pass = lettering): lettering pokes a few px out of its detector box, a drawing lies beside it. Same 22,043 pieces: 21,851 are
 * lettering, 192 not. The pieces that can decide anything are the ones as large as `DRAWING_SIDE` asks: 17 lettering pieces reach it and all lie wholly in their boxes (share 1.00), the 2 drawings share 0.00; no big piece lies in between. Over all pieces the nearest
 * lettering shares 0.51 (+2%, Dandadan p18, 10 × 20) and the nearest drawing 0.47 (-6%, ko-strip-116 p2, a 6 × 4 speck): THIN (a continuum of two pieces), but too small to be a drawing, so only their few px of ink weigh into the size. ja-fix: every piece
 * is 0.00 or 1.00 (4,039 pieces), so it is not tuned on ja-fix. Mutation (decision list): 0.45 and 0.55 change no drawing on any page; validation result: no decision of any drawing moves. Test: rules-pixels-b.test.ts "a piece is lettering when half of it lies in a lettering box" (20 of 40 columns is, 19 is not; fails at 0.45 and 0.55). Crops: `LETTERING_SHARE/`.
 */
const LETTERING_SHARE = 0.5;

/**
 * How far from a drawing, in typical lettering sizes, a piece of ink outside the lettering boxes still goes with it (its eyes, its hair, the marks that point at it): ink outside the boxes links when
 * within this many sizes (rounded to px) of each other. Two drawings on the 140 pages, one decision that depends on it: the dark wedge mark 26 × 30 above-left of Dandadan p9's head, 6 px from the head or less (0.26 sizes of 23): at 0.1 (2 px) it is left out, the box
 * shrinks from [554,456,617,523] to [563,465,617,523] and the wedge is erased (nearest fail, -80%); from 0.25 (nearest pass, 6 px, -50%) to 1.0 (+100%) the box is the same on both pages (re-measured at 0.1, 0.25, 0.5, 1.0), so there is no fail side above (nothing else lies near a drawing).
 * One case on one drawing. Not tuned on ja-fix (no drawing); validation result: p8, p9 boxes unchanged by 0.25 to 1.0, suite 0 differences. Mutation: 0.4 and 0.6 change nothing; 0.1 changes the p9 box. Test: rules-pixels-b.test.ts "a small mark goes with the drawing within half a lettering size" (12 px of 24 joins, 13 does not; fails at 0.4 and 0.6). Crops: `DRAWING_REACH/`.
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
 * How far from a text box `growGlyphs` looks for the glyphs it cuts: a share of the box's longer side, on every side. A size, not a pass/fail value (a piece that runs on to its edge is outline or art). The detector's box can stop a whole stroke short
 * of a big or stylised glyph (ja-b3 p1: a 110 px て ends 37 px above its 357 px box). The window has to hold the farthest tip: that one lies at 0.10 of the longer side, so 0.2 leaves it room. Mutation: not run (no corpus page has a tip this far).
 */
const CUT_REACH = 0.2;
/**
 * A glyph tip lies further than this from the box (px) for `growGlyphs` to grow the box over it. The erase's trace reaches this far past a box already (`clean.ts` pads the text box by 8 px, `GLYPH_MARGIN` adds 24): a glyph cut by less is traced whole, one cut by
 * more touches the edge of the trace and goes for outline, so it stays on the page; the OCR crop (a 15% margin) cuts it too, and `detach` calls a thick stroke running out of the lettering boxes art, so it is not erased with the balloon's fill. Of the 68 pieces of ink
 * on the 90 ja-fix pages that half lie in a detector box, poke out of it and stop short of the window (`CUT_REACH`), 67 poke by 28 px or less (nearest fail 28, 12% below the cut-off: p80, a whole shout; the rest 24 or less, most 1 to 10) and one by 47 (ja-fix p61: the first glyph of a shout, its
 * tip lies above the box); held out: ja-b3 p1 has one at 37 (16% above the cut-off, the nearest pass) and ja-b2 p17 one at 90 (the foot of the け of 見つけた). THIN: the nearest pass is a held-out page. Mutation: not run.
 */
const CUT_MIN = 32;
/**
 * `growGlyphs` takes a piece only when it holds at least this share of the box's ink (pass = a main part of the lettering): a big glyph is, a stray stroke of art that half lies in the box and runs out of it is not. The pieces that poke further than `CUT_MIN` (of the 512 OCR-sweep pages only ja-b2 p17 and ja-fix p61 grow a box with it; zh-b1 p9 grew one before this share existed): ja-b3 p1's て 0.181, ja-b2 p17's け 0.166,
 * ja-fix p61's shout glyph 0.032 (+60%: the nearest pass), and zh-b1 p9's hair line past a white balloon, 0.004 (80% below: the only fail; it grew the box over the face beside it and the lettering 18%). No ja-fix piece fails (p61 passes). THIN: four pieces. Mutation: not run.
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
 * How far past the detector box the flood's crop reaches, in px per side (`flatInterior`): the outline of a bubble that the detector
 * box cut short must still lie inside it, and what lies beyond is not the bubble's. A crop size, no pass/fail values; mutation (49
 * pages): 21.6 and 26.4 each change 15 units on three validation pages (zh-soshiki-2 p6 8 units, p39 4, kuaikan-853722 p3 3: [box,
 * interior, stroke, patch, pending, parts, spread, glyphH]), off (0) 18 units; none on ja-fix. THIN (±10% changes pages).
 * Looked-at example (-10%, soshiki p6): the balloon no longer closes inside the smaller crop, loses its room and its flat fill and
 * its glyphs are inpainted: worse. Tests: test/clean.test.ts (dotted ring, soft outline, 44×44 pocket) fails at 0; the seed test of
 * test/rules-room.test.ts also at 12.
 */
const CROP = 24;

/**
 * The least side (px) of the flood's crop: under it the page edge, which counts as a wall, closes the whole crop, so an isolated mark on
 * a thin page would be "a bubble" and erased. A degenerate-input guard, never in band: the crop side is bubble side + 48 unless the page
 * is narrower; 674 decisions on 50 pages all fail (nearest 62 px on validation, kuaikan-853722 p3, 287% over; 106 on ja-fix p4, 563%).
 * No mutant exists (no off mutant, invisible never in band). Test: test/pixels.test.ts "a 10×80 page with a whole-page detection is
 * no bubble" fails at 0.
 */
const MIN_CROP = 16;

/**
 * Where the flood is seeded, as a share of a lettering box's side from each edge: a box poking past a curved outline must not seed
 * the panel outside it, so seeds lie on a grid of 3 px within the middle (1 - 2×SEED_INSET) of the box. A parameter, no pass/fail
 * values; mutation (49 pages): ±10% changes ja-b1 p13 [interior, patch] and zh-b1 p9 [patch], off (0) 4 units of zh-soshiki-2
 * p6 and 1 of raw-review p2 [box, interior, patch, stroke]; none on ja-fix. A box whose corner pokes 10 px outside a round outline
 * seeds the panel with 0 and not with 0.15: synthetic test test/rules-room.test.ts "flood seeds sit in the middle of a lettering
 * box" (fails at 0; at 0.3 test/clean.test.ts "a bubble with a soft outline..." fails). Looked-at examples: not judged.
 */
const SEED_INSET = 0.15;

/**
 * The slack (px) round the detector box inside which a flooded pixel counts as the balloon's own (`bx`, and the boxes of joined balloons
 * `os`): what the flood holds beyond it is a tail or a neck at best (`BEYOND`), and the gain of the loose flood is measured inside it
 * (`LOOSE_GROW`). A parameter; mutation (49 pages): 1 and 3 change 2 units of ja-fix p011 [box, interior, patch] (3 also p010 1 unit),
 * off (0) 2 units of p011. THIN on a tuning page (±1 = 50%). Looked-at example (1, ja-fix p011, two touching balloons): the left
 * balloon's room is cut away in a dozen rows by the neighbour's box: worse. Test: test/pixels.test.ts "a 40×40 box in a closed 44×44
 * paper region is no bubble" fails at 0; 4 changes no test. Not moved (no better example).
 */
const BOX_SLACK = 2;

/**
 * How much looser than the paper tolerance the caption flood is: `flatCaption` floods a caption's rectangle within `PAPER + 10`,
 * and what that finds beyond the strict flood (`LOOSE_GROW`) is shading, where a bubble uses `SOFT` (a caption's edge can have less
 * than SOFT of contrast, so only a modestly looser flood rejects a tone step inside the rectangle). Per-pixel whole levels over the 8
 * pages with a caption flood (6.6M pixels, 5.0M within / 1.6M outside): nearest within 35 and outside 36 (2.9%) on validation
 * (kuaikan-855123 p4); no ja-fix page. Mutation (±10%): no page in band (0 of 6 pages), off: no change: invisible on the suite.
 * Synthetic test: test/rules-room.test.ts "a caption whose tone steps by 30 levels is not one bounded rectangle" (a step of 30 is
 * rejected, one of 45 is a real edge; fails at 0 and at 45). Not moved.
 */
const CAPTION_LOOSE = 10;

/**
 * How much more the loose flood may hold than the strict one, inside the box: over this multiple of the strict area (`area`, in the
 * detector box and the joined balloons' boxes) the extra is shading, a gradient, a screentone or a soft edge, not a crisp outline,
 * and the balloon is not flat (null; or the `shape` when the extra is a soft outline, `BEYOND`). Separates a crisp-outlined balloon
 * (loose ≈ strict) from a shaded or airbrushed one. 337 decisions, 50 pages: 43 over, 294 not; nearest over 0.55% (ja-fix p011,
 * loose 30,788 px), nearest not over 0.42% (ja-fix p010, 17,204 px), validation 0.68% (ja-b1 p104) and 1.22% (ja-b1 p13);
 * 30 decisions within 10% (15 each side): THIN on both sides, on the tuning pages. Mutation: ±10% changes ja-fix p010, p011 and
 * p012 (box, interior, patch, rooms; 1.08 changes 6 units, 1.32 changes 6), off 11 units over the same pages [unit count, removed,
 * added, box, interior, patch]. Looked-at examples (ja-fix p011, two touching balloons; -10%, +10% and off): the unit grouping
 * of the two balloons changes (one unit becomes two or the box of one is cut); the base gives each balloon its own room: no
 * better example. Test: test/clean.test.ts "a bubble with a soft outline is kept as a layout-only shape" fails with the rule off;
 * no test pins 1.2. Not moved: no better ja-fix example.
 */
const LOOSE_GROW = 1.2;

/**
 * The share of the detector box (its area) that a flood may hold outside the box and the joined balloons' boxes. Two sites, one idea
 * (a flood past the box is the panel, unless it is a tail): (1) strict flood beyond the box, over this share = an outline gap: the
 * attempt leaks and `bubbleInterior` retries with a thicker outline (`LEAK_CLOSE`), `L977.beyond`; 572 decisions on 47 pages, 2
 * over, 570 not; nearest over 47% (raw-review p1), nearest not over 57% (zh-b1 p9) on validation, 97.5% on ja-fix p9; none
 * within 10%. Mutation: off 1 unit of raw-review p1 [box, interior, patch], ±10% no page in band. (2) the loose flood beyond the
 * box over this share = a soft or hatched outline, which leaves only the layout `shape` (`L961`, `allowSoft`): 11 decisions on 3
 * pages, 3 over and 8 not; nearest over 87.5% (ja-fix p012), nearest not over 99.3% (ko-strip-116 p1). Mutation: off (shape never
 * allowed) 2 units of ja-fix p011 [interior]; looked-at (ja-fix p011): the right balloon's room loses its lower part over the neck
 * and the left balloon loses its room: worse. Tests: test/clean.test.ts "a balloon whose outline is a dotted ring..." (site 1 off
 * fails), "a bubble with a soft outline is kept as a layout-only shape" (site 2 never allowed fails) and test/rules-room.test.ts
 * "a balloon on a dark panel with a broad airbrushed edge is no layout shape" (site 2 always allowed fails).
 */
const BEYOND = 0.12;

/**
 * The share of the flooded interior (`area`) that may be ink (glyph pixels over `PAPER` from the paper, inside the eroded interior): over
 * it the balloon holds a drawing or heavy lettering, not paper with some glyphs, and painting it flat would erase them. Two readings of
 * one number: when the ink over `SOFT` (crisp: strokes, outlines, art) is over it, the interior is none (`null`, the glyphs are inpainted
 * and the English is set in the lettering's box); when only the tint between `PAPER` and `SOFT` takes it over (the glow of lettering: it
 * is no drawing, but the paper under it is not flat) the balloon is still where the English goes, so it comes back as the layout-only
 * `shape` and the lettering is erased as before. 549 decisions, 57 pages (537 bubbles, 12 caption rectangles: the tint reading no longer refuses a rectangle, which is laid out in and never painted; its crisp reading still does).
 * Crisp reading, bubbles: 1 over, 536 not; nearest over 21.6% (zh-b1 p7, 0.4255, a sound effect over art), nearest not over 13%
 * (zh-b1 p9, 0.3044), then 18% (ja-fix p039, 0.286) and 22% (ja-fix p030, 0.2728), ko-strip-116 p1's glowing lettering at most 0.2463
 * (30% under). Tint reading (crisp not over): 4 over, 532 not; nearest over 0.3% (ja-fix p039, 0.351, a jagged balloon with an inner
 * outline) and 7.2%, 8.6% and 34% (ko-strip-116 p1, pink glowing lettering), nearest not over 1.5% (ko-strip-116 p1, 0.3448), then 9.4%
 * (zh-b1 p9) and 13.8% (ja-fix p030, 0.3015): THIN on the tuning set, but it only decides a flat fill against a layout-only room.
 * Not moved. Mutation (inherited, when over meant none): -10% 1 unit of zh-b1 p9 [bg, box, glyphH, interior, patch], +10% and off
 * 2 units of ko-strip-116 p1 [box, interior, patch, stroke]. Tests: test/rules-room.test.ts "a balloon whose interior is over a third
 * drawing is no flat balloon" (crisp reading) and "lettering whose glow takes over a third of the balloon keeps the balloon as its room"
 * (tint reading; fails with the old `null`).
 */
const INK_SHARE = 0.35;

/**
 * The margin (px) at the search or page edge that a caption rectangle's bounds must clear (`flatCaption`): a component that reaches the
 * edge of the search box is closed by the edge, not by a caption boundary, so it says nothing about layout. A parameter; on the
 * suite 10 decisions on 6 pages, none changes (mutation ±1 and off: 0 of 5 pages, invisible). Test: test/clean.test.ts "caption layout
 * bounds require a closed flat rectangle..." (the page-edge caption) fails with the rule off, not at 0 or 4.
 */
const RECT_EDGE = 2;

/**
 * The share of its bounds that a caption component must fill (`flatCaption`): ellipses, jagged balloons and art fill less and must not
 * constrain layout. 3 decisions on 2 pages, all under it (rejected); nearest 57% under (es-114 p5, validation); nothing fills 98% yet
 * is rejected on the suite. Mutation: no page in band, off 0 of 2 pages. Test: test/clean.test.ts "caption layout bounds require a
 * closed flat rectangle..." (the jagged caption) fails at 0 and at 0.9.
 */
const RECT_FILL = 0.98;

/**
 * The share of a lettering box that the flooded interior must cover: ink joined to an outline or panel line, or a half-covered box,
 * leaves source characters behind and gives typesetting no room (the centre must also lie inside). 635 decisions, 47 pages: 1 under
 * (no flat interior), 634 not; nearest under 40% under (ja-b1 p104, validation: 36% covered, the 'は' joined to the outline walls its
 * paper off; it is laid out in the `shape` of the lettering-crossing flood, nothing painted), nearest not under 9.9% over (zh-b1 p9,
 * validation: THIN) and 20.9% over on ja-fix (p030). Mutation: +10% 1 unit of zh-b1 p9 [bg, box, glyphH, interior, patch],
 * -10% and off no page. Synthetic test: test/rules-room.test.ts "a lettering box that art covers by more than 40% leaves source
 * characters behind" (fails at 0). Not moved.
 */
const COVER = 0.6;

/**
 * How far (px) from a lettering box the paper may not be sampled for its colour (`flatInterior`): lettering and its glow (pink or
 * black halos pass the flood tolerance) are not the background. A parameter; mutation (49 pages): 5 and 7 change 5 and 2 units of
 * kuaikan-853722 p3 ([unit count, removed, added, pending] and [box, interior, patch, stroke]), off (0) 5 units there; none on ja-fix.
 * Looked-at example (off, kuaikan p3): the units of the three-line balloon regroup: not better. Test: test/rules-room.test.ts "the colour
 * of the paper comes from pixels away from the lettering" (a 5 px halo; fails at 0).
 */
const NEAR_TEXT = 6;

/**
 * The fewest text-free samples (px) a paper colour is taken from: lettering that fills its balloon leaves none beyond `NEAR_TEXT`, so the
 * flood 3 px clear of any ink is sampled instead (the same flatness test still has to pass). 282 decisions, 47 pages: 4 under, 278 not;
 * nearest under 15 (ja-fix p069, 53% under), nearest not under 94 (194% over, ja-fix p023 and kuaikan-853722 p3); no page near the cut-off.
 * Mutation: off 1 unit of ja-fix p004 [box, interior, stroke, pending, patch]; looked-at (ja-fix p004, the tiny "ah…♥" balloon): without
 * the fallback the balloon is no flat fill and its glyphs are inpainted: worse. Synthetic test: test/rules-room.test.ts "lettering that
 * fills its balloon leaves no sample beyond its own margin" (fails at 0). Not tuned beyond that.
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
/**
 * The least width (px) of a run that is a lobe of a peanut balloon (`interiorSpans`). Two sites, one idea: a run narrower than this is
 * a tail, a sliver or a speck, not a lobe: (1) a row's notch lies between its two widest runs only if both reach it (`L1092`; 34,831
 * runs on 47 pages: 33,234 reach it, 1,597 do not; nearest reaching 12 and nearest not 11 (8.3%) on ja-fix p4/p16 and raw-review
 * p2; 331 runs within 10%, whole pixels: THIN, a continuum); mutation: off 1 unit of es-121 p1 [interior], ±10% none; (2) a lobe's
 * piece of a row beyond the cut counts only from this width (`L1105`; 952 pieces on 4 pages: 740 reach it, 212 do not; nearest 12 /
 * 11 on ja-fix p067, 14 (16.7%) / 0 on zh-soshiki-2 p6); mutation: off 1 unit of soshiki p6 [interior, parts, spread], ±10% no page in
 * band. Looked-at example (site 2 off, soshiki p6): the two lobes of the peanut balloon are lost and the room is one hull:
 * worse. Synthetic tests: test/rules-room.test.ts "a notch counts only between runs of 12 px or more" and "a sliver beside a run
 * is no notch" (site 1), "a row too thin on one side of the cut gives that lobe no room" (site 2): each fails when its site is off.
 */
const LOBE_RUN = 12;

/**
 * The most rows (step 4 px) apart that two notch rows may lie and still be one notch: a waist is a stretch of joined rows between
 * notch rows, more than this many rows from the one before (so two joined rows or more; one joined row is a dropout of the notch).
 * 372 decisions on 30 pages: 62 are a waist, 310 are not; nearest waist 5 rows (ja-fix p016) and 3 (stop-smoking es-114 p5), nearest
 * not 1 (ja-fix p004) and 2 (es-115 p2); whole rows, so 0% by construction at 2 (THIN). Mutation: no off mutant, ±1 no page in band
 * (invisible). Synthetic test: test/rules-room.test.ts "a waist is two or more joined rows between notch rows" (fails at 1 and at 3).
 */
const WAIST_GAP = 2;

/**
 * The notch rows needed on each side of the waist (`interiorSpans`): art biting into one side of a balloon leaves notch rows on one side
 * only, and a single row is no lobe. 16 decisions on 4 pages, none rejects: nearest 6 rows (200% over, ja-fix p067 and zh-soshiki-2
 * p6). Never in band: no mutant changes a page. Synthetic test: test/rules-room.test.ts "a peanut balloon needs two notch rows on each
 * side of its waist" (fails at 1 and at 3).
 */
const WAIST_SIDE = 2;

/**
 * The share of the room's rows (first to last) that must be notch rows for two lobes: a notch that spans a short stretch of a tall room is
 * a dent. (The old `Math.max(4, ...)` floor is gone: fewer than 4 notch rows cannot have 2 on each side of a waist, so `WAIST_SIDE`
 * already refuses them.) 60 decisions on 23 pages: 50 under (refused), 10 not; nearest refused 12.7% under (ja-fix p068, 12 notch
 * rows) and 3.2% under (es-112 p8, 15 rows), nearest not refused 9.6% over (ja-fix p067, 20 rows) and 60% over (soshiki p6): THIN on both
 * sides. Mutation: off 1 unit of ja-fix p006 [interior, parts, rooms]; ±10% no page in band. Looked-at example (off, ja-fix p006):
 * a single balloon with a step in its outline splits into two lobes and its text is lettered in two rooms: worse. Synthetic test:
 * test/rules-room.test.ts "the notch has to cover a quarter of the room's rows" (fails at 0). Not moved.
 */
const NOTCH_SHARE = 0.25;

/**
 * How far (share of the room's widest row) a row's notch may lie from the median notch x and still agree with it (`interiorSpans`).
 * 360 decisions on 5 pages: 224 agree, 136 do not; nearest agreeing 0.0% (27.5 px, ja-fix p067) and 0.75% (soshiki p6), nearest not
 * 0.52% (ja-fix p008) and 2.5% (zh-b1 p9): THIN on whole-pixel distances. Mutation: ±10% no page in band, off 1 unit of zh-soshiki-2
 * p6 [interior, parts, spread]. Synthetic test: test/rules-room.test.ts "the notch rows agree on one x" (fails with the rule off).
 */
const NOTCH_SPREAD = 0.1;

/**
 * The share of notch rows that must agree on one x (`NOTCH_SPREAD`) for the notch to be a waist's and not art's: a notch that wanders is
 * a tail or art over the balloon. 10 decisions on 5 pages: 2 refused, 8 not; nearest not refused 0.0% (ja-fix p067, 16 of 20 rows at
 * exactly 0.8: THIN on the tuning set), 25% over (soshiki p6); nearest refused 61% under (zh-b1 p9). Mutation: off 1 unit of
 * zh-b1 p9 [interior, parts, spread]; looked-at example (off, zh-b1 p9): the burst balloon over the girl's face is split into
 * two lobes through the art, and the left lobe's room covers her face: worse. Synthetic test: test/rules-room.test.ts "the notch rows
 * agree on one x" (fails with the rule off). Not moved.
 */
const NOTCH_AGREE = 0.8;

/**
 * The least share of a lobe in the two lobes' area (`interiorSpans`): a lobe under a fifth of the pair is a sliver of the balloon.
 * 8 decisions on 4 pages, none refused: nearest 41% over (ja-fix p067, share 0.28) and 87% over (zh-soshiki-2 p6). Never in band: no
 * mutant changes a page. Synthetic test: test/rules-room.test.ts "a lobe that holds a fifth of the room or less is a sliver" (fails
 * at 0).
 */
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
 * How much wider than the flooded interior some row of the repaired room (`layoutRoom`) must be, in `interiorSpans` bridges (`BRIDGE`
 * 8 px, so 16), for `roomSpans` to take the repair. Separates a row cut by lettering or by a line across the paper, which gains the
 * width of what it was cut off from, from a speck of the flood's own. Exact gains per row over 46 pages (14,512 rows): 10 gain more
 * than 16 px, 14,502 do not; tuning set (ja-fix): nearest gain 45 px (181% over, p010), nearest non-gain 10 (37.5% under, p012);
 * validation: nearest gain 17 (6.25% over, ja-b1 p13), nearest non-gain exactly 16 (0.0%, ja-b1 p4): THIN, and the
 * validation side is the only thin one. This replaces the 112-call measurement of phase 2 (nearest 7 and 29) that tuned it on
 * es-strip es-120 p2 "Ah" (the reported defect); the ja-fix units it changes are p16 "Damn…!!" (gain 75) and p39 "Ah—" (gain 72).
 * Mutation: 1 and 3 bridges change no unit on the 2 pages in band; off (any gain takes the repair) 1 unit of ja-fix p010 [interior,
 * rooms]; looked-at example (off, ja-fix p010): the top row of the balloon opens a few px to the left over the lettering's edge:
 * neutral. Tests: test/clean.test.ts "a repair that gives no row more than REPAIR_GAIN bridges keeps the flooded rows" fails at 0,
 * the ghost-line tests and "the repair leaves out a crisp break..." fail at 1e9; 3 changes no test. Not moved (the thin side has no ja-fix page).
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
 * The cut-offs of `growBlock`, which grows a free-text box over the other lines of its block. Inherited literals, never tuned alone;
 * the tuning set has no page that reaches it (16 suite pages do: the strips of es-strip es-112/120/121, stop-smoking es-114/115,
 * korean-116, kuaikan-855123, and ja-b1 p104, ja-b2 p018, zh-soshiki-2 p006), so every value below is validation only.
 * Exact values on those pages, shares as a fraction of the sampled width/height. Mutation = sweep (OCR crops, 189 pages) and the
 * erase run; its looked-at examples (`mutation.md`) change only the order of the credit lines in the sent texts, never a reading.
 * `band` 6 (px): the band inside the box edge in which the caption test counts samples of the box's own colour. A size, no decision
 * value; mutation 5, 7 and off change 1 of 189 sweep pages (es-112/012, the sent texts identical), 0 of 13 erase: invisible. The
 * test builds the case (paper share of the band 47.3% at 6 px, so no caption, and 54.0% on another box, so a caption; 5 and 7 px
 * judge them the other way) and fails for 5, 7, 0. Crops: none (synthetic).
 * `caption` 0.5: the share of the band that must be the box's own colour for the box to be a whole caption, whose glyphs are returned
 * on it instead of grown (a large bold glyph fills the middle of a free text and leaves the edge another colour). 44 tests, 30 caption
 * / 14 not; nearest caption 0.522 (+4.4%, korean-116 p002 [131,2044,579,2551], a white box with "VAYA…"), nearest not 0.481 (-3.9%,
 * es-112 p008 [518,1698,720,1886]): THIN on both sides, no tuning page. Mutation 0.45, 0.55, off: 0 of 19 / 13 / 125 sweep pages
 * (0 of 3, 2, 12 erase): invisible; the test above fails for 0.45, 0.55, 0. `INK.captionDiff` (3 × `INK` between the box and its
 * ring) is the other half of that test and is documented with `INK`.
 * `border` 0.9: a row or column inked over this share of its length is a panel border or the page beyond a caption, never lettering:
 * three sites. (1) the caption's glyph columns and rows: 199 tests on es-114 p001, none a border (nearest 0.71, -21%, [498,1174,677,1236]);
 * mutation 0 of 2 pages: invisible. (2) a band under or over the box, `solid` (whole scan width): 219 bands, 2 solid (nearest 0.918,
 * +2.0%, es-114 p005 [0,2185,189,2457]: THIN), 217 not (nearest 0.563, -37%, kuaikan-855123 p004 [614,754,1156,913]); mutation 0 of 19 /
 * 43 / 43 pages: invisible. (3) widening to the glyphs: 17,062 columns, 14,952 lettering / 2110 border, a per-column continuum
 * (nearest lettering 0.8989, -0.12%, es-114 p001 [53,59,653,201]; nearest border 0.9005, +0.05%, [1,5070,402,5301]): THIN by nature;
 * mutation -10% 1 of 126 sweep pages (es-112/012, identical), +10% 0 of 119, off ≥ 1 of 115 (es-116/001: two credit lines in swapped
 * order): neutral. Tests: a column of 179 rows of 200 (a glyph) is taken, 180 (a border) is not; a band of 215 of 240 px is a line,
 * 216 a border; a column of 22 rows of 25 widens the box, 23 does not; they fail for 0.81, 0.99, off.
 * `margin` 0.1 (share of the box width, each side): how far beyond the box the scan looks for the block's glyphs and border rows
 * (two sites). Mutation 0.09: 1 of 186 sweep pages (es-112/012, identical sent texts), 0.11 ≥ 1 of 186 (es-115/001, two credit lines
 * swapped), off ≥ 1 of 186 (es-116/001, the same swap); erase ja-b1 p104, one unit; re-rendered at 0.09, 0.11 and 0 (2, 2 and 3
 * differences on that page, all the erase patch under the lettering): no visible change, neutral. The test lays dashed lettering 40 to 360 px
 * beside a box 100 to 300 and expects the scan to end at 81 and 319 (80 and 320 are the 10%); fails for 0.09, 0.11, 0.
 * `gap` 1.2 (× the glyph line height, two sites): the largest blank gap between the box and the next line of its block. Per-row
 * values in whole pixels: 4753 tests, 4455 under, 298 over; nearest under exactly 1.2 (0.00%, es-112 p008 [207,950,366,1014], gap 66
 * of line 55), nearest over 1.2013 (0.11%, es-114 p001 [27,5902,397,6226]): THIN. Mutation -10% 1 of 96 sweep pages (es-112/012,
 * identical), +10% 1 of 92, off ≥ 3 of 186 (es-113/001 and es-115/001: two credit lines swapped): neutral. Test: gap 12 rows of a 10
 * row line grows the block, 13 does not; fails for 1.08, 1.32, off.
 * `line` 1.6 (× the glyph line height): the tallest band that still is one more line of the block (taller is art). 277 tests, 58 over
 * (art), 219 under; nearest over 1.63 (+1.85%, es-120 p001 [47,541,690,773]), nearest under 1.579 (-1.3%, es-114 p005 [567,2930,666,2954]):
 * THIN. Mutation -10% 0 of 15, +10% 0 of 18 sweep pages, off ≥ 1 of 156 (es-120/004: the same 31 sent texts, one moved): neutral. Test:
 * a band of 16 rows of a 10 row line is a line, 17 is art; fails for 1.44, 1.76, off.
 * Tests in `rules-pixels-b`; crops `GROW_CAPTION`, `GROW_BORDER`, `GROW_GAP`, `GROW_LINE` (validation only; `band`, `margin` and the
 * synthetic cases have none).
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
 * `growColumn`: a row is lettering when at least `COLUMN.ink` of its pixels (inside the column's x extent) lie within `INK` of the column's pen colour; the column ends when the next inked row is more than `COLUMN.gap` column
 * widths away: the widest gap inside the one title it grows (chainsaw-man p1, the "…" dots and the gap before "！") is 53 rows, 0.49 of its 109 px width (51% below the cut-off, the nearest pass); it never grows past `COLUMN.reach` times the
 * length it started with (that title: 548 rows grown to 1035, 1.89 times, 37% below 3; the bound never binds there: the top ends on a gap, the bottom on the page edge), a bound against pen-coloured art, which keeps every row inked (none seen: 0 rows of the pen colour
 * outside the title in its columns on that page). `ink`: whole pixels, a row of the pen colour shorter than three is a speck, not lettering (that title: 16 rows of 1 or 2 pixels, one of them the row above its top, against 16 rows of 3; a 2 would move the top by one row; 33% below). Only the recovered columns of `weakColumns` reach it: none on the 512
 * sweep pages (the 90 ja-fix pages among them), so no nearest fail, no tuning or validation pass beyond that one title (0 readings changed on the sweep). THIN: one example, a validation page; `reach` is a guard without a measured case.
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
 * `PEN`: lettering of a chromatic pen is told from the lines and art round it by hue. `chroma`: the least spread of a pixel's channels (max - min, 0-255) for it to have a hue at all: the dark pixels of a line have 2 at the median and 27 at the 90th
 * percentile (a dark-brown hair line reaches 59; chainsaw-man p1 title column), the pink gradient of a panel 2 to 31 (a patch of p1), the pale glow of pink lettering 40 to 63 (es-121 p3 and the fringe of the red title alike): so 40 sits on the lowest glow pixel
 * (0%) and the gradient's top is 22% below it, a continuum with the dark lines' tail. `sat` (HSV): the least saturation of a pixel taken as the pen's ink (`ownInk`, strict) and of the pen itself: the red title it
 * was made for is 0.99 (a black pen has 0), its furigana's pen-hue pixels 0.17 to 0.61 (median 0.30: 0.25 takes 67% of them, the paler fringe goes) and the gradient behind it 0.01 to 0.13 (median of a patch), so 0.25 takes the furigana
 * and leaves the gradient (nearest fail 0.13, 48% below; the furigana fringe at 0.17 to 0.24 is the nearest to the cut-off, 4% to 32% below it). Growth past the
 * ink (`keepOwn`) takes any pixel of the hue with `chroma`: the pale glow of pink lettering stays erased (the suite's es-strip pages, where the first version, which asked `sat` of the glow too, left pink ghosts: the pink unit u24 of es-121 p3 alone holds 6974 such glow pixels). `hue`: the most degrees a
 * pixel's hue may differ from the pen's: the furigana's median lies 6.0° from the pen (90th percentile 11.4°, its anti-aliased fringe to 23.7°), the skin and hair beside it 24.1° (10th percentile 20.7°; the dark hair outline pixels sit from 15.1°, 0.7% over the cut-off): the margin is a guess between two measured groups
 * of one page, which overlap in their tails. All THIN, one example (chainsaw-man p1, validation; ja-fix has no chromatic pen reaching the net route): held-out result: the first version (sat asked of the glow) changed 6 suite pages, with pink ghosts on es-121 p3; this one changes 6 of the 60
 * suite pages by 233 pixels in 11 small clusters (kuaikan-855123 p4, es-112 p8, es-120 p2, es-121 p2 and p3, es-114 p1), judged hair-fine tone differences, and only chainsaw-man p1 among the 11 jump pages.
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
 * `LINE_DARK`: a line of another hue is darker than the pen by this share (its luma under `LINE_DARK` of the pen's): a panel border is black (luma 40 to 58 on chainsaw-man p1 after JPEG, the red pen 72: 0.56 to 0.8 of it), the
 * glow and halo that stay erased are not (the pink-grey ghosts the first version left round the pink lettering of the es-strip pages, es-121 p3: luma 131 against a pink pen of 145, 0.9). Measured over the pixels of another hue within 4 px of the pen's ink: on chainsaw-man p1 the highest that stays is 0.761 (5% below the cut-off) and the lowest erased
 * 0.817 (2% above); on es-121 p3 (the pink pen at 152 by the commonest-colour pick) 0.796 stays and 0.803 is erased (0.5% each side): a continuum, no gap at the cut-off. THIN, two pages, neither a ja-fix page; held-out result as for `PEN`.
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
