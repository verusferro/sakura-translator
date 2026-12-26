// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import { bounds, components, delta, distance, exterior, median, type Box, type Mask, type Rgb } from "./pixels";

/** Width and radius are source-image pixels. Glow radius is 2σ; strength is extrapolated radial
 * RGB opacity (0–1), an approximation rather than an exact CSS blur/convolution fit. `em`: the source glyph size in
 * pixels when the style was measured from the mask itself (a halo read by `haloStyle`), for sizes where the unit's
 * line height is no guide (a column whose halo joins its glyphs into one run). `ink`: the box (page px) of the lettering's own face when it was read from the holes of a glow (`PALE_FACE`), which the glow, and so the unit's trace and box, extend past. */
export type LetterStyle = {
  fill: Rgb;
  outline?: { color: Rgb; width: number };
  glow?: { color: Rgb; radius: number; strength: number };
  /** The fill runs from one colour at the top to another at the bottom; `line`: again in each line of text. `fill` is then the colour in between. */
  gradient?: { from: Rgb; to: Rgb; line?: true };
  em?: number;
  ink?: Box;
};
type Channels = [number[], number[], number[]];
const channels = (): Channels => [[], [], []];
/** The colour halfway through a gradient. */
const between = (g: { from: Rgb; to: Rgb }) => g.from.map((v, c) => Math.round((v + g.to[c]!) / 2)) as Rgb;
/** The per-channel medians of `a`, which keeps its order: `median` sorts in place, and the samples are read pairwise (`rim`) after this. */
const color = (a: Channels): Rgb => [median(a[0].slice()), median(a[1].slice()), median(a[2].slice())];

/**
 * The smallest hole of `inside` that makes a glyph piece "hollow" in `hollow` (an O, an A, a 6 has a counter; an I, an E has none): a hole under this many px is a
 * speck of antialiasing or of a recompressed highlight. THIN.
 */
const HOLE_MIN = 24;
/**
 * Tells the strokes of outlined letters from the round bowls of plain ones (an O) where both show paper inside a coloured line: `slender`, a hole's area over
 * the square of its half width (a disc 3, a stroke much more), the median over the enclosed pixels.
 */
const SLENDER = 7.5;
function slender(inside: Uint8Array, w: number, h: number) {
  const deep = distance(inside, w, h, 0), long: number[] = [];
  for (const hole of components(inside, w, h, 1, true).comps) {
    const half = hole.reduce((a, p) => Math.max(a, deep[p]!), 0);
    if (hole.length >= HOLE_MIN) for (const _ of hole) long.push(hole.length / (half * half));
  }
  return long.length ? median(long) : 0;
}
/** Share of `m`'s area in glyph pieces (8-connected) that enclose a hole of `inside` of at least `HOLE_MIN` px. */
function hollow(m: Uint8Array, inside: Uint8Array, w: number, h: number) {
  const glyphs = components(m, w, h, 1), holes = components(inside, w, h, 1, true), held = new Set<number>(), seen = new Set<number>();
  for (let p = 0; p < m.length; p++) {
    const hole = holes.label[p]!;
    if (!hole || seen.has(hole) || holes.comps[hole - 1]!.length < HOLE_MIN) continue;
    const x = p % w, next = [x ? p - 1 : -1, x + 1 < w ? p + 1 : -1, p >= w ? p - w : -1, p + w < m.length ? p + w : -1].find((q) => q >= 0 && m[q]);
    if (next !== undefined) { held.add(glyphs.label[next]!); seen.add(hole); }
  }
  let all = 0, hollowArea = 0;
  for (const [id, comp] of glyphs.comps.entries()) { all += comp.length; if (held.has(id + 1)) hollowArea += comp.length; }
  return hollowArea / Math.max(1, all);
}

/**
 * Lettering under this glyph height (px; `measureStyle`'s caller passes the unit's line height) is not styled by `measure`: a 5 px glyph has no outline or glow to
 * read. Separates rejected (height under 6) from kept. THIN.
 */
const MIN_GLYPH_H = 6;
/**
 * Ink within this RGB distance of the surface has no decoration to tell apart: the band and the face would not differ from the paper. Separates rejected (contrast
 * under 45) from kept.
 */
const MIN_CONTRAST = 45;
/**
 * The wall of ink: mask pixels within a tolerance of the ink (or, in the secondary-band read, of the band colour) are the flood barrier that decides what the
 * lettering encloses. The tolerance is `share` (0.4) of the colour's contrast with the surface, held between `floor` 30 and `cap` 60 RGB distance, so it keeps a
 * flat-colour wall from eating antialiasing (too large) or leaking into the face (too small). One formula at two sites, both through `wallTolerance` (ids `L50`
 * and the band's own).
 */
const WALL_TOL = { floor: 30, cap: 60, share: 0.4 };
const wallTolerance = (contrast: number) => Math.max(WALL_TOL.floor, Math.min(WALL_TOL.cap, contrast * WALL_TOL.share));
/**
 * Fewest samples whose median is a colour. Six sites, one number: the wall of ink (`measure`: with fewer, the mask holds none of the ink colour and the read
 * stops: guards a blue frame round a white face outside the mask), the commonest palette bucket of a secondary band, the lettering core, each ring of the glow
 * profile, the core of `coreFace`, and the rim of `haloStyle`. Fewer pixels is a sliver, and a median of none is NaN. THIN.
 */
const MIN_SAMPLES = 20;
/**
 * An outline (`inferOutline`) is the face a band of ink, a band colour, or the whole mask encloses; it is rejected when the enclosed face is too small. `min` 24
 * px: the face. `share` 0.3 (`shareMask` 0.2 for the whole-mask band, where the band covers the strokes and is thicker): the face's share of face plus band. Pass
 * = rejected. THIN.
 */
const ENCLOSED = { min: 24, share: 0.3, shareMask: 0.2 };
/**
 * A secondary band (`kind` "band") must enclose the caller's own face colour: the enclosed colour may lie at most this far from `ink`, or the band is unrelated
 * artwork. THIN.
 */
const BAND_FACE = 30;
/**
 * Counters alone are not a face: a whole-mask band (`kind` "mask") is outlined lettering only when at least this share of the glyph area lies in pieces with a
 * counter (`hollow`): nearly all outlined lettering has one (an I, an E has none), solid lettering does not.
 */
