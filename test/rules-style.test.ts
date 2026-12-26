// One behaviour test per cut-off of src/style.ts (the named constants above `hollow`, `measure`, `coreFace` and `haloStyle`). Each case
// stands on both sides of its cut-off by a few percent, so a moved or deleted value flips it. Synthetic images only: most of these rules
// never fire on the suite (the doc comment of each constant says on which pages).
import { expect, test } from "bun:test";
import type { Mask, Rgb } from "../src/pixels";
import { measureStyle } from "../src/style";

const W = 160, H = 100, BG: Rgb = [250, 250, 250], WHITE: Rgb = [255, 255, 255], BLUE: Rgb = [35, 75, 220];
function image(bg: Rgb = BG) {
  const px = new Uint8Array(W * H * 4), mask: Mask = { x: 0, y: 0, w: W, h: H, m: new Uint8Array(W * H) };
  const put = (x: number, y: number, c: Rgb) => { px.set([...c, 255], (y * W + x) * 4); };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) put(x, y, bg);
  return { px, mask, put };
}
type Fixture = { px: Uint8Array; mask: Mask; put: (x: number, y: number, c: Rgb) => void };
type Painter = (x: number, y: number, inside: boolean) => Rgb;
/** A frame of `t` px round an `iw` x `ih` face at (x0, y0). The mask is the band, or the band and the face when `filled`. */
function frame(iw: number, ih: number, t: number, paint: Painter, o: { filled?: boolean; x0?: number; y0?: number } = {}, f = image()) {
  const { x0 = 40, y0 = 20, filled = false } = o;
  for (let y = y0; y < y0 + ih + 2 * t; y++) for (let x = x0; x < x0 + iw + 2 * t; x++) {
    const edge = x < x0 + t || x >= x0 + t + iw || y < y0 + t || y >= y0 + t + ih;
    f.put(x, y, paint(x, y, !edge));
    f.mask.m[y * W + x] = edge || filled ? 1 : 0;
  }
  return f;
}
const plain = (face: Rgb, band: Rgb): Painter => (_x, _y, inside) => inside ? face : band;
const measure = (f: Fixture, ink: Rgb, glyphH = 50) => measureStyle(f.px, W, f.mask, BG, ink, glyphH);
/** The outline colour read, or undefined: the answer to "was a band found" (the fill of a plain read is the ink). */
const outlineOf = (f: Fixture, ink: Rgb, glyphH = 50) => measure(f, ink, glyphH)?.outline;
/** A band that shades from salmon (left) to deep pink (right) over `span` px from `x`: no single colour matches the whole band. */
const graded = (x: number, span: number): Rgb => { const t = (x % span) / span; return [Math.round(250 - 50 * t), Math.round(170 - 125 * t), Math.round(170 - 60 * t)]; };
const PINK_INK: Rgb = [205, 50, 110];

test("a counter under 24 px does not make lettering hollow", () => {
  // three rings of a graded band (the whole mask is the band) round a counter of 22 or 26 px
  const rings = (ih: number) => {
    const f = image();
    for (const left of [20, 60, 100]) for (let y = 30; y < 34 + ih; y++) for (let x = left; x < left + 6; x++) {
      const edge = x < left + 2 || x >= left + 4 || y < 32 || y >= 32 + ih;
      f.put(x, y, edge ? graded(x - left, 6 + 1) : BG);
      f.mask.m[y * W + x] = edge ? 1 : 0;
    }
    return f;
  };
  expect(outlineOf(rings(11), PINK_INK)).toBeUndefined(); // 2 x 11 = 22 px
  expect(outlineOf(rings(13), PINK_INK)).toBeDefined(); // 2 x 13 = 26 px
});

test("ring lettering needs 75% of its area in glyphs with counters", () => {
  // ten glyphs of one area (76 px) in a graded band: rings, and the others a solid bar (an I, an E)
  const glyphs = (rings: number) => {
    const f = image();
    for (let g = 0; g < 10; g++) {
      const left = 6 + g * 14;
      for (let y = 30; y < 49; y++) for (let x = left; x < left + 8; x++) {
        const ring = g < rings, edge = ring ? x < left + 2 || x >= left + 6 || y < 32 || y >= 43 : x < left + 4;
        if (ring && y >= 45) continue;
        f.put(x, y, edge ? graded(x - left, 9) : BG);
        f.mask.m[y * W + x] = edge ? 1 : 0;
      }
    }
    return f;
  };
  expect(outlineOf(glyphs(7), PINK_INK)).toBeUndefined(); // 70% of the area
  expect(outlineOf(glyphs(8), PINK_INK)).toBeDefined(); // 80%
});

test("a band that shades from hue to hue is one band: a quarter of the mask lies within 45 of its median", () => {
  // three rings round paper faces (a white halo of pink lettering reads like this), their pixels `share` the middle colour and the rest
  // either side of it, so the per-channel median is the middle colour and `share` is the part of the mask within 45 of it
  const MID: Rgb = [225, 140, 155], LOW: Rgb = [165, 80, 95], HIGH: Rgb = [255, 200, 215];
  const rings = (share: number) => {
    const f = image();
    for (const left of [20, 60, 100]) for (let y = 20; y < 70; y++) for (let x = left; x < left + 24; x++) {
      const edge = x < left + 6 || x >= left + 18 || y < 26 || y >= 64, k = (x * 73 + y * 151) % 100;
      f.put(x, y, !edge ? BG : k < share * 100 ? MID : k < share * 100 + (100 - share * 100) / 2 ? LOW : HIGH);
      f.mask.m[y * W + x] = edge ? 1 : 0;
    }
    return f;
  };
  expect(outlineOf(rings(0.2), PINK_INK)).toBeUndefined();
  expect(outlineOf(rings(0.3), PINK_INK)).toBeDefined();
});

