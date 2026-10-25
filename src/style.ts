import type { Mask, Rgb } from "./pixels";

/** Width and radius are source-image pixels. Glow radius is 2σ; strength is extrapolated radial
 * RGB opacity (0–1), an approximation rather than an exact CSS blur/convolution fit. `em`: the source glyph size in
 * pixels when the style was measured from the mask itself (a halo read by `haloStyle`), for sizes where the unit's
 * line height is no guide (a column whose halo joins its glyphs into one run). */
export type LetterStyle = {
  fill: Rgb;
  outline?: { color: Rgb; width: number };
  glow?: { color: Rgb; radius: number; strength: number };
  em?: number;
};
const delta = (a: Rgb, b: Rgb) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const median = (a: number[]) => a.sort((a, b) => a - b)[a.length >> 1] ?? 0;
type Channels = [number[], number[], number[]];
const channels = (): Channels => [[], [], []];
const color = (a: Channels): Rgb => [median(a[0]), median(a[1]), median(a[2])];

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

/** Flooding the edge rather than counting mask holes also works with artMask's already-filled counters. */
function exterior(wall: Uint8Array, w: number, h: number) {
  const seen = new Uint8Array(wall.length), stack = new Int32Array(wall.length);
  let n = 0;
  const add = (p: number) => { if (!wall[p] && !seen[p]) { seen[p] = 1; stack[n++] = p; } };
  for (let x = 0; x < w; x++) { add(x); add((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { add(y * w); add(y * w + w - 1); }
  while (n) {
    const p = stack[--n]!, x = p % w;
    if (x) add(p - 1);
    if (x + 1 < w) add(p + 1);
    if (p >= w) add(p - w);
    if (p + w < wall.length) add(p + w);
  }
  return seen;
}

/** Connected pieces of `on` as labels (1…n) and their areas; `eight`: diagonal neighbours join. */
function pieces(on: Uint8Array, w: number, h: number, eight: boolean) {
  const label = new Int32Array(on.length), areas = [0], stack: number[] = [];
  for (let p0 = 0; p0 < on.length; p0++) {
    if (!on[p0] || label[p0]) continue;
    const id = areas.length;
    let n = 0;
    label[p0] = id; stack.push(p0);
    while (stack.length) {
      const p = stack.pop()!, x = p % w, y = (p - x) / w;
      n++;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy, q = ny * w + nx;
        if ((dx || dy) && (eight || !dx || !dy) && nx >= 0 && nx < w && ny >= 0 && ny < h && on[q] && !label[q]) { label[q] = id; stack.push(q); }
      }
    }
    areas.push(n);
  }
  return { label, areas };
}

/** Share of `m`'s area in glyph pieces (8-connected) that enclose a hole of `inside` of at least 24 px. */
function hollow(m: Uint8Array, inside: Uint8Array, w: number, h: number) {
  const glyphs = pieces(m, w, h, true), holes = pieces(inside, w, h, false), held = new Set<number>(), seen = new Set<number>();
  for (let p = 0; p < m.length; p++) {
    const hole = holes.label[p]!;
    if (!hole || seen.has(hole) || holes.areas[hole]! < 24) continue;
    const x = p % w, next = [x ? p - 1 : -1, x + 1 < w ? p + 1 : -1, p >= w ? p - w : -1, p + w < m.length ? p + w : -1].find((q) => q >= 0 && m[q]);
    if (next !== undefined) { held.add(glyphs.label[next]!); seen.add(hole); }
  }
  let all = 0, hollowArea = 0;
  for (const [id, area] of glyphs.areas.entries()) if (id) { all += area; if (held.has(id)) hollowArea += area; }
  return hollowArea / Math.max(1, all);
}

/** Conservative single fill/band/halo inference on untouched pixels. No decoration means undefined.
 * ponytail: flat RGB/radial model, not text segmentation; textured art, broken outlines and multicolour
 * lettering can be rejected. A coloured counter identical to an outlined stroke is inherently ambiguous.
 */
function measure(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, ink: Rgb, glyphH: number): LetterStyle | undefined {
  const { x, y, w, h, m } = mask;
  if (w < 3 || h < 3 || glyphH < 6 || m.length !== w * h) return undefined;
  const offset = (p: number) => ((y + Math.floor(p / w)) * W + x + p % w) * 4;
  const pixelDelta = (p: number, c: Rgb) => {
    const i = offset(p);
    return Math.hypot(px[i]! - c[0], px[i + 1]! - c[1], px[i + 2]! - c[2]);
  };
  const append = (a: Channels, p: number) => {
    const i = offset(p);
    for (let c = 0; c < 3; c++) a[c]!.push(px[i + c]!);
  };
  const contrast = delta(ink, bg);
  if (contrast < 45) return undefined;
  const wall = new Uint8Array(m.length), tolerance = Math.max(30, Math.min(60, contrast * 0.4));
  let wallCount = 0;
  for (let p = 0; p < m.length; p++) if (m[p] && pixelDelta(p, ink) <= tolerance) { wall[p] = 1; wallCount++; }
  if (wallCount < 20) return undefined;
  const inferOutline = (band: Rgb, kind: "ink" | "band" | "mask"): LetterStyle | undefined => {
    const bandWall = kind === "ink" ? wall : new Uint8Array(m.length);
    let count = kind === "ink" ? wallCount : 0;
    if (kind === "band") {
      const tol = Math.max(30, Math.min(60, delta(band, bg) * 0.4));
      for (let p = 0; p < m.length; p++) if (m[p] && pixelDelta(p, band) <= tol) { bandWall[p] = 1; count++; }
    } else if (kind === "mask") {
      for (let p = 0; p < m.length; p++) if (m[p]) { bandWall[p] = 1; count++; }
    }
    const outside = exterior(bandWall, w, h), inside = new Uint8Array(m.length), samples = channels();
    let enclosed = 0;
    for (let p = 0; p < m.length; p++) if (!bandWall[p] && !outside[p]) { inside[p] = 1; enclosed++; append(samples, p); }
    if (enclosed < 24 || enclosed / (enclosed + count) <= (kind === "mask" ? 0.2 : 0.3)) return undefined;
    const fill = color(samples);
    // A secondary band must enclose the caller's actual face colour, not unrelated artwork.
    if (kind === "band" && delta(fill, ink) > 30) return undefined;
    // Counters alone (an O, an A) are not a face: nearly all of outlined lettering encloses one (an I, an E), solid lettering does not.
    if (kind === "mask" && hollow(m, inside, w, h) < 0.75) return undefined;
    let consistent = 0;
    for (let p = 0; p < m.length; p++) if (inside[p] && pixelDelta(p, fill) < 30) consistent++;
    // Achromatic counters enclose background too; require chromatic evidence in that ambiguous case.
    const v = band.map((c, i) => c - bg[i]!);
    const chromatic = Math.max(...v) - Math.min(...v) > 45;
    // A band that shades from one hue to another is chromatic by nature: solid black or grey glyphs whose counters or halo
    // hold paper-ish pixels are not an outlined light face, however they read after recompression.
    if (delta(fill, band) <= 65 || consistent / enclosed <= 0.7 || (delta(fill, bg) <= 35 && !chromatic) || (kind === "mask" && !chromatic)) return undefined;
    const solid = outside.map((v) => 1 - v), depth = distance(solid, w, h, 0), widths: number[] = [];
    for (let p = 0; p < m.length; p++) if (inside[p]) widths.push(depth[p]!);
    widths.sort((a, b) => a - b);
    const width = (widths[Math.floor(widths.length * 0.1)] ?? 0) - 1;
    if (width < 0.75 || width > glyphH * 0.18) return undefined;
    return { fill, outline: { color: band, width: Math.round(width * 10) / 10 } };
  };
  let result = inferOutline(ink, "ink");
  if (!result) {
    // commonColor can select the face, not the band. One secondary palette candidate is enough;
    // reject colours along the face→surface segment, which are ordinary antialiasing/glow.
    const palette = new Map<number, Channels>();
    const vr = ink[0] - bg[0], vg = ink[1] - bg[1], vb = ink[2] - bg[2], norm = contrast * contrast;
    for (let p = 0; p < m.length; p++) {
      if (!m[p] || pixelDelta(p, ink) < 65 || pixelDelta(p, bg) < 45) continue;
      const i = offset(p), r = px[i]! - bg[0], g = px[i + 1]! - bg[1], b = px[i + 2]! - bg[2];
      const a = Math.max(0, Math.min(1, (r * vr + g * vg + b * vb) / norm));
      if (Math.hypot(r - a * vr, g - a * vg, b - a * vb) < 25) continue;
      const key = ((px[i]! >> 5) << 6) | ((px[i + 1]! >> 5) << 3) | (px[i + 2]! >> 5);
      const bucket = palette.get(key) ?? channels();
      if (!palette.has(key)) palette.set(key, bucket);
      append(bucket, p);
    }
    let best: Channels | undefined;
    for (const bucket of palette.values()) if (!best || bucket[0].length > best[0].length) best = bucket;
    if (best && best[0].length >= 20) result = inferOutline(color(best), "band");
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
  for (let p = 0; p < m.length; p++) if (wall[p] && depth[p]! >= Math.max(1.5, glyphH * 0.035)) append(coreSamples, p);
  const fill = result.outline ? result.fill : coreSamples[0].length >= 20 ? color(coreSamples) : ink;
  for (let p = 0; p < m.length; p++) if (m[p] && pixelDelta(p, result.outline?.color ?? fill) < 30) core[p] = 1;
  const radii = distance(core, w, h, 1), maxR = Math.min(24, Math.max(8, Math.ceil(glyphH * 0.35)));
  const rings = Array.from({ length: maxR + 1 }, channels);
  for (let p = 0; p < m.length; p++) {
    const r = Math.round(radii[p]!);
    // Cropped rings bias the profile: omit pixels at the mask edge.
    if (r > 0 && r <= maxR && p % w > 0 && p % w < w - 1 && p >= w && p < m.length - w) append(rings[r]!, p);
  }
  const colors = rings.map((a) => a[0].length >= 20 ? color(a) : undefined);
  // The supplied surface may be a median from distant art. Prefer a locally coherent outer ring.
  const far = colors[maxR] ?? bg;
  if (delta(far, bg) > 45) return result.outline ? result : undefined;
  const vector = fill.map((c, i) => c - far[i]!), norm = vector.reduce((s, v) => s + v * v, 0);
  if (norm < 2500) return result.outline ? result : undefined;
  const points: [number, number][] = [];
  for (let r = 3; r <= maxR; r++) {
    const c = colors[r];
    if (!c) continue;
    const alpha = c.reduce((s, v, i) => s + (v - far[i]!) * vector[i]!, 0) / norm;
    const error = Math.hypot(...c.map((v, i) => v - far[i]! - alpha * vector[i]!));
    if (alpha > 0.035 && alpha < 0.7 && error < 14) points.push([r, alpha]);
  }
  // A thin pale border can precede the halo's peak; fit only the descending halo, not that dip.
  const peak = points.reduce((best, p, i) => p[1] > points[best]![1] ? i : best, 0);
  points.splice(0, peak);
  if (points.length >= 4 && points.at(-1)![1] < points[0]![1] * 0.65) {
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const [r, a] of points) { const x = r * r, y = Math.log(a); sx += x; sy += y; sxx += x * x; sxy += x * y; }
    const n = points.length, slope = (n * sxy - sx * sy) / (n * sxx - sx * sx), intercept = (sy - slope * sx) / n;
    const sigma = Math.sqrt(-1 / (2 * slope)), strength = Math.exp(intercept);
    const residual = points.reduce((s, [r, a]) => s + (Math.log(a) - intercept - slope * r * r) ** 2, 0) / n;
    let coherent = 0, tested = 0;
    // A median alone can hide a one-sided shadow or neighbouring artwork. Require most individual
    // ring pixels to agree with both the halo hue and the fitted falloff.
    for (let p = 0; p < m.length; p++) {
      const r = radii[p]!;
      if (r < points[0]![0] || r > points.at(-1)![0]) continue;
      const predicted = strength * Math.exp(slope * r * r), i = offset(p);
      tested++;
      if (Math.hypot(px[i]! - far[0] - predicted * vector[0]!, px[i + 1]! - far[1] - predicted * vector[1]!, px[i + 2]! - far[2] - predicted * vector[2]!) < 32) coherent++;
    }
    if (sigma >= 1.8 && sigma <= glyphH * 0.3 && strength >= 0.12 && strength <= 1 && residual < 0.06 && tested >= 40 && coherent / tested > 0.6) {
      result.fill = fill;
      result.glow = { color: fill, radius: Math.round(sigma * 20) / 10, strength: Math.round(strength * 100) / 100 };
      // A pale ring between an opaque coloured core and its halo is an outline, not antialiasing:
      // its distance from the surface must dip and then increase again outside it.
      const haloPeak = points[0]![0];
      let trough = 1;
      for (let r = 2; r < haloPeak; r++) if (colors[r] && delta(colors[r]!, far) <= delta(colors[trough] ?? fill, far)) trough = r;
      if (!result.outline && trough >= 2 && colors[trough] && delta(colors[trough]!, far) < delta(colors[haloPeak]!, far) * 0.85 && delta(colors[trough]!, far) < Math.sqrt(norm) * 0.25) {
        result.outline = { color: colors[trough]!, width: Math.max(1, trough - 1.5) };
      }
    }
  }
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
  const style = measure(px, W, mask, bg, ink, glyphH) ?? haloStyle(px, W, mask, bg, ink);
  // an outlined face was read from what the outline encloses; any other face is the lettering's own core
  const face = style?.outline ? undefined : coreFace(px, W, mask, bg, ink);
  return style && face ? { ...style, fill: face.fill } : style ?? face;
}

/**
 * Plain coloured lettering: the colour of the face's core. `ink` is the commonest 32-level bucket, and thin lettering is
 * mostly its own rim (a darker crimson edge round a hot pink face, antialiasing), so the English came out as the rim.
 * The face lies deepest inside the strong pixels (those at least half as far from the surface as the ink, up to 4 px
 * from the mask: the face's brighter core can lie just outside the tolerance that made the mask), and is taken from
 * the deeper half of them, restricted to the ink's hue family. Grey, black and white lettering (little chroma) is left
 * to the pen logic that traced it.
 */
function coreFace(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, ink: Rgb): LetterStyle | undefined {
  if (Math.max(...ink) - Math.min(...ink) < 40) return undefined;
  const { x, y, w, h, m } = mask, strong = delta(ink, bg) * 0.5, reach = distance(m, w, h, 1), solid = new Uint8Array(m.length);
  const at = (p: number): Rgb => { const i = ((y + Math.floor(p / w)) * W + x + p % w) * 4; return [px[i]!, px[i + 1]!, px[i + 2]!]; };
  for (let p = 0; p < m.length; p++) if (reach[p]! <= 4 && delta(at(p), bg) >= strong) solid[p] = 1;
  const depth = distance(solid, w, h, 0), depths: number[] = [];
  for (let p = 0; p < m.length; p++) if (solid[p]) depths.push(depth[p]!);
  depths.sort((a, b) => a - b);
  const deep = Math.max(1.5, (depths[Math.floor(depths.length * 0.9)] ?? 0) * 0.5), core: Rgb[] = [];
  for (let p = 0; p < m.length; p++) if (solid[p] && depth[p]! >= deep) { const c = at(p); if (delta(c, ink) <= 90) core.push(c); }
  if (core.length < 20) return undefined;
  const face: Rgb = [median(core.map((c) => c[0])), median(core.map((c) => c[1])), median(core.map((c) => c[2]))];
  return delta(face, ink) >= 12 ? { fill: face } : undefined;
}

function haloStyle(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, face: Rgb): LetterStyle | undefined {
  const { x, y, w, h, m } = mask;
  if (w < 3 || h < 3 || m.length !== w * h) return undefined;
  const depth = distance(m, w, h, 0);
  let deepest = 0;
  for (let p = 0; p < m.length; p++) if (m[p]) deepest = Math.max(deepest, depth[p]!);
  if (deepest < 4) return undefined;
  const at = (p: number): Rgb => { const i = ((y + Math.floor(p / w)) * W + x + p % w) * 4; return [px[i]!, px[i + 1]!, px[i + 2]!]; };
  const rim = channels(), levels = Array.from({ length: Math.ceil(deepest) + 1 }, channels);
  const sample = (a: Channels, c: Rgb) => { for (let k = 0; k < 3; k++) a[k]!.push(c[k]!); };
  for (let p = 0; p < m.length; p++) {
    if (!m[p]) continue;
    const c = at(p), d = depth[p]!;
    sample(levels[Math.round(d)]!, c);
    if (d <= 3 && delta(c, bg) > 45 && delta(c, face) >= 120) sample(rim, c); // not the face's own antialiasing, nor dark art edges
  }
  if (rim[0].length < 20) return undefined;
  const band = color(rim);
  // the face is the caller's; the outline is a rim lighter or darker than both it and the surface
  const v = bg.map((c, i) => c - face[i]!), r = band.map((c, i) => c - face[i]!), norm = v.reduce((s, c) => s + c * c, 0);
  if (!norm || delta(band, face) < 120) return undefined;
  const alpha = r.reduce((s, c, i) => s + c * v[i]!, 0) / norm, off = Math.hypot(...r.map((c, i) => c - alpha * v[i]!));
  if (alpha < 1.15 && off < 40) return undefined; // between the face and the surface: antialiasing, not a halo
  let near = 0;
  for (let i = 0; i < rim[0].length; i++) if (Math.hypot(rim[0][i]! - band[0], rim[1][i]! - band[1], rim[2][i]! - band[2]) < 45) near++;
  if (near < rim[0].length * 0.55) return undefined;
  // the visible halo: depth layers nearer the rim colour than the face and the surface (halfway down each blurred edge)
  let width = 0;
  for (const level of levels.slice(1)) {
    if (level[0].length < 10) continue;
    const c = color(level);
    if (delta(c, band) < delta(c, face) && delta(c, band) < delta(c, bg)) width++; else if (width) break;
  }
  if (!width) return undefined;
  // glyph size: the shorter of the typical horizontal and vertical runs of the mask (a vertical column's width, a line's
  // height; the 90th percentile of the rows' or columns' longest runs, since a stroke crosses only part of a glyph and art
  // stuck to the mask only lengthens runs), less the halo on both sides
  const typical = (at: (a: number, b: number) => number, n: number, len: number) => {
    const longest: number[] = [];
    for (let a = 0; a < n; a++) {
      let run = 0, best = 0;
      for (let b = 0; b < len; b++) { run = at(a, b) ? run + 1 : 0; best = Math.max(best, run); }
      if (best >= 3) longest.push(best);
    }
    return longest.sort((p, q) => p - q)[Math.floor(longest.length * 0.9)] ?? 0;
  };
  const span = Math.min(typical((a, b) => m[a * w + b]!, h, w), typical((a, b) => m[b * w + a]!, w, h)), em = Math.max(span - 2 * width, span * 0.5);
  return em > 0 && width <= em * 0.35 ? { fill: face, outline: { color: band, width }, em: Math.round(em * 10) / 10 } : undefined; // a rim wider than that is art
}