const HOLLOW_MIN = 0.75;
/**
 * A whole-mask band (`kind` "mask") must be one band: its colour is the median of every mask pixel, so when the mask holds solid lettering bodies and a pale halo
 * as well (pink letters in a white halo, an ellipse of light lines round them) that median is a pink no pixel has, and the paper the lines enclose reads as a face
 * in an outline. At least `share` 0.25 of the mask's pixels must lie within `near` 45 RGB distance of the band colour (the shading of a real hue-to-hue outline
 * keeps a good part of its pixels near the median). THIN.
 */
const MASK_BAND = { near: 45, share: 0.25 };
/**
 * The enclosed face must be flat: `tol` 30 is how far a pixel may lie from the face's median to count as agreeing, `share` 0.7 the share of the enclosed pixels
 * that must agree. THIN.
 */
const FACE_AGREE = { tol: 30, share: 0.7 };
/**
 * An achromatic enclosed face (a counter of paper inside a dark band) needs chromatic evidence: the band's offset from the surface must differ over its channels
 * by more than this (a band that shades from one hue to another is chromatic by nature).
 */
const CHROMATIC = 45;
/**
 * The ground beside lettering whose face reads as a gradient (`shadedFace`): pixels `near` 3 px to `reach` 0.3 glyph heights off the outline. Where more than `share`
 * of them carry the gradient on and the holes are not clearly strokes (`slender`; a narrow O's reaches 14), the "face" is the ground seen through the counters.
 */
const GROUND = { near: 3, reach: 0.3, share: 0.7, slender: 15 };
/** The face must differ from the band by more than `band` 65 and, unless the band is chromatic, from the surface by more than `bg` 35. */

const FACE_DIST = { band: 65, bg: 35 };
/**
 * The outline's width is the `pct` (10th) percentile of the enclosed face's depth, less one antialiasing px; it must be at least `min` 0.75 px and at most `max`
 * 0.18 of the glyph height.
 */
const OUTLINE_W = { pct: 0.1, min: 0.75, max: 0.18 };
/**
 * The secondary palette (`measure`, when the caller's ink is not the band): mask pixels within `ink` 65 of the caller's ink or within `bg` 45 of the surface are
 * no second colour, and a pixel within `off` 25 of the face-to-surface line (ordinary antialiasing or glow) is dropped; the commonest 32-level bucket of the rest
 * (at least `MIN_SAMPLES`) is the candidate band. THIN.
 */
const BAND_PIXEL = { ink: 65, bg: 45, off: 25 };
/**
 * The lettering's opaque core (glow read): the wall pixels at least `CORE_DEPTH.share` (0.035) of the glyph height deep (and `floor` 1.5 px) are the face's
 * samples, and a mask pixel within `CORE_TOL` 30 of the face (or outline) colour is core, whose distance the rings measure from. THIN.
 */
const CORE_DEPTH = { floor: 1.5, share: 0.035 };
const CORE_TOL = 30;
/**
 * The glow profile is read over rings of `radii` (distance from the core) up to `maxR` = a share `share` (0.35) of the glyph height, held between `floor` 8 and
 * `cap` 24 px: the outermost ring is taken as the surface the halo fades into. Sizes, no pass/fail.
 */
const RINGS = { cap: 24, floor: 8, share: 0.35 };
/**
 * A glow is fitted only when the surface is the outer ring and the face lies far enough from it. `far`: the outer ring may lie at most this far from the caller's
 * surface. `norm`: the face's squared distance from the surface; a fainter face has no halo to extrapolate. THIN.
 */
const GLOW_GATE = { far: 45, norm: 2500 };
/**
 * The glow (`measure`, a halo round a coloured face): the profile of ring colours from the core is fitted as `strength` x exp) on points from ring `r0` 3 out
 * (rings 1 and 2 are the core's own edge). A ring is a point when its opacity along the face-to-surface line is above `alphaMin` 0.035 and below `alphaMax` 0.7 (a
 * pixel of the glyph itself is not halo) and it lies off that line by under `error` 14 RGB. At least `points` 4 are needed, falling to `decay` 0.65 of the first
 * over the descending half (a flat shadow is no halo). Then the fit passes when sigma is at most `sigmaMax` 0.3 of the glyph height (and not NaN), `strengthMin`
 * 0.12 to `strengthMax` 1 (the extrapolated opacity at the core), residual of ln(alpha) under `residual` 0.06, and more than `coherent` 0.6 of the individual
 * pixels between the first and last ring lie within `coherentTol` 32 RGB of the fitted falloff (a one-sided shadow or neighbouring art does not. THIN), or more than `rimmed` 0.2 where a pale rim
 * of at most `rim` 0.07 glyph heights parts the halo from the lettering: that is evidence enough for a grainy one. Without the rim a doubtful halo only blurs the letters, and past a wider one it is the balloon's outline.
 * `own`: how far off the lettering-to-surface line the strongest ring must lie for a glow of another colour than the lettering.
 */
const GLOW_FIT = { r0: 3, alphaMin: 0.035, alphaMax: 0.7, error: 14, points: 4, decay: 0.65, coherentTol: 32, coherent: 0.6, rimmed: 0.2, rim: 0.07, residual: 0.06, sigmaMax: 0.3, strengthMin: 0.12, strengthMax: 1, own: 20 };
/**
 * A pale ring between the glow's opaque core and its halo is an outline, not antialiasing, when its distance from the surface dips (the trough: ring 2 out to the
 * halo's peak) to under `dip` 0.85 of the halo peak's distance and under `depth` 0.25 of the face's distance from the surface. Only on a fitted glow that has no
 * outline yet, and not when it is the face (`PALE_FACE`). THIN.
 */
const TROUGH = { dip: 0.85, depth: 0.25 };
/**
 * The pale ring `TROUGH` finds is the lettering's FACE, not an outline, when it lies in thick holes of the strong ink: white strokes inside a coloured glow (a
 * white core, an orange glow, on cream) are pixels within `MIN_CONTRAST` of the surface that the ink (pixels farther than that, the glow's body) encloses, while
 * the glow's outskirts open to the surface. An outline is a thin ring: `deep` 2 is how many px deep (distance from the nearest pixel that is not a hole, steps 1,
 * 1.41, 2, 2.24...) a hole pixel must lie to count (a stroke of 3 px or more: 2 px outline and border read at 1.41 at most), and `share` 0.1 how much of the
 * trough ring (ring pixels of the mask) must be such pixels. Pass = face (fill = median of the deep hole pixels, `holed`, the glow keeps the colour it was fitted
 * in, no outline); fail = outline as before.
 */