test("lettering under 6 px is not styled", () => {
  // a 1 px outline round a 4 px face passes the width test (1 <= 18% of 5.9) at both heights: the size guard alone decides
  const f = frame(4, 28, 1, plain(WHITE, BLUE));
  expect(outlineOf(f, BLUE, 5.9)).toBeUndefined();
  expect(outlineOf(f, BLUE, 6.1)?.width).toBe(1);
});

test("ink within 45 of the surface carries no decoration", () => {
  // a dark face in a pale yellow band that is 42 or 48 from the surface
  for (const [step, found] of [[42, false], [48, true]] as const) {
    const band: Rgb = [250, 250, 250 - step], f = frame(20, 20, 3, plain([20, 20, 20], band));
    expect(outlineOf(f, band) !== undefined).toBe(found);
  }
});

test("the wall tolerance is 40% of the contrast, within 30 and 60", () => {
  // the top side of the band is `step` away from the ink: it is wall (the outline is closed) only inside the tolerance
  const shifted = (band: Rgb, step: number, face: Rgb) => {
    const f = frame(20, 20, 3, plain(face, band));
    for (let y = 20; y < 23; y++) for (let x = 40; x < 66; x++) f.put(x, y, [band[0] + step, band[1], band[2]]);
    return f;
  };
  // contrast 60: 40% is 24, the floor holds the tolerance at 30
  expect(outlineOf(shifted([215, 215, 215], 28, [20, 20, 20]), [215, 215, 215])).toBeDefined();
  expect(outlineOf(shifted([215, 215, 215], 32, [20, 20, 20]), [215, 215, 215])).toBeUndefined();
  // contrast 100: 40% is 40
  expect(outlineOf(shifted([192, 192, 192], 38, [20, 20, 20]), [192, 192, 192])).toBeDefined();
  expect(outlineOf(shifted([192, 192, 192], 42, [20, 20, 20]), [192, 192, 192])).toBeUndefined();
  // contrast 416: 40% is 166, the cap holds the tolerance at 60
  expect(outlineOf(shifted([10, 10, 10], 57, [200, 40, 40]), [10, 10, 10])).toBeDefined();
  expect(outlineOf(shifted([10, 10, 10], 63, [200, 40, 40]), [10, 10, 10])).toBeUndefined();
});

test("an outline needs 24 px of face and a face share of 30%", () => {
  // the face fills 22 or 26 px (2 px wide, so the width test passes alike)
  expect(outlineOf(frame(2, 11, 1, plain(WHITE, BLUE)), BLUE, 20)).toBeUndefined();
  expect(outlineOf(frame(2, 13, 1, plain(WHITE, BLUE)), BLUE, 20)).toBeDefined();
  // a black band round a red face (a band of no hue: the whole-mask reading cannot take it over): the face is 28% or 32% of the glyph
  const black: Rgb = [10, 10, 10], red: Rgb = [200, 40, 40];
  expect(outlineOf(frame(20, 20, 9, plain(red, black)), black)).toBeUndefined(); // 28%
  expect(outlineOf(frame(20, 20, 8, plain(red, black)), black)).toBeDefined(); // 31%
});

test("a band that shades from hue to hue needs a face share of 20%", () => {
  const grade = (t: number) => frame(12, 40, t, (x, _y, inside) => inside ? WHITE : graded(x - 40, 12 + 2 * t));
  expect(outlineOf(grade(13), PINK_INK, 100)).toBeUndefined(); // 19%
  expect(outlineOf(grade(12), PINK_INK, 100)).toBeDefined(); // 21%
});

test("a secondary band must enclose the ink colour", () => {
  // black band round a pink face, the whole glyph masked; the caller's ink is 28 or 32 from the face
  const f = frame(20, 20, 3, plain([225, 105, 145], [15, 15, 15]), { filled: true });
  expect(measure(f, [225, 105 - 28, 145])?.fill).toEqual([225, 105, 145]);
  expect(measure(f, [225, 105 - 32, 145])?.fill).toEqual([225, 105 - 32, 145]);
});

test("paper in a coloured line is a letter when it is long, a bowl when it is round (7.5)", () => {
  expect(outlineOf(frame(12, 40, 3, plain(WHITE, BLUE)), BLUE)).toBeDefined();
  expect(outlineOf(frame(20, 20, 3, plain(WHITE, BLUE)), BLUE)).toBeUndefined();
});

test("the enclosed face is 70% flat within 30", () => {
  // `share` of the face is white, the rest is `step` darker in red
  const face = (share: number, step: number): Painter => (x, y, inside) => inside ? ((x * 7 + y * 3) % 100 < share * 100 ? WHITE : [WHITE[0] - step, WHITE[1], WHITE[2]]) : BLUE;
  expect(outlineOf(frame(20, 60, 3, face(0.66, 45)), BLUE)).toBeUndefined();
  expect(outlineOf(frame(20, 60, 3, face(0.74, 45)), BLUE)).toBeDefined();
  // the odd 40% lie 28 or 32 from the face: within the tolerance of 30 the face is flat
  expect(outlineOf(frame(20, 60, 3, face(0.6, 28)), BLUE)).toBeDefined();
  expect(outlineOf(frame(20, 60, 3, face(0.6, 32)), BLUE)).toBeUndefined();
});

test("chromatic evidence is 45 in the ambiguous case", () => {
  // a paper-coloured face (it is the surface) in a band whose hue spread is 43 or 47: the band must be chromatic
  for (const [spread, found] of [[43, false], [47, true]] as const) {
    const band: Rgb = [70, 70, 70 + spread];
    expect(outlineOf(frame(12, 40, 3, plain(BG, band)), band) !== undefined).toBe(found);
  }
});