const PALE_FACE = { deep: 2, share: 0.1 };
/** Conservative single fill/band/halo inference on untouched pixels. No decoration means undefined.
 * ponytail: flat RGB/radial model, not text segmentation; textured art, broken outlines and multicolour
 * lettering can be rejected. A coloured counter identical to an outlined stroke is inherently ambiguous.
 */
function measure(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, ink: Rgb, glyphH: number, face?: { core: Uint8Array; fill: Rgb; ink?: Box }): (LetterStyle & { holed?: true }) | undefined {
  const { x, y, w, h, m } = mask;
  if (w < 3 || h < 3 || glyphH < MIN_GLYPH_H || m.length !== w * h) return undefined; // not tuned: w and h under 3 and a length that is not w * h are degenerate masks
  const offset = (p: number) => ((y + Math.floor(p / w)) * W + x + p % w) * 4;
  const pixelDelta = (p: number, c: Rgb) => {
    const i = offset(p);
    return Math.hypot(px[i]! - c[0], px[i + 1]! - c[1], px[i + 2]! - c[2]);
  };
  const append = (a: Channels, p: number) => {
    const i = offset(p);
    for (let c = 0; c < 3; c++) a[c]!.push(px[i + c]!); // not tuned: RGB channels
  };
  const contrast = delta(ink, bg);
  if (contrast < MIN_CONTRAST) return undefined;
  const wall = new Uint8Array(m.length), tolerance = wallTolerance(contrast);
  let wallCount = 0;
  for (let p = 0; p < m.length; p++) if (m[p] && pixelDelta(p, ink) <= tolerance) { wall[p] = 1; wallCount++; }
  // Guards the "ink" read against a mask that holds none of the ink colour: with no wall the flood reaches every pixel, and the
  // secondary-band branch below can still read a band round the mask's unmasked interior (a blue frame round a white face, the
  // caller's ink white, the face outside the mask) as an outline. Never fired on the 50-page suite; kept for that case.
  if (wallCount < MIN_SAMPLES) return undefined;
  // The enclosed face as a top-to-bottom gradient (no one colour agrees with it). The counters of solid lettering over a shaded ground
  // read the same, so nearly every glyph must enclose one, each end must stand off the band, and round holes must not show what the ground beside the lettering shows.
  const shadedFace = (inside: Uint8Array, outside: Uint8Array, band: Rgb): LetterStyle["gradient"] | undefined => {
    if (hollow(wall, inside, w, h) < HOLLOW_MIN) return undefined;
    const deep = distance(inside, w, h, 0), rows: number[] = [], cols = channels();
    for (let p = 0; p < m.length; p++) if (deep[p]! >= FACE.floor) { rows.push(Math.floor(p / w)); append(cols, p); }
    const f = fit(rows, cols, 0, rows.length);
    if (!f || f.mono < GRADIENT.mono || Math.max(delta(f.from, bg), delta(f.to, bg)) <= FACE_DIST.bg || Math.min(delta(f.from, band), delta(f.to, band)) <= FACE_DIST.band) return undefined;
    const y0 = rows[0]!, span = rows.at(-1)! - y0;
    const at = (y: number) => f.from.map((v, c) => v + (f.to[c]! - v) * (y - y0) / span) as Rgb;
    let near = 0;
    for (let i = 0; i < rows.length; i++) if (delta([cols[0][i]!, cols[1][i]!, cols[2][i]!], at(rows[i]!)) < FACE_AGREE.tol) near++;
    if (near / rows.length <= FACE_AGREE.share) return undefined;
    const away = distance(wall, w, h, 1), reach = GROUND.near + glyphH * GROUND.reach;
    let beside = 0, same = 0;
    for (let p = 0; p < m.length; p++) {
      const y = Math.floor(p / w);
      if (!outside[p] || wall[p] || away[p]! < GROUND.near || away[p]! > reach || y < y0 || y > y0 + span) continue;
      beside++; if (pixelDelta(p, at(y)) <= FACE_DIST.bg) same++;
    }
    return same > beside * GROUND.share && slender(inside, w, h) < GROUND.slender ? undefined : { from: f.from, to: f.to };
  };
  const inferOutline = (band: Rgb, kind: "ink" | "band" | "mask"): LetterStyle | undefined => {
    const bandWall = kind === "ink" ? wall : new Uint8Array(m.length);
    let count = kind === "ink" ? wallCount : 0;
    if (kind === "band") {
      const tol = wallTolerance(delta(band, bg));
      for (let p = 0; p < m.length; p++) if (m[p] && pixelDelta(p, band) <= tol) { bandWall[p] = 1; count++; }
    } else if (kind === "mask") {
      for (let p = 0; p < m.length; p++) if (m[p]) { bandWall[p] = 1; count++; }
    }
    const outside = exterior(bandWall, w, h), inside = new Uint8Array(m.length), samples = channels();
    let enclosed = 0;
    for (let p = 0; p < m.length; p++) if (!bandWall[p] && !outside[p]) { inside[p] = 1; enclosed++; append(samples, p); }
    if (enclosed < ENCLOSED.min || enclosed / (enclosed + count) <= (kind === "mask" ? ENCLOSED.shareMask : ENCLOSED.share)) return undefined;
    const fill = color(samples);
    // A secondary band must enclose the caller's actual face colour, not unrelated artwork.
    if (kind === "band" && delta(fill, ink) > BAND_FACE) return undefined;
    // Counters alone (an O, an A) are not a face: nearly all of outlined lettering encloses one (an I, an E), solid lettering does not.
    if (kind === "mask" && hollow(m, inside, w, h) < HOLLOW_MIN) return undefined;
    if (kind === "mask") {
      let near = 0;
      for (let p = 0; p < m.length; p++) if (m[p] && pixelDelta(p, band) <= MASK_BAND.near) near++;
      if (near < count * MASK_BAND.share) return undefined;
    }
    let consistent = 0;
    for (let p = 0; p < m.length; p++) if (inside[p] && pixelDelta(p, fill) < FACE_AGREE.tol) consistent++;
    // Achromatic counters enclose background too; require chromatic evidence in that ambiguous case.
    const v = band.map((c, i) => c - bg[i]!);
    const chromatic = Math.max(...v) - Math.min(...v) > CHROMATIC;
    // A band that shades from one hue to another is chromatic by nature: solid black or grey glyphs whose counters or halo
    // hold paper-ish pixels are not an outlined light face, however they read after recompression.
    const shaded = kind === "ink" && consistent / enclosed <= FACE_AGREE.share ? shadedFace(inside, outside, band) : undefined;
    if (!shaded && (delta(fill, band) <= FACE_DIST.band || consistent / enclosed <= FACE_AGREE.share || (delta(fill, bg) <= FACE_DIST.bg && !chromatic) || (kind === "mask" && !chromatic))) return undefined;
    // Paper inside a coloured line: the strokes of outlined letters are long, the bowls of plain ones (an O) round.
    if (!shaded && kind !== "band" && delta(fill, bg) <= FACE_DIST.bg && slender(inside, w, h) < SLENDER) return undefined;
    const solid = outside.map((v) => 1 - v), depth = distance(solid, w, h, 0), widths: number[] = [];
    for (let p = 0; p < m.length; p++) if (inside[p]) widths.push(depth[p]!);
    widths.sort((a, b) => a - b);
    const width = (widths[Math.floor(widths.length * OUTLINE_W.pct)] ?? 0) - 1; // not tuned: the - 1 is the antialiasing px of the depth
    if (width < OUTLINE_W.min || width > glyphH * OUTLINE_W.max) return undefined;
    const outline = { color: band, width: Math.round((shaded ? width + 1 : width) * 10) / 10 }; // not tuned: a shaded face's rim is thin, and its antialiasing px is part of it
    return shaded ? { fill: between(shaded), outline, gradient: shaded } : { fill, outline };
  };
  let result: (LetterStyle & { holed?: true }) | undefined = inferOutline(ink, "ink"); // `holed`: the face was read from the holes of the glow (below), `measureStyle` keeps it
  if (!result) {
    // commonColor can select the face, not the band. One secondary palette candidate is enough;
    // reject colours along the face→surface segment, which are ordinary antialiasing/glow.
    const palette = new Map<number, Channels>();
    const vr = ink[0] - bg[0], vg = ink[1] - bg[1], vb = ink[2] - bg[2], norm = contrast * contrast;
    for (let p = 0; p < m.length; p++) {
      if (!m[p] || pixelDelta(p, ink) < BAND_PIXEL.ink || pixelDelta(p, bg) < BAND_PIXEL.bg) continue;
      const i = offset(p), r = px[i]! - bg[0], g = px[i + 1]! - bg[1], b = px[i + 2]! - bg[2];
      const a = Math.max(0, Math.min(1, (r * vr + g * vg + b * vb) / norm));
      if (Math.hypot(r - a * vr, g - a * vg, b - a * vb) < BAND_PIXEL.off) continue;
      const key = ((px[i]! >> 5) << 6) | ((px[i + 1]! >> 5) << 3) | (px[i + 2]! >> 5);
      const bucket = palette.get(key) ?? channels();
      if (!palette.has(key)) palette.set(key, bucket);
      append(bucket, p);
    }
    let best: Channels | undefined;
    for (const bucket of palette.values()) if (!best || bucket[0].length > best[0].length) best = bucket;
    if (best && best[0].length >= MIN_SAMPLES) result = inferOutline(color(best), "band");
  }
  if (!result) {
    // An outline that shades from one hue to another is no single band colour, yet the glyphs are still rings round a
    // face: take the whole mask as the band.
    const rim = channels();
    for (let p = 0; p < m.length; p++) if (m[p]) append(rim, p);
    result = inferOutline(color(rim), "mask");
  }
  result ??= { fill: ink };

  // Recover the opaque fill independently of the erase mask, which often includes the whole halo.
  // For hollow lettering the enclosed fill is already known and its exterior band is opaque.
  const core = new Uint8Array(m.length), coreSamples = channels();
  const depth = distance(wall, w, h, 0);
  for (let p = 0; p < m.length; p++) if (wall[p] && depth[p]! >= Math.max(CORE_DEPTH.floor, glyphH * CORE_DEPTH.share)) append(coreSamples, p);
  const fill = result.outline ? result.fill : coreSamples[0].length >= MIN_SAMPLES ? color(coreSamples) : ink;
  if (face) core.set(face.core);
  else for (let p = 0; p < m.length; p++) if (m[p] && pixelDelta(p, result.outline?.color ?? fill) < CORE_TOL) core[p] = 1;
  const radii = distance(core, w, h, 1), maxR = Math.min(RINGS.cap, Math.max(RINGS.floor, Math.ceil(glyphH * RINGS.share)));
  const rings = Array.from({ length: maxR + 1 }, channels);
  for (let p = 0; p < m.length; p++) {
    const r = Math.round(radii[p]!);
    // Cropped rings bias the profile: omit pixels at the mask edge.
    if (r > 0 && r <= maxR && p % w > 0 && p % w < w - 1 && p >= w && p < m.length - w) append(rings[r]!, p);
  }
  const colors = rings.map((a) => a[0].length >= MIN_SAMPLES ? color(a) : undefined);
  // The supplied surface may be a median from distant art. Prefer a locally coherent outer ring.
  const far = colors[maxR] ?? bg;
  if (delta(far, bg) > GLOW_GATE.far) return result.outline ? result : undefined;
  const vector = fill.map((c, i) => c - far[i]!), norm = vector.reduce((s, v) => s + v * v, 0);
  const contrasts = norm >= GLOW_GATE.norm; // a face as dark as the ground has no glow in its own colour, but may have one in another
  if (!contrasts && !result.outline) return undefined;
  /** The gaussian falloff through ring opacities `at` of a halo `v` over `far`, and the share of ring pixels that follow it. */
  const falloff = (at: [number, number][], far: Rgb, v: number[]) => {
    if (at.length < GLOW_FIT.points || at.at(-1)![1] >= at[0]![1] * GLOW_FIT.decay) return undefined;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const [r, a] of at) { const x = r * r, y = Math.log(a); sx += x; sy += y; sxx += x * x; sxy += x * y; }
    const n = at.length, slope = (n * sxy - sx * sy) / (n * sxx - sx * sx), intercept = (sy - slope * sx) / n;
    const sigma = Math.sqrt(-1 / (2 * slope)), strength = Math.exp(intercept);
    const residual = at.reduce((s, [r, a]) => s + (Math.log(a) - intercept - slope * r * r) ** 2, 0) / n;
    // `sigma <=` also rejects a fit that rises or is flat (a NaN sigma, which would give a NaN radius); `tested` is at least 40 here, see GLOW_FIT
    if (!(sigma <= glyphH * GLOW_FIT.sigmaMax && strength >= GLOW_FIT.strengthMin && residual < GLOW_FIT.residual)) return undefined;
    let agree = 0, tested = 0;
    // A median alone can hide a one-sided shadow or neighbouring artwork. Require most individual
    // ring pixels to agree with both the halo hue and the fitted falloff.
    for (let p = 0; p < m.length; p++) {
      const r = radii[p]!;
      if (r < at[0]![0] || r > at.at(-1)![0]) continue;
      const predicted = strength * Math.exp(slope * r * r), i = offset(p);
      tested++;
      if (Math.hypot(px[i]! - far[0] - predicted * v[0]!, px[i + 1]! - far[1] - predicted * v[1]!, px[i + 2]! - far[2] - predicted * v[2]!) < GLOW_FIT.coherentTol) agree++;
    }
    return { sigma, strength, coherent: agree / tested };
  };
  // A glow of another colour than the lettering (white in violet): the rings leave the fill's line, all in one direction. How strong and
  // how saturated it is cannot be told apart, so its colour is that direction taken as far as RGB goes and its strength the share of it.
  const ownGlow = (): LetterStyle["glow"] | undefined => {
    let top: Rgb | undefined, reach = 0;
    for (let r = GLOW_FIT.r0; r < GLOW_FIT.r0 + GLOW_FIT.points && r <= maxR; r++) if (colors[r] && delta(colors[r]!, far) > reach) { top = colors[r]!; reach = delta(top, far); }
    if (!top) return undefined;
    const dir = top.map((c, i) => c - far[i]!), along = contrasts ? dir.reduce((s, v, i) => s + v * vector[i]!, 0) / norm : 0;
    if (Math.hypot(...dir.map((v, i) => v - along * vector[i]!)) < GLOW_FIT.own) return undefined;
    const stretch = Math.min(...dir.map((v, i) => v > 0 ? (255 - far[i]!) / v : v < 0 ? -far[i]! / v : Infinity));
    const full = dir.map((v) => v * stretch), size = full.reduce((s, v) => s + v * v, 0), at: [number, number][] = [];
    for (let r = GLOW_FIT.r0; r <= maxR; r++) if (colors[r]) {
      const alpha = colors[r]!.reduce((s, v, i) => s + (v - far[i]!) * full[i]!, 0) / size;
      if (alpha > GLOW_FIT.alphaMin && Math.hypot(...colors[r]!.map((v, i) => v - far[i]! - alpha * full[i]!)) < GLOW_FIT.error) at.push([r, alpha]);
    }
    const g = falloff(at, far, full);
    return g && g.coherent > GLOW_FIT.coherent ? { color: full.map((v, i) => Math.round(far[i]! + v)) as Rgb, radius: Math.round(g.sigma * 20) / 10, strength: Math.round(Math.min(g.strength, GLOW_FIT.strengthMax) * 100) / 100 } : undefined;
  };
  const points: [number, number][] = [];
  for (let r = GLOW_FIT.r0; contrasts && r <= maxR; r++) {
    const c = colors[r];
    if (!c) continue;
    const alpha = c.reduce((s, v, i) => s + (v - far[i]!) * vector[i]!, 0) / norm;
    const error = Math.hypot(...c.map((v, i) => v - far[i]! - alpha * vector[i]!));
    if (alpha > GLOW_FIT.alphaMin && alpha < (face ? 1 : GLOW_FIT.alphaMax) && error < GLOW_FIT.error) points.push([r, alpha]);
  }
  // A thin pale border can precede the halo's peak; fit only the descending halo, not that dip.
  let peak = 0, nearest = Infinity;
  for (let i = 1; i < points.length; i++) {
    const [r, alpha] = points[i]!;
    // A blurred letter edge can be stronger than the halo. A pale outline separates the two,
    // even when its rings are too faint to be included in points.
    for (let j = points[i - 1]![0] + 1; j < r; j++) if (colors[j]) nearest = Math.min(nearest, delta(colors[j]!, far));
    if (alpha > points[peak]![1] || (!face && !result.outline && points.length - i >= GLOW_FIT.points && nearest < Math.sqrt(norm) * TROUGH.depth && nearest < delta(colors[r]!, far) * TROUGH.dip)) {
      peak = i;
      nearest = Infinity;
    }
    nearest = Math.min(nearest, delta(colors[r]!, far));
  }
  points.splice(0, peak);
  const found = falloff(points, far, vector);
  if (found) {
    const { sigma, strength, coherent } = found;
    if ((face || strength <= GLOW_FIT.strengthMax) && coherent > (face ? GLOW_FIT.coherent : GLOW_FIT.rimmed)) {
      result.fill = face?.fill ?? fill;
      result.glow = { color: fill, radius: Math.round(sigma * 20) / 10, strength: Math.round(Math.min(strength, GLOW_FIT.strengthMax) * 100) / 100 }; // not tuned: output rounding, radius 2σ to 0.1 px
      if (face) { result.holed = true; result.ink = face.ink; }
      // A pale ring between an opaque coloured core and its halo is an outline, not antialiasing:
      // its distance from the surface must dip and then increase again outside it.
      const haloPeak = points[0]![0], sure = coherent > GLOW_FIT.coherent;
      let trough = 1;
      for (let r = 2; r < haloPeak; r++) if (colors[r] && delta(colors[r]!, far) <= delta(colors[trough] ?? fill, far)) trough = r; // not tuned: the search starts at ring 2 (ring 1 is the core edge) and takes the nearest ring of the pale minimum
      if (!face && !result.outline && trough >= 2 && colors[trough] && delta(colors[trough]!, far) < delta(colors[haloPeak]!, far) * TROUGH.dip && delta(colors[trough]!, far) < Math.sqrt(norm) * TROUGH.depth) {
        // ...unless it is the face: white strokes inside a coloured glow lie in the holes of the strong ink (pixels over `MIN_CONTRAST` from the surface) and are thicker than an outline
        const strong = m.map((v, p) => v && pixelDelta(p, bg) > MIN_CONTRAST ? 1 : 0), open = exterior(strong, w, h);
        const holes = m.map((v, p) => v && !strong[p] && !open[p] ? 1 : 0), thick = distance(holes, w, h, 0), strokes = channels();
        let ring = 0, stroke = 0;
        for (let p = 0; p < m.length; p++) {
          if (thick[p]! >= PALE_FACE.deep) append(strokes, p);
          if (m[p] && Math.round(radii[p]!) === trough) { ring++; if (thick[p]! >= PALE_FACE.deep) stroke++; }
        }
        if (stroke > ring * PALE_FACE.share && strokes[0].length >= MIN_SAMPLES) {
          // the glow was fitted from the orange body, whose rings start where the glow's plateau ends: measure it again outward from the face
          const inkBox = bounds({ x, y, w, h, m: holes }) ?? undefined; // the whole face, thin strokes (a tilde) included: the box the English is centred on
          const again = measure(px, W, mask, bg, ink, glyphH, { core: Uint8Array.from(thick, (d) => d >= PALE_FACE.deep ? 1 : 0), fill: color(strokes), ink: inkBox });
          if (again?.glow) return again;
          result.fill = color(strokes); result.holed = true; result.ink = inkBox;
        } else if (sure || trough - 1.5 <= GLOW_FIT.rim * glyphH) result.outline = { color: colors[trough]!, width: Math.max(1, trough - 1.5) };
      }
      if (!sure && !(result.outline && result.outline.width <= GLOW_FIT.rim * glyphH)) delete result.glow;
    }
  }
  if (!result.glow && !face) result.glow = ownGlow();
  return result.outline || result.glow ? result : undefined;
}