test("the face must differ from the band by more than 65 and from the surface by more than 35", () => {
  // blue band, face 62 or 68 away in red
  expect(outlineOf(frame(20, 20, 3, plain([35 + 62, 75, 220], BLUE)), BLUE)).toBeUndefined();
  expect(outlineOf(frame(20, 20, 3, plain([35 + 68, 75, 220], BLUE)), BLUE)).toBeDefined();
  // black band, face 33 or 37 from the surface
  expect(outlineOf(frame(20, 20, 3, plain([250, 250, 250 - 33], [10, 10, 10])), [10, 10, 10])).toBeUndefined();
  expect(outlineOf(frame(20, 20, 3, plain([250, 250, 250 - 37], [10, 10, 10])), [10, 10, 10])).toBeDefined();
});

test("the outline width is the 10th percentile of the face's depth: a notched outline reads thin", () => {
  // the band is 1 px on the left and 14 px on the other sides: a tenth of the face lies within 12 columns of the thin side
  const f = image();
  for (let y = 10; y < 62; y++) for (let x = 5; x < 140; x++) {
    const inside = x >= 6 && x < 126 && y >= 24 && y < 44;
    f.put(x, y, inside ? WHITE : BLUE);
    f.mask.m[y * W + x] = inside ? 0 : 1;
  }
  expect(outlineOf(f, BLUE, 100)?.width).toBe(13);
});

test("an outline is at most 18% of the glyph height and at least 0.75 px", () => {
  // 6 px wide against a glyph of 31.7 or 35 (18%: 5.7 or 6.3)
  expect(outlineOf(frame(14, 40, 6, plain(WHITE, BLUE)), BLUE, 31.7)).toBeUndefined();
  expect(outlineOf(frame(14, 40, 6, plain(WHITE, BLUE)), BLUE, 35)?.width).toBe(6);
  // a 1 px diagonal ring: its face touches the outside diagonally, so its depth is 1.41 and the width 0.4: a hairline, no outline
  const f = image();
  for (let y = 36; y <= 64; y++) for (let x = 66; x <= 94; x++) {
    const d = Math.abs(x - 80) + Math.abs(y - 50);
    f.put(x, y, d === 10 ? BLUE : d < 10 ? WHITE : BG);
    f.mask.m[y * W + x] = d === 10 ? 1 : 0;
  }
  expect(outlineOf(f, BLUE)).toBeUndefined();
});

// --- glow: a coloured core with a soft halo of `alpha(r)` (r px from the core's rectangle) round it, the mask the core and its surround ---
const GLOW_FILL: Rgb = [30, 125, 210], SOFT_FILL: Rgb = [120, 160, 215], WHITE_BG: Rgb = [255, 255, 255];
type GlowOpts = {
  fill?: Rgb; rect?: [number, number, number, number]; margin?: number; box?: [number, number, number, number];
  px?: (x: number, y: number, r: number, c: Rgb) => Rgb | undefined;
};
function glowImage(alpha: (r: number) => number, o: GlowOpts = {}): Fixture {
  const { fill = GLOW_FILL, rect = [48, 30, 67, 69], margin = 15 } = o, [x1, y1, x2, y2] = rect;
  const [bx, by, bx2, by2] = o.box ?? [Math.max(0, x1 - margin), Math.max(0, y1 - margin), Math.min(W, x2 + margin + 1), Math.min(H, y2 + margin + 1)];
  const bw = bx2 - bx, f = { ...image(WHITE_BG), mask: { x: bx, y: by, w: bw, h: by2 - by, m: new Uint8Array(bw * (by2 - by)) } };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const r = Math.hypot(Math.max(x1 - x, 0, x - x2), Math.max(y1 - y, 0, y - y2)), a = r === 0 ? 1 : alpha(r);
    const c = WHITE_BG.map((v, k) => Math.round(v + a * (fill[k]! - v))) as Rgb;
    f.put(x, y, o.px?.(x, y, r, c) ?? c);
    if (x >= bx && x < bx2 && y >= by && y < by2 && r <= margin) f.mask.m[(y - by) * bw + x - bx] = 1;
  }
  return f;
}
const gauss = (sigma: number, peak: number) => (r: number) => peak * Math.exp(-(r * r) / (2 * sigma * sigma));
/** The glow read from the image, with the caller's ink the core colour and `bg` the surface the caller measured. */
const glowOf = (f: Fixture, glyphH = 40, o: { ink?: Rgb; bg?: Rgb } = {}) => measureStyle(f.px, W, f.mask, o.bg ?? WHITE_BG, o.ink ?? GLOW_FILL, glyphH);
const hasGlow = (alpha: (r: number) => number, glyphH = 40, o: GlowOpts & { bg?: Rgb } = {}) => glowOf(glowImage(alpha, o), glyphH, { ink: o.fill, bg: o.bg })?.glow !== undefined;
/** Dark art from `r` px outwards: a surround that is no surface. */
const artFrom = (from: number) => (_x: number, _y: number, r: number): Rgb | undefined => r >= from ? [60, 60, 60] : undefined;

test("a halo is fitted over four rings, from the third ring out", () => {
  // the mask box ends 6 px from the core: rings 3 to 6 are four points, a mask box of 5 px leaves three
  expect(hasGlow(gauss(3, 0.55), 40, { margin: 6 })).toBe(true);
  expect(hasGlow(gauss(3, 0.55), 40, { margin: 5 })).toBe(false);
});

test("a ring needs an opacity above 3.5% to be part of the halo", () => {
  // a halo of 30% that fades out at 6 px, so narrow that its fourth ring is just under or just over 3.5% (sigma 2.71 or 2.77)
  expect(hasGlow(gauss(2.71, 0.3), 40, { margin: 6 })).toBe(false);
  expect(hasGlow(gauss(2.77, 0.3), 40, { margin: 6 })).toBe(true);
});

test("rings at 70% opacity or more belong to the glyph, not to the halo", () => {
  // a flat shoulder of `a` from the glyph out to 3.5 px, then a halo of 20%: only the halo is a gaussian
  const shoulder = (a: number) => (r: number) => r < 3.5 ? a : 0.2 * Math.exp(-((r - 3.5) ** 2) / 12);
  expect(hasGlow(shoulder(0.665), 40, { fill: SOFT_FILL })).toBe(false); // the shoulder is a point of the fit, and spoils it
  expect(hasGlow(shoulder(0.735), 40, { fill: SOFT_FILL })).toBe(true);
});