/**
 * `measure`, else the halo of thin strokes: lettering whose outline is a thick rim of one colour round a face `ink` of
 * another (black strokes in a 5 px white halo on grey art). `measure` reads an outline as an enclosed fill, which thin
 * strokes blurred by compression fail (their enclosed pixels are mostly antialiasing), so the mask is read by depth here:
 * the rim (the mask's outer pixels that differ from the surface) must lie off the face→surface line, beyond the surface
 * or in another hue, as antialiasing and blur never do; its width is the layers that stay near the rim colour.
 */
export function measureStyle(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, ink: Rgb, glyphH: number): LetterStyle | undefined {
  const read = measure(px, W, mask, bg, ink, glyphH), rim = !read || (read.glow && !read.outline && read.glow.color !== read.fill) ? haloStyle(px, W, mask, bg, ink) : undefined;
  const style = rim ?? read; // a thin rim of another colour is an outline before it is a glow
  if (style && "holed" in style && style.holed) { delete style.holed; return style; }
  // an outlined face was read from what the outline encloses; any other face is the lettering's own core. Only `fill` changes: a glow
  // keeps the colour its fit was validated against (`measure`'s own fill: the halo's pixels lie on that colour's line to the
  // surface), so `coreFace` replacing `fill` but not `glow.color` is intended.
  const face = style?.outline ? undefined : coreFace(px, W, mask, bg, ink);
  const flat = style && face ? { ...style, fill: face.fill } : style ?? face, gradient = style?.gradient ?? gradientOf(px, W, mask, bg, ink);
  return gradient ? { fill: between(gradient), ...flat, gradient } : flat;
}