test("a halo must fall to 65% of its first ring over the rings it is fitted on", () => {
  // opacity 50% at 3 px falling linearly to `rho` of that at 6 px, nothing beyond: a flat shadow when it hardly falls
  const falling = (rho: number) => (r: number) => r <= 6.5 ? 0.5 * (1 - (1 - rho) * Math.max(0, r - 3) / 3) : 0;
  expect(hasGlow(falling(0.62))).toBe(true);
  expect(hasGlow(falling(0.67))).toBe(false);
});

test("a halo is no more than 30% of the glyph in sigma", () => {
  // sigma 3.1 over a glyph of 10 or 11 px
  expect(hasGlow(gauss(4, 0.55), 10)).toBe(false);
  expect(hasGlow(gauss(4, 0.55), 11)).toBe(true);
});

test("a halo extrapolating to over 100% opacity is no glow of that colour, one under 12% is none at all", () => {
  expect(hasGlow(gauss(4, 1.61), 40, { fill: SOFT_FILL })).toBe(true);
  expect(hasGlow(gauss(4, 1.744), 40, { fill: SOFT_FILL })).toBe(false);
  expect(hasGlow(gauss(4, 0.116))).toBe(false);
  expect(hasGlow(gauss(4, 0.125))).toBe(true);
});

test("a halo must follow a gaussian: the residual of the log profile is under 0.06", () => {
  // every second ring is brighter and every other darker by a factor of e^eps
  const ripple = (eps: number) => (r: number) => 0.55 * Math.exp(-(r * r) / 32) * Math.exp(eps * (Math.round(r) % 2 ? 1 : -1));
  expect(hasGlow(ripple(0.243))).toBe(true);
  expect(hasGlow(ripple(0.25))).toBe(false);
});

test("most pixels of the halo must agree with the fit: 60% within 32", () => {
  // `q` of the pixels (hash-picked) are 120 off in red; their rings keep the median on the profile
  const stray = (q: number) => (x: number, y: number, r: number, c: Rgb): Rgb | undefined => r > 0 && (x * 73 + y * 151) % 100 < q * 100 ? [Math.max(0, c[0] - 120), c[1], c[2]] : undefined;
  expect(hasGlow(gauss(4, 0.55), 40, { px: stray(0.37) })).toBe(true);
  expect(hasGlow(gauss(4, 0.55), 40, { px: stray(0.43) })).toBe(false);
  // 45% are `d` off: within the tolerance of 32 they count as agreeing
  const off = (d: number) => (x: number, y: number, r: number, c: Rgb): Rgb | undefined => r > 0 && (x * 73 + y * 151) % 100 < 45 ? [Math.max(0, c[0] - d), c[1], c[2]] : undefined;
  expect(hasGlow(gauss(4, 0.55), 40, { px: off(33.6) })).toBe(true);
  expect(hasGlow(gauss(4, 0.55), 40, { px: off(36.4) })).toBe(false);
});

test("a ring off the face-to-surface line by 14 or more is not part of a halo", () => {
  // the whole halo shifted in red by `e`: 0.52 e off the line
  const shifted = (e: number) => (_x: number, _y: number, r: number, c: Rgb): Rgb | undefined => r > 0 ? [Math.min(255, c[0] + e), c[1], c[2]] : undefined;
  expect(hasGlow(gauss(4, 0.55), 40, { px: shifted(26) })).toBe(true);
  expect(hasGlow(gauss(4, 0.55), 40, { px: shifted(28) })).toBe(false);
});

test("the surface the caller measured must be within 45 of the halo's outer ring, and the face 50 from it", () => {
  // the caller's surface is `d` off in blue from the real one
  const surface = (d: number): Rgb => [255, 255, 255 - d];
  expect(hasGlow(gauss(4, 0.55), 40, { bg: surface(43) })).toBe(true);
  expect(hasGlow(gauss(4, 0.55), 40, { bg: surface(47) })).toBe(false);
  // a face `d` off the surface in blue: 48 is a glow too faint to tell from the paper
  expect(hasGlow(gauss(4, 0.55), 40, { fill: [255, 255, 255 - 48] })).toBe(false);
  expect(hasGlow(gauss(4, 0.55), 40, { fill: [255, 255, 255 - 51] })).toBe(true);
});

test("a pale ring between the core and its halo is an outline when it dips under 85% of the halo and 25% of the face", () => {
  // opacity: core, 80% at 2 px, `a2` at 3 px (the trough), then a halo peaking at `a3` at 4 px
  const trough = (a2: number, a3: number) => (r: number) => r < 1.5 ? 1 : r < 2.5 ? 0.8 : r < 3.5 ? a2 : a3 * Math.exp(-((r - 4) ** 2) / 14);
  const outline = (a2: number, a3: number) => glowOf(glowImage(trough(a2, a3)))?.outline;
  expect(outline(0.235, 0.5)).toBeDefined();
  expect(outline(0.265, 0.5)).toBeUndefined();
  expect(outline(0.22, 0.28)).toBeDefined();
  expect(outline(0.22, 0.24)).toBeUndefined();
});