/**
 * `coreFace`: plain coloured lettering. `chroma`: lettering whose ink spans less than this over its channels is grey, black or white, and left to the pen logic.
 * `strong`: the face's pixels are at least this share as far from the surface as the ink. `reach`: only mask pixels within this many px of the mask. `floor`,
 * `pct`, `share`: the face is taken from pixels at least `share` of the `pct` percentile of the depth into the solid, and at least `floor` px. `hue`: only pixels
 * within this of the ink are face. `shift`: a face within this of the ink is the ink. THIN.
 */
const FACE = { chroma: 40, strong: 0.5, reach: 4, floor: 1.5, pct: 0.9, share: 0.5, hue: 90, shift: 12 };
/**
 * Plain coloured lettering: the colour of the face's core. `ink` is the commonest 32-level bucket, and thin lettering is
 * mostly its own rim (a darker crimson edge round a hot pink face, antialiasing), so the English came out as the rim.
 * The face lies deepest inside the strong pixels (those at least half as far from the surface as the ink, up to 4 px
 * from the mask: the face's brighter core can lie just outside the tolerance that made the mask), and is taken from
 * the deeper half of them, restricted to the ink's hue family. Grey, black and white lettering (little chroma) is left
 * to the pen logic that traced it.
 */
function coreFace(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, ink: Rgb): LetterStyle | undefined {
  if (Math.max(...ink) - Math.min(...ink) < FACE.chroma) return undefined;
  const { x, y, w, h, m } = mask, strong = delta(ink, bg) * FACE.strong, reach = distance(m, w, h, 1), solid = new Uint8Array(m.length);
  const at = (p: number): Rgb => { const i = ((y + Math.floor(p / w)) * W + x + p % w) * 4; return [px[i]!, px[i + 1]!, px[i + 2]!]; };
  for (let p = 0; p < m.length; p++) if (reach[p]! <= FACE.reach && delta(at(p), bg) >= strong) solid[p] = 1;
  const depth = distance(solid, w, h, 0), depths: number[] = [];
  for (let p = 0; p < m.length; p++) if (solid[p]) depths.push(depth[p]!);
  depths.sort((a, b) => a - b);
  const deep = Math.max(FACE.floor, (depths[Math.floor(depths.length * FACE.pct)] ?? 0) * FACE.share), core: Rgb[] = [];
  for (let p = 0; p < m.length; p++) if (solid[p] && depth[p]! >= deep) { const c = at(p); if (delta(c, ink) <= FACE.hue) core.push(c); }
  if (core.length < MIN_SAMPLES) return undefined;
  const face: Rgb = [median(core.map((c) => c[0])), median(core.map((c) => c[1])), median(core.map((c) => c[2]))];
  return delta(face, ink) >= FACE.shift ? { fill: face } : undefined;
}