test("a pale ring in the holes of the strong ink at least 2 px deep is the face: white strokes in an orange glow", () => {
  // two white "O"s of `t` px strokes in a strong orange glow (a 4 px stroke is 2 px deep at its middle, a 2 px one 1 px): the glow's core is the orange between and round the strokes, the pale ring beside it the strokes.
  // A pale ring that thin is an outline (the 2 px border of "coherent soft halos retain their fill ..." in style.test.ts)
  const SW = 160, SH = 100, CREAM: Rgb = [254, 246, 214], ORANGE: Rgb = [252, 174, 119], FACE: Rgb = [255, 250, 235];
  type Rect = [number, number, number, number];
  const dist = (r: Rect, x: number, y: number) => Math.hypot(Math.max(r[0] - x, 0, x - r[2]), Math.max(r[1] - y, 0, y - r[3]));
  const read = (t: number) => {
    const os = [0, 1].flatMap((i): Rect[] => { const x0 = 40 + i * 36; return [[x0, 30, x0 + 22, 29 + t], [x0, 64 - t, x0 + 22, 63], [x0, 30, x0 - 1 + t, 63], [x0 + 23 - t, 30, x0 + 22, 63]]; });
    const px = new Uint8Array(SW * SH * 4), m = new Uint8Array(SW * SH);
    for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) {
      let keep = 1, face = 1e9;
      for (const r of os) { const d = dist(r, x, y); face = Math.min(face, d); keep *= 1 - 0.85 * Math.exp(-(d * d) / 128); }
      px.set([...(face === 0 ? FACE : CREAM.map((v, k) => Math.round(v + (1 - keep) * (ORANGE[k]! - v)))), 255], (y * SW + x) * 4);
      if (face <= 20) m[y * SW + x] = 1;
    }
    return measureStyle(px, SW, { x: 0, y: 0, w: SW, h: SH, m }, CREAM, ORANGE, 70);
  };
  const wide = read(4), thin = read(2);
  expect(wide?.fill).toEqual(FACE);
  expect(wide?.glow?.color).not.toEqual(FACE);
  expect(wide?.outline).toBeUndefined();
  // the glow is measured outward from the face, so its strength is the source's opacity at the face edge (0.85, overlapping strokes a little more), not the tail's extrapolation
  expect(wide?.glow?.strength).toBeGreaterThan(0.8);
  // the face's own box (the strokes span x 40-99, y 30-64), not the glow's: the unit's English is centred on it
  expect(wide!.ink!.x1).toBeGreaterThanOrEqual(40); expect(wide!.ink!.x2).toBeLessThanOrEqual(99); expect(wide!.ink!.y1).toBeGreaterThanOrEqual(30); expect(wide!.ink!.y2).toBeLessThanOrEqual(64);
  expect(wide!.ink!.x2 - wide!.ink!.x1).toBeGreaterThan(50);
  expect(thin?.fill).not.toEqual(FACE);
});

test("a pale ring is the face when over a tenth of it lies in thick holes", () => {
  // a blue core in a 2 px pale border and a blue halo (an outline), with a pale bar 5 px wide laid along the core: its ring pixels at 2 px depth are 10 of 128 (a speck of a counter) or 15
  const read = (rows: number) => {
    const f = glowImage((r) => r <= 2 ? 0 : 0.55 * Math.exp(-((r - 2) ** 2) / 32), { px: (x, y, _r, c) => x >= 68 && x < 73 && y >= 40 && y < 40 + rows ? WHITE_BG : c });
    return glowOf(f);
  };
  expect(read(12)?.outline).toBeDefined();
  expect(read(17)?.fill).toEqual(WHITE_BG);
});

test("the outermost ring read is the surface: 8 px at least, a third of the glyph, 24 at most", () => {
  const ga = gauss(3, 0.55);
  // art from 12.5 px out: the ring at 13 is art. A glyph of 34 reads rings to 12 (35%: 11.9), one of 37 to 13
  expect(hasGlow(ga, 34, { px: artFrom(12.5) })).toBe(true);
  expect(hasGlow(ga, 37, { px: artFrom(12.5) })).toBe(false);
  // a small glyph still reads to 8 px (35% of 10 is 3.5): the ring at 8 is art from 7.5
  expect(hasGlow(ga, 10, { px: artFrom(7.5) })).toBe(false);
  expect(hasGlow(ga, 10)).toBe(true);
  // a tall glyph reads to 24 px at most (35% of 80 is 28): the ring at 24 is art from 23.5. The mask box is a strip 26 px above and below the core
  const strip = { box: [48, 4, 68, 96] as [number, number, number, number] };
  expect(hasGlow(gauss(6, 0.55), 80, { ...strip, px: artFrom(23.5) })).toBe(false);
  expect(hasGlow(gauss(6, 0.55), 80, strip)).toBe(true);
});

test("the glyph's core is whatever lies within 30 of its colour", () => {
  // a shoulder of `a1` out to 1.5 px: 29 or 33 from the core colour. Within 30 it is core and the rings start further out (three points left)
  const shoulder = (a1: number) => (r: number) => r < 1.5 ? a1 : gauss(3, 0.55)(r);
  expect(hasGlow(shoulder(0.875), 40, { margin: 6 })).toBe(true);
  expect(hasGlow(shoulder(0.89), 40, { margin: 6 })).toBe(false);
});

test("a ring of the halo needs 20 pixels", () => {
  // a core of 21 or 23 columns, the mask box ending at its sides and bottom: each ring is a strip above it, 19 or 21 px without the box edge
  const ring = (w: number) => glowOf(glowImage(gauss(3, 0.55), { rect: [60, 40, 60 + w - 1, 79], box: [60, 25, 60 + w, 80] }))?.glow;
  expect(ring(21)).toBeUndefined();
  expect(ring(23)).toBeDefined();
});

test("a glow's core is the median of the glyph pixels 1.5 px or deeper, from 20 of them", () => {
  // a 3 px wide glyph whose colour is a little off the caller's ink: 19 or 21 pixels lie 2 px deep
  const core: Rgb = [28, 123, 208], fill = (h: number) => glowOf(glowImage(gauss(3, 0.55), { rect: [70, 20, 72, 20 + h - 1], px: (_x, _y, r) => r === 0 ? core : undefined }))?.fill;
  expect(fill(21)).toEqual(GLOW_FILL);
  expect(fill(23)).toEqual(core);
});

test("a glow's core is read from the glyph pixels deeper than 3.5% of the glyph, and 1.5 px", () => {
  // a glyph 8 px wide: two core columns (B) in a rim of three (A) on each side; its depth steps are 1, 2, 3, 4. A glyph of 84 reads the third step, 88 does not
  const glyph = (pattern: string, x0: number, x1: number, ink: Rgb, glyphH: number) => glowOf(glowImage(gauss(3, 0.55), { rect: [x0, 20, x1, 79], margin: 24, px: (x, _y, r) => r === 0 ? (pattern[x - x0] === "A" ? [42, 137, 198] : GLOW_FILL) : undefined }), glyphH, { ink });
  expect(glyph("AAABBAAA", 70, 77, GLOW_FILL, 84)?.glow?.color).not.toEqual(GLOW_FILL);
  expect(glyph("AAABBAAA", 70, 77, GLOW_FILL, 88)?.glow?.color).toEqual(GLOW_FILL);
  // a glyph 4 px wide and 10 high (3.5% of it is 0.35 px, so the 1.5 px floor decides) whose outer columns (depth 1) are off the core colour: read from depth 2 (the caller's ink is a little off, so that no core at all shows)
  const thin = (ink: Rgb) => glowOf(glowImage(gauss(3, 0.55), { rect: [70, 20, 73, 79], px: (x, _y, r) => r === 0 ? (x === 70 || x === 73 ? [48, 143, 192] : GLOW_FILL) : undefined }), 10, { ink })?.glow?.color;
  expect(thin([32, 127, 208])).toEqual(GLOW_FILL);
});

test("a second band colour is 65 from the ink, 45 from the surface and off the face-to-surface line by 25", () => {
  const FACE: Rgb = [225, 105, 145];
  // the whole glyph masked, the band `band`, the caller's ink `ink`
  const secondary = (band: Rgb, ink: Rgb, face: Rgb = FACE) => outlineOf(frame(20, 20, 3, plain(face, band), { filled: true }), ink);
  // the caller's ink is 22 or 28 from the face towards a band that is 90 from it: 68 or 62 from the band
  expect(secondary([225, 15, 145], [225, 105 - 22, 145])).toBeDefined();
  expect(secondary([225, 15, 145], [225, 105 - 28, 145])).toBeUndefined();
  // a pale band 48 or 42 from the surface, round a dark face
  expect(secondary([250, 250, 250 - 48], [20, 20, 20], [20, 20, 20])).toBeDefined();
  expect(secondary([250, 250, 250 - 42], [20, 20, 20], [20, 20, 20])).toBeUndefined();
  // a grey band round a black face, 26.5 or 23.5 off the black-to-paper line (antialiasing lies on it)
  expect(secondary([130, 130, 130 + 32], [10, 10, 10], [10, 10, 10])).toBeDefined();
  expect(secondary([130, 130, 130 + 29], [10, 10, 10], [10, 10, 10])).toBeUndefined();
});

test("a median needs 20 samples: the commonest band bucket", () => {
  // the band of a glyph with its face in the mask is two colours in two 32-level buckets, half each: a ring of 38 or 42 px
  const ring = (ih: number) => {
    const f = image(), band = (i: number): Rgb => i < (2 * (9 + ih) + 4) / 2 ? [225, 15, 125] : [225, 15, 135], ring: number[] = [];
    for (let y = 25; y < 25 + ih + 2; y++) for (let x = 60; x < 71; x++) {
      const edge = x < 61 || x >= 70 || y < 26 || y >= 26 + ih;
      if (edge) ring.push(y * W + x); else f.put(x, y, [225, 105, 145]);
      f.mask.m[y * W + x] = 1;
    }
    ring.forEach((p, i) => f.put(p % W, Math.floor(p / W), band(i)));
    return f;
  };
  expect(outlineOf(ring(8), [225, 105, 145])).toBeUndefined(); // 19 and 19
  expect(outlineOf(ring(10), [225, 105, 145])).toBeDefined(); // 21 and 21
});

// --- plain coloured lettering (`coreFace`): a bar of `w` x `h` px in the colour `col(depth)`, the mask the bar ---
const PAPER: Rgb = [253, 253, 253], PINK: Rgb = [183, 133, 193];
function letters(w: number, h: number, col: (depth: number, y: number) => Rgb | null, masked: (depth: number, y: number) => boolean = () => true) {
  const f = image(PAPER);
  for (let y = 25; y < 25 + h; y++) for (let x = 30; x < 30 + w; x++) {
    const depth = Math.min(x - 29, 30 + w - x, y - 24, 25 + h - y), c = col(depth, y);
    if (c) f.put(x, y, c);
    if (c && masked(depth, y)) f.mask.m[y * W + x] = 1;
  }
  return f;
}
const faceOf = (f: Fixture, ink: Rgb) => measureStyle(f.px, W, f.mask, PAPER, ink, 50)?.fill;

test("lettering whose ink spans less than 40 in a channel is left to the pen logic", () => {
  // a red that runs 48 levels across the bar, the caller's ink its darkest bucket: 38 or 42 above the green and blue
  const red = (ink: number) => { const f = image(PAPER); for (let y = 25; y < 37; y++) for (let x = 30; x < 130; x++) { f.put(x, y, [ink - 1 + Math.round(((x - 30) / 100) * 48), 110, 110]); f.mask.m[y * W + x] = 1; } return faceOf(f, [ink, 110, 110]); };
  expect(red(148)).toBeUndefined();
  expect(red(152)).toBeDefined();
});

test("the face is read from pixels at least half as far from the surface as the ink", () => {
  // a rim of the ink round a core `frac` of the way from the surface to it
  const core = (frac: number): Rgb => [0, 1, 2].map((c) => Math.round(PAPER[c]! + (PINK[c]! - PAPER[c]!) * frac)) as Rgb;
  const bar = (frac: number) => letters(100, 14, (_d, y) => y < 28 || y >= 36 ? PINK : core(frac));
  expect(faceOf(bar(0.47), PINK)).toBeUndefined(); // the core is not strong: the rim is all there is, and it is the ink
  expect(faceOf(bar(0.53), PINK)).toEqual(core(0.53));
});