/**
 * `haloStyle` reads thin lettering whose outline is a thick rim of one colour (a halo) when `measure` fails. `deep`: the mask must be at least this deep to hold a
 * stroke under a rim. `level`: a depth layer of fewer pixels is not read in the width walk (the deepest layers of a small mask, which would split the halo). THIN.
 */
const HALO = { deep: 4, level: 10 };
/**
 * The rim of `haloStyle`: the mask's outer pixels (depth at most `depth` 3) that differ from the surface by more than `bg` 45 and from the face by at least `face`
 * 120 (not the face's own antialiasing, nor dark art edges); the rim's median colour must also differ from the face by `face` (the median of four hues each 120
 * from the face need not be), and lie beyond the surface or off the face-to-surface line: not under `alpha` 1.15 of the way to the surface with an offset under
 * `off` 40 (that is antialiasing, not a halo); more than `share` 0.55 of the samples must lie within `near` 45 of the median (one band, not scattered art).
 * `round`: the share of the face's pixels whose nearest way out of the face meets the rim: words of a second colour beside the face have none round it. THIN.
 */
const RIM = { depth: 3, bg: 45, face: 120, alpha: 1.15, off: 40, near: 45, share: 0.55, round: 0.06 };
/**
 * The glyph size `em` of a halo (`haloStyle`): the shorter of the typical horizontal and vertical runs of the mask (the `pct` 0.9 percentile of each row's or
 * column's longest run, since a stroke crosses only part of a glyph and art stuck to the mask only lengthens runs; runs under `run` 3 px are specks and are not
 * counted, nor are empty rows), less the halo on both sides. A rim wider than `width` 0.35 of that size is art, not an outline. THIN.
 */
const EM = { run: 3, pct: 0.9, width: 0.35 };
function haloStyle(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, face: Rgb): LetterStyle | undefined {
  const { x, y, w, h, m } = mask;
  // Guards the mask: under 3 px a side it holds no stroke, and with no unset pixel (a 1×1 mask [1], or any solid rectangle) there is
  // no rim, `distance` stays at its 1e6 sentinel, `deepest` passes the depth gate and `levels` allocates a million groups. Never
  // fired on the 50-page suite; kept for those masks; not tuned: a degenerate-mask guard.
  if (w < 3 || h < 3 || m.length !== w * h || !m.includes(0)) return undefined;
  const depth = distance(m, w, h, 0);
  let deepest = 0;
  for (let p = 0; p < m.length; p++) if (m[p]) deepest = Math.max(deepest, depth[p]!);
  if (deepest < HALO.deep) return undefined;
  const at = (p: number): Rgb => { const i = ((y + Math.floor(p / w)) * W + x + p % w) * 4; return [px[i]!, px[i + 1]!, px[i + 2]!]; };
  const rim = channels(), levels = Array.from({ length: Math.ceil(deepest) + 1 }, channels);
  const sample = (a: Channels, c: Rgb) => { for (let k = 0; k < 3; k++) a[k]!.push(c[k]!); }; // not tuned: RGB channels
  for (let p = 0; p < m.length; p++) {
    if (!m[p]) continue;
    const c = at(p), d = depth[p]!;
    sample(levels[Math.round(d)]!, c);
    if (d <= RIM.depth && delta(c, bg) > RIM.bg && delta(c, face) >= RIM.face) sample(rim, c); // not the face's own antialiasing, nor dark art edges
  }
  if (rim[0].length < MIN_SAMPLES) return undefined;
  const band = color(rim);
  // the face is the caller's; the outline is a rim lighter or darker than both it and the surface
  const v = bg.map((c, i) => c - face[i]!), r = band.map((c, i) => c - face[i]!), norm = v.reduce((s, c) => s + c * c, 0);
  // The rim must also differ from the face as a whole: each rim sample is 120 from the face, yet their per-channel median need
  // not be (four rims at (243,163,128), (243,128,163), (243,93,128), (243,128,93) round a face (128,128,128) have a median
  // 115 away). Never fired on the 50-page suite; kept for that scatter of hues.
  if (!norm || delta(band, face) < RIM.face) return undefined;
  const alpha = r.reduce((s, c, i) => s + c * v[i]!, 0) / norm, off = Math.hypot(...r.map((c, i) => c - alpha * v[i]!));
  if (alpha < RIM.alpha && off < RIM.off) return undefined; // between the face and the surface: antialiasing, not a halo
  let near = 0;
  for (let i = 0; i < rim[0].length; i++) if (Math.hypot(rim[0][i]! - band[0], rim[1][i]! - band[1], rim[2][i]! - band[2]) < RIM.near) near++;
  if (near < rim[0].length * RIM.share) return undefined;
  // the visible halo: depth layers nearer the rim colour than the face and the surface (halfway down each blurred edge)
  let width = 0;
  for (const level of levels.slice(1)) {
    if (level[0].length < HALO.level) continue;
    const c = color(level);
    if (delta(c, band) < delta(c, face) && delta(c, band) < delta(c, bg)) width++; else if (width) break;
  }
  if (!width) return undefined;
  // a rim runs round every glyph: going out from inside a stroke it follows the face at once. Words of a second colour beside the face do not.
  const inFace = m.map((v, p) => v && delta(at(p), face) < RIM.near ? 1 : 0), toBand = distance(m.map((v, p) => v && delta(at(p), band) < RIM.near ? 1 : 0), w, h, 1), out = distance(inFace, w, h, 0);
  let strokes = 0, rimmed = 0;
  for (let p = 0; p < m.length; p++) if (inFace[p]) { strokes++; if (toBand[p]! <= out[p]! + RIM.depth) rimmed++; }
  if (rimmed < strokes * RIM.round) return undefined;
  // glyph size: the shorter of the typical horizontal and vertical runs of the mask (a vertical column's width, a line's
  // height; the 90th percentile of the rows' or columns' longest runs, since a stroke crosses only part of a glyph and art
  // stuck to the mask only lengthens runs), less the halo on both sides
  const typical = (at: (a: number, b: number) => number, n: number, len: number) => {
    const longest: number[] = [];
    for (let a = 0; a < n; a++) {
      let run = 0, best = 0;
      for (let b = 0; b < len; b++) { run = at(a, b) ? run + 1 : 0; best = Math.max(best, run); }
      if (best >= EM.run) longest.push(best);
    }
    return longest.sort((p, q) => p - q)[Math.floor(longest.length * EM.pct)] ?? 0;
  };
  const span = Math.min(typical((a, b) => m[a * w + b]!, h, w), typical((a, b) => m[b * w + a]!, w, h)), em = span - 2 * width;
  return width <= em * EM.width ? { fill: face, outline: { color: band, width }, em: Math.round(em * 10) / 10 } : undefined; // a rim wider than that is art
}

/**
 * Vertical fill gradient read from the lettering's face core (strong pixels deep inside the mask, same as `coreFace`). `ratio`: fitted top-to-bottom
 * colour change over the RMS residual of the linear fit (clearly above noise). `mono`: net progress over summed absolute progress of equal
 * vertical bins projected on the change (1 = steady). `share`: a line band must hold this share of the core (and `MIN_SAMPLES`) to be kept.
 * `line`: each line's own change/residual floor for a gradient that spans the block (rejects flat two-colour lines and logos).
 */