test("the face is read from pixels within 90 of the ink", () => {
  const bar = (away: number) => letters(100, 14, (_d, y) => y < 28 || y >= 36 ? PINK : [PINK[0] - away, PINK[1], PINK[2]]);
  expect(faceOf(bar(86), PINK)).toEqual([PINK[0] - 86, PINK[1], PINK[2]]);
  expect(faceOf(bar(94), PINK)).toBeUndefined(); // another hue: no face
});

test("a face within 12 of the ink is the ink", () => {
  const bar = (ink: number) => faceOf(letters(100, 12, () => [200, 60, 90]), [200 - ink, 60, 90]);
  expect(bar(11)).toBeUndefined();
  expect(bar(13)).toEqual([200, 60, 90]);
});

test("a face needs 20 core pixels, 1.5 px deep", () => {
  // a bar of 3 rows: its middle row, less its two ends, is the core (19 or 21 px)
  expect(faceOf(letters(21, 3, () => [200, 60, 90]), [185, 60, 90])).toBeUndefined();
  expect(faceOf(letters(23, 3, () => [200, 60, 90]), [185, 60, 90])).toEqual([200, 60, 90]);
  // a bar of 2 rows has no pixel deeper than 1, one of 4 rows has two rows of 2
  expect(faceOf(letters(40, 2, () => [200, 60, 90]), [185, 60, 90])).toBeUndefined();
  expect(faceOf(letters(40, 4, () => [200, 60, 90]), [185, 60, 90])).toEqual([200, 60, 90]);
});

test("the face is read from pixels deeper than half the 90th percentile depth", () => {
  // a face that darkens by 3 levels a pixel inwards: the deeper half of a bar 40 high or 60 wide, as read
  const ramp = (w: number) => letters(w, 40, (depth) => [PINK[0] - Math.round(60 * Math.min(1, (depth - 1) / 19)), PINK[1], PINK[2]]);
  expect(faceOf(ramp(100), PINK)?.[0]).toBe(142);
  expect(faceOf(ramp(60), PINK)?.[0]).toBe(148);
});

test("the core of lettering may lie up to 4 px outside its mask", () => {
  // the mask is the pale rim rows; the strong core between them is unmasked, 1 to 4 px from the rim (5 px in the middle of the bar)
  const bar = letters(6, 11, (_d, y) => y === 25 || y === 35 ? [200, 60, 90] : [190, 50, 80], (_d, y) => y === 25 || y === 35);
  expect(faceOf(bar, [215, 70, 100])).toBeDefined();
});

// --- thin lettering in a halo (`haloStyle`): "E" letters of strokes `t` px thick, a rim colour in `halo` px round them, the surface grey ---
const GREY: Rgb = [156, 156, 156], BLACK: Rgb = [20, 20, 20], RIM: Rgb = [252, 252, 252];
type LetterOpts = { bg?: Rgb; face?: Rgb; rim?: Rgb | ((x: number, y: number, layer: number) => Rgb); size?: number; t?: number; halo?: number; lefts?: number[]; top?: number };
/** `layer` of a rim pixel counts from the outside of the mask (1) inwards, which is the depth `haloStyle` reads. */
function eLetters(o: LetterOpts = {}) {
  const { bg = GREY, face = BLACK, rim = RIM, size = 24, t = 2, halo = 4, lefts = [30, 70, 110], top = 30 } = o, f = image(bg), stroke = new Uint8Array(W * H);
  for (const left of lefts) for (let y = top; y < top + size; y++) for (let x = left; x < left + size * 0.8; x++) {
    if (x < left + t || y < top + t || y >= top + size - t || (y >= top + size / 2 - t / 2 && y < top + size / 2 + t / 2)) stroke[y * W + x] = 1;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let near = 99;
    for (let dy = -halo; dy <= halo; dy++) for (let dx = -halo; dx <= halo; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < W && yy < H && stroke[yy * W + xx]) near = Math.min(near, Math.max(Math.abs(dx), Math.abs(dy)));
    }
    if (near > halo) continue;
    f.put(x, y, stroke[y * W + x] ? face : typeof rim === "function" ? rim(x, y, halo - near + 1) : rim);
    f.mask.m[y * W + x] = 1;
  }
  return f;
}
/** The halo read from `eLetters` (the caller's ink is the letters' face). */
const haloOf = (o: LetterOpts = {}) => { const f = eLetters(o); return measureStyle(f.px, W, f.mask, o.bg ?? GREY, o.face ?? BLACK, 50); };
/** A pattern of two rim colours: `share` of the pixels (hash-picked) the first. */
const mixed = (share: number, other: Rgb) => (x: number, y: number): Rgb => (x * 73 + y * 151) % 100 < share * 100 ? RIM : other;

test("a rim must be 120 from the face and more than 45 from the surface", () => {
  // red rims `d` from the black face: 118 is too near it
  expect(haloOf({ rim: [20 + 118, 20, 20] })).toBeUndefined();
  expect(haloOf({ rim: [20 + 122, 20, 20] })?.outline).toBeDefined();
  // rims `e` from the grey surface, in a hue that is no tint of the face-to-surface line
  const away = (e: number): Rgb => { const k = Math.round(e / Math.SQRT2); return [156 + k, 156 - k, 156]; };
  expect(haloOf({ rim: away(44) })).toBeUndefined();
  expect(haloOf({ rim: away(47) })?.outline).toBeDefined();
});

test("a rim beyond the surface is a halo from 1.15 of the way to it; one between the face and the surface only if it is 40 off that line", () => {
  // white-ish rims on a surface of 200 round a black face: just beyond the surface (a share of 1.135 or 1.18 of the way)
  const pale = (v: number) => haloOf({ bg: [200, 200, 200], face: [0, 0, 0], rim: [v, v, v] });
  expect(pale(227)).toBeUndefined();
  expect(pale(236)?.outline).toBeDefined();
  // halfway between the face and the surface and `p` off the line: antialiasing when it is close to it
  const off = (p: number): Rgb => { const k = Math.round(p / Math.SQRT2); return [88 + k, 88 - k, 88]; };
  expect(haloOf({ rim: off(38) })).toBeUndefined();
  expect(haloOf({ rim: off(42) })?.outline).toBeDefined();
});