const GRADIENT = { ratio: 4, mono: 0.8, share: 0.08, line: 1 };
type Fit = { from: Rgb; to: Rgb; mag: number; res: number; mono: number };
/** Linear RGB fit over `cols` in rows `rows[a..b)`: endpoints, change vector, residual and monotonic progress. */
function fit(rows: number[], cols: number[][], a: number, b: number): Fit | undefined {
  const n = b - a;
  if (n < MIN_SAMPLES) return undefined;
  const y0 = rows[a]!, span = rows[b - 1]! - y0;
  let sy = 0, sy2 = 0; const sum = [0, 0, 0], sq = [0, 0, 0], xy = [0, 0, 0];
  for (let i = a; i < b; i++) {
    const y = rows[i]! - y0; sy += y; sy2 += y * y;
    for (let c = 0; c < 3; c++) { const v = cols[c]![i]!; sum[c]! += v; sq[c]! += v * v; xy[c]! += y * v; }
  }
  const den = n * sy2 - sy * sy;
  if (!(den > 0)) return undefined;
  const slope = [0, 0, 0], from = [0, 0, 0], to = [0, 0, 0]; let sse = 0;
  for (let c = 0; c < 3; c++) {
    const sl = (n * xy[c]! - sy * sum[c]!) / den, ic = (sum[c]! * sy2 - sy * xy[c]!) / den;
    sse += Math.max(0, sq[c]! - (sum[c]! * sum[c]!) / n - (sl * sl * (sy2 - (sy * sy) / n)));
    slope[c] = sl; from[c] = ic; to[c] = ic + sl * span;
  }
  const change = slope.map((v) => v * span) as Rgb, mag = Math.hypot(...change), res = Math.sqrt(sse / (3 * n));
  let mono = 0;
  if (mag > 0 && span > 0) {
    const dir = change.map((v) => v / mag), vals: number[] = [];
    for (let k = 0; k < 6; k++) {
      const lo = y0 + (span * k) / 6, hi = y0 + (span * (k + 1)) / 6, ch = channels(); let count = 0;
      for (let i = a; i < b; i++) if (rows[i]! >= lo && (k === 5 ? rows[i]! <= hi : rows[i]! < hi)) { for (let c = 0; c < 3; c++) ch[c]!.push(cols[c]![i]!); count++; }
      if (count >= 5) { const m = color(ch); vals.push(m[0] * dir[0]! + m[1] * dir[1]! + m[2] * dir[2]!); }
    }
    if (vals.length >= 3) { let net = vals.at(-1)! - vals[0]!, tot = 0; for (let i = 1; i < vals.length; i++) tot += Math.abs(vals[i]! - vals[i - 1]!); mono = tot > 1e-9 ? net / tot : 0; }
  }
  return { from: from.map((v) => Math.max(0, Math.min(255, Math.round(v)))) as Rgb, to: to.map((v) => Math.max(0, Math.min(255, Math.round(v)))) as Rgb, mag, res, mono };
}
/** The vertical gradient of the lettering's fill, over the whole block or again in each line; undefined unless it is steady and well above the noise. */
function gradientOf(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, ink: Rgb): LetterStyle["gradient"] | undefined {
  const { x, y, w, h, m } = mask, solid = new Uint8Array(m.length), strong = delta(ink, bg) * FACE.strong;
  const at = (p: number): Rgb => { const i = ((y + Math.floor(p / w)) * W + x + (p % w)) * 4; return [px[i]!, px[i + 1]!, px[i + 2]!]; };
  for (let p = 0; p < m.length; p++) if (m[p] && delta(at(p), bg) >= strong) solid[p] = 1;
  const depth = distance(solid, w, h, 0), depths: number[] = [];
  for (let p = 0; p < m.length; p++) if (solid[p]) depths.push(depth[p]!);
  depths.sort((a, b) => a - b);
  const deep = Math.max(FACE.floor, (depths[Math.floor(depths.length * FACE.pct)] ?? 0) * FACE.share);
  const rows: number[] = [], cols: number[][] = [[], [], []];
  for (let p = 0; p < m.length; p++) if (solid[p] && depth[p]! >= deep) {
    const c = at(p);
    if (delta(c, ink) <= FACE.hue) { rows.push(y + Math.floor(p / w)); for (let k = 0; k < 3; k++) cols[k]!.push(c[k]!); }
  }
  let n = rows.length;
  if (n < MIN_SAMPLES) return undefined;
  const raw: [number, number][] = [];
  let start = 0;
  for (let i = 1; i <= n; i++) if (i === n || rows[i]! - rows[i - 1]! > 1) { raw.push([start, i]); start = i; }
  const bands = raw.filter(([a, b]) => b - a >= Math.max(MIN_SAMPLES, n * GRADIENT.share));
  if (!bands.length) return undefined;
  let kept = 0; const lineRanges: [number, number][] = [];
  for (const [a, b] of bands) {
    for (let i = a; i < b; i++) { rows[kept] = rows[i]!; for (let c = 0; c < 3; c++) cols[c]![kept] = cols[c]![i]!; kept++; }
    lineRanges.push([kept - (b - a), kept]);
  }
  rows.length = kept; for (const c of cols) c.length = kept; n = kept;
  const block = fit(rows, cols, 0, n);
  if (!block) return undefined;
  const ratio = (f: Fit) => f.mag / Math.max(1e-9, f.res);
  const lines = lineRanges.map(([a, b]) => fit(rows, cols, a, b));
  if (ratio(block) >= GRADIENT.ratio && block.mono >= GRADIENT.mono && lines.every((l) => l && ratio(l) >= GRADIENT.line)) return { from: block.from, to: block.to };
  if (lineRanges.length < 2 || lines.some((l) => !l || ratio(l) < GRADIENT.ratio || l.mono < GRADIENT.mono)) return undefined;
  const fits = lines as Fit[], from: Rgb = [0, 0, 0], to: Rgb = [0, 0, 0];
  for (let c = 0; c < 3; c++) { from[c] = Math.round(median(fits.map((l) => l.from[c]!))); to[c] = Math.round(median(fits.map((l) => l.to[c]!))); }
  return { from, to, line: true };
}