test("a rim of two colours is one band when 55% of its samples are within 45 of the median", () => {
  const other = (away: number): Rgb => { const k = Math.round(away / Math.sqrt(3)); return [252 - k, 252 - k, 252 - k]; };
  // 53% or 57% of the rim is white, the other pixels far (90) from it
  expect(haloOf({ rim: mixed(0.53, other(90)) })).toBeUndefined();
  expect(haloOf({ rim: mixed(0.57, other(90)) })?.outline?.color).toEqual(RIM);
  // 52% white, the rest 44 or 47 from it: within 45 they are the band too
  expect(haloOf({ rim: mixed(0.52, other(44)) })?.outline?.color).toEqual(RIM);
  expect(haloOf({ rim: mixed(0.52, other(47)) })).toBeUndefined();
});

test("the rim is read from the three outermost layers of the mask", () => {
  // a halo of 6 layers: the first white, the rest red. Three layers read two thirds red; read to layer 2 only they split evenly, and read to
  // layer 6 the red would be six layers of the face's own halo
  const layers = (white: number) => (_x: number, _y: number, layer: number): Rgb => layer <= white ? RIM : [252, 100, 100];
  expect(haloOf({ halo: 6, rim: layers(1) })?.outline?.color).toEqual([252, 100, 100]);
  expect(haloOf({ halo: 5, rim: layers(2) })?.outline?.color).toEqual(RIM);
});

test("a halo needs a depth of 4 inside the mask", () => {
  // a rim 2 px wide round 1 px strokes: the mask is 5 px thick, depth 3.6 at its deepest; a rim of 3 px round 2 px strokes is 8
  expect(haloOf({ t: 1, halo: 2 })).toBeUndefined();
  expect(haloOf({ t: 2, halo: 3 })?.outline?.width).toBe(3);
});

test("the rim needs 20 samples", () => {
  // a 1 px dot in a 7 x 7 mask whose 24 outermost pixels are the surface but for `n` of the rim colour
  const dot = (n: number) => {
    const f = image(GREY);
    let k = 0;
    for (let y = 40; y < 47; y++) for (let x = 60; x < 67; x++) {
      const outer = x === 60 || x === 66 || y === 40 || y === 46;
      f.mask.m[y * W + x] = 1;
      if (x === 63 && y === 43) f.put(x, y, BLACK); else if (outer && k++ < n) f.put(x, y, RIM);
    }
    return measureStyle(f.px, W, f.mask, GREY, BLACK, 50);
  };
  expect(dot(19)).toBeUndefined();
  expect(dot(21)?.outline?.width).toBe(1);
});

test("the width of the halo is its layers nearer the rim colour than the face and the surface, from layers of 10 pixels", () => {
  // a 5 x 3 speck in the corner of its crop: its deepest layers hold fewer than 10 pixels and are not read (they would split the halo)
  const w = 38, h = 25, f = { px: new Uint8Array(w * h * 4), m: new Uint8Array(w * h) };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = Math.hypot(Math.max(33 - x, 0, x - 37), Math.max(20 - y, 0, y - 22));
    f.px.set([...(d === 0 ? BLACK : d <= 2 ? ([165, 215, 7] as Rgb) : GREY), 255], (y * w + x) * 4);
    if (d <= 2) f.m[y * w + x] = 1;
  }
  expect(measureStyle(f.px, w, { x: 0, y: 0, w, h, m: f.m }, GREY, BLACK, 50)?.outline?.width).toBe(1);
});

test("the glyph size is read from runs of at least 3 pixels: shorter runs are specks", () => {
  // "L"s 2 px thick in a 2 px halo, and speck pixels of the rim colour 2 or 3 px wide on rows of their own, mask and all
  const crop = (speckW: number, rows = 60, step = 2) => {
    const w = 160, h = 220, px = new Uint8Array(w * h * 4), m = new Uint8Array(w * h), stroke = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) px.set([...GREY, 255], i * 4);
    for (const left of [20, 60, 100]) for (let y = 10; y < 26; y++) for (let x = left; x < left + 12; x++) if (x < left + 2 || y >= 24) stroke[y * w + x] = 1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let near = 99;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < w && yy < h && stroke[yy * w + xx]) near = Math.min(near, Math.max(Math.abs(dx), Math.abs(dy)));
      }
      if (near <= 2) { px.set([...(stroke[y * w + x] ? BLACK : RIM), 255], (y * w + x) * 4); m[y * w + x] = 1; }
    }
    for (let k = 0; k < rows; k++) for (let q = 0; q < speckW; q++) { const i = (30 + k * step) * w + 140 + q; px.set([...RIM, 255], i * 4); m[i] = 1; }
    return measureStyle(px, w, { x: 0, y: 0, w, h, m }, GREY, BLACK, 50);
  };
  expect(crop(2)?.outline?.width).toBe(2); // 2 px runs are not counted: the letters' runs give the size
  expect(crop(3)).toBeUndefined(); // 3 px runs are: 60 rows of them put the 90th percentile on a speck
  expect(crop(3, 30, 1)?.outline?.width).toBe(2); // 30 rows of them leave the 90th percentile on the letters; the 81st would land on a speck
});

test("a halo wider than 35% of the glyph is art, not an outline", () => {
  // rims of 6 px round "E"s 20 or 22 tall: the size read is 16 or 18 (width 6 against 35% of it, 5.6 or 6.3)
  expect(haloOf({ size: 20, halo: 6, lefts: [30, 75, 120] })).toBeUndefined();
  expect(haloOf({ size: 22, halo: 6, lefts: [30, 75, 120] })?.outline?.width).toBe(6);
});
