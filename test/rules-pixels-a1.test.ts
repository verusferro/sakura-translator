import { expect, test } from "bun:test";
import { glyphMask, haloedGlyphs, inkOf, leavesExtremes, ringStats, type Box, type Rgb, type Traced } from "../src/pixels";

// One behaviour test per named number of pixels.ts (ring, ink, strong bar, face colour, pen, glyph trace, extremes, halo). Each pair
// of cases straddles the number: a mutant at -10% / +10% (or -1 / +1) makes one of them fail. The numbers are documented where they are defined.

const WHITE: Rgb = [255, 255, 255];
const page = (w: number, h: number, v: number | Rgb = 255) => {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) for (let c = 0; c < 4; c++) px[p * 4 + c] = c === 3 ? 255 : typeof v === "number" ? v : v[c]!;
  return px;
};
const put = (px: Uint8ClampedArray, w: number, x: number, y: number, v: number | Rgb) => { for (let c = 0; c < 3; c++) px[(y * w + x) * 4 + c] = typeof v === "number" ? v : v[c]!; };
const rect = (px: Uint8ClampedArray, w: number, x1: number, y1: number, x2: number, y2: number, v: number | Rgb) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) put(px, w, x, y, v); };

// ---- ringStats: the ring is 4 px wide and flat within 40 levels
test("the ring just outside the box is 4 px wide: a dark frame at 4 px breaks the surface, one at 5 px does not", () => {
  const w = 100, box: Box = { x1: 40, y1: 40, x2: 60, y2: 60 };
  const frame = (k: number) => {
    const px = page(w, w);
    for (let y = box.y1 - k; y < box.y2 + k; y++) for (let x = box.x1 - k; x < box.x2 + k; x++) if (Math.max(box.x1 - x - 1, x - box.x2, box.y1 - y - 1, y - box.y2) === k - 1) put(px, w, x, y, 0);
    return px;
  };
  expect(ringStats(frame(4), w, w, box).flat).toBeLessThan(1);
  expect(ringStats(frame(5), w, w, box).flat).toBe(1);
});

test("a ring pixel is flat within 40 levels of the median: a third of it 39 off is flat, 41 off is not", () => {
  const w = 100, box: Box = { x1: 40, y1: 40, x2: 60, y2: 60 };
  const off = (d: number) => {
    const px = page(w, w);
    for (let y = 36; y < 64; y++) for (let x = 36; x < 64; x++) if (!(x >= 40 && x < 60 && y >= 40 && y < 60) && (x + y * 7) % 10 < 3) put(px, w, x, y, [255 - d, 255, 255]);
    return px;
  };
  expect(ringStats(off(39), w, w, box).flat).toBe(1);
  expect(ringStats(off(41), w, w, box).flat).toBeLessThan(0.8);
});

// ---- the strong bar of inkOf: 40% of the 90th-percentile ink distance
// 1000 ink pixels, `dark` of them near-black, the rest `grey`: the commonest strong colour is the grey unless the bar rises over it.
const ink = (dark: number, grey: number) => {
  const w = 100, h = 10, px = page(w, h);
  for (let p = 0; p < 1000; p++) put(px, w, p % 100, (p / 100) | 0, p < dark ? 0 : grey);
  return inkOf(px, w, h, { x1: 0, y1: 0, x2: 100, y2: 10 }, WHITE)!;
};
test("the strong bar sits at the 90th percentile: 9% black outline leaves the grey lettering strong, 11% makes it glow", () => {
  expect(ink(90, 170)[0]).toBe(170);
  expect(ink(110, 170)[0]).toBe(0);
});
test("the strong bar is 40% of that percentile: grey 300 from the surface is glow under a black outline, 321 is lettering", () => {
  expect(ink(110, 155)[0]).toBe(0); // L1 distance 300 < 0.4 * 765 = 306
  expect(ink(110, 148)[0]).toBe(148); // 321 >= 306
});

// ---- faceColor, through glyphMask: strokes of nested layers [colour, width] left to right, six strokes 60 rows tall
const W = 520, H = 90;
const layered = (bg: number | Rgb, layers: [number | Rgb, number][], rows = 60, gap = 30) => {
  const px = page(W, H, bg), total = layers.reduce((s, l) => s + l[1], 0);
  for (let s = 0; s < 6; s++) {
    let x = 20 + s * (total + gap);
    for (const [v, wd] of layers) { rect(px, W, x, 15, x + wd, 15 + rows, v); x += wd; }
  }
  return glyphMask(px, W, H, { x1: 10, y1: 8, x2: 510, y2: 90 - 8 }, typeof bg === "number" ? [bg, bg, bg] : bg);
};
test("a second colour is the face only when it lies 2 px deeper than the commonest: black inside a 2 px white halo is not, inside a 3 px one it is", () => {
  expect(layered(128, [[255, 2], [0, 2], [255, 2]])!.base).toEqual([255, 255, 255]);
  expect(layered(128, [[255, 3], [0, 4], [255, 3]])!.base).toEqual([0, 0, 0]);
});
test("a second colour is the face only when it holds 8% of the ink: 8.3% of it is, 7.7% is not", () => {
  expect(layered(128, [[255, 11], [0, 2], [255, 11]])!.base).toEqual([0, 0, 0]);
  expect(layered(128, [[255, 12], [0, 2], [255, 12]])!.base).toEqual([255, 255, 255]);
});
test("two colours 147 apart are one colour with noise, 153 apart are two", () => {
  const bg: Rgb = [128, 128, 128], halo: Rgb = [193, 68, 128]; // +5 over the surface in sum, 128 from it
  expect(layered(bg, [[halo, 4], [[86, 28, 128], 2], [halo, 4]])!.base).toEqual(halo); // 147 away from the halo, below the surface in sum
  expect(layered(bg, [[halo, 4], [[80, 28, 128], 2], [halo, 4]])!.base).toEqual([80, 28, 128]); // 153
});
test("a second colour thicker than 6 px is a patch of art, not a halo's stroke: 12 px wide is thin, 14 px is thick", () => {
  expect(layered(128, [[255, 14], [0, 12], [255, 14]])!.base).toEqual([0, 0, 0]);
  expect(layered(128, [[255, 16], [0, 14], [255, 16]])!.base).toEqual([255, 255, 255]);
});
test("a second colour thicker than 6 px: the deep share limit is 10% of its pixels (9.6% is thin, 10.4% is thick)", () => {
  expect(layered(128, [[255, 16], [0, 14], [255, 16]], 40)!.base).toEqual([0, 0, 0]);
  expect(layered(128, [[255, 16], [0, 14], [255, 16]], 48)!.base).toEqual([255, 255, 255]);
});

// ---- the pen: thin strokes of a common colour with a few pixels further along the surface -> common axis
const PW = 120, PH = 60;
/** Six 3 px strokes: an edge column half way to the surface and two of `common` (grey), with `k` pen pixels in the middle one. */
const strokes = (common: number, pen: Rgb, k: number, rows = 40) => {
  const px = page(PW, PH), edge = Math.round((255 + common) / 2);
  for (let s = 0; s < 6; s++) {
    const x0 = 10 + s * 15;
    for (let y = 10; y < 10 + rows; y++) { put(px, PW, x0, y, edge); put(px, PW, x0 + 1, y, common); put(px, PW, x0 + 2, y, common); }
    for (let r = 0; r < k; r++) put(px, PW, x0 + 1, 12 + r, pen);
  }
  return glyphMask(px, PW, PH, { x1: 5, y1: 5, x2: 105, y2: 55 }, WHITE)!.ink;
};
test("the pen replaces the commonest colour only when it is 150 levels away: 141 keeps the common grey, 159 takes the pen", () => {
  expect(strokes(100, [53, 53, 53], 12)).toEqual([100, 100, 100]);
  expect(strokes(100, [47, 47, 47], 12)).toEqual([47, 47, 47]);
});
test("the pen must lie 1.25 beyond the commonest colour: t 1.246 keeps it, 1.255 takes the pen", () => {
  expect(strokes(52, [2, 2, 2], 12)).toEqual([52, 52, 52]); // 150 apart, t = 253 / 203
  expect(strokes(52, [0, 0, 0], 12)).toEqual([0, 0, 0]); // 156 apart, t = 255 / 203
});
// the ramp: seven px strokes of grey `common`, a lighter centre column (a highlight) at t = `tL` along the axis, k pen pixels at t 1.45
const fill = (tL: number, k: number, rows = 20) => {
  const px = page(140, 60), common = 100, light = Math.round(255 + tL * (common - 255)), pen = Math.round(255 + 1.45 * (common - 255));
  for (let s = 0; s < 6; s++) {
    const x0 = 10 + s * 20;
    for (let y = 10; y < 10 + rows; y++) for (let c = 0; c < 7; c++) put(px, 140, x0 + c, y, c === 3 ? light : common);
    for (let r = 0; r < k; r++) put(px, 140, x0 + 2, 12 + r, pen);
  }
  return glyphMask(px, 140, 60, { x1: 5, y1: 5, x2: 125, y2: 55 }, WHITE)!.ink[0];
};
test("the pen ramp starts half way along the axis: a highlight at t 0.46 stays out of it, one at 0.54 joins and dilutes the pen", () => {
  expect(fill(0.46, 2)).toBe(30); // 12 pen pixels are the whole 5% end of 240 ramp pixels
  expect(fill(0.54, 2)).toBe(100); // the highlight joins the ramp, the end grows to 36 pixels and its median is the common grey
});
test("the pen ramp lies within 40 levels of the axis: a pen 38 off it is on the ramp, 42 off is not", () => {
  const off = (a: number) => strokes(100, [30 + a, 30 - a, 30], 12);
  expect(off(27)).toEqual([57, 3, 30]);
  expect(off(30)).toEqual([100, 100, 100]);
});
test("the pen's end is the deepest 5% of the ramp: 6 pen pixels of 216 are its median at 5%, not at 5.5%, and not of 240 at 4.5%", () => {
  // the ramp is the deep column of every stroke (6 x rows pixels): the end holds ceil(0.05 * 216) = 11, so its median is the 6th pixel, a pen pixel; 12 at 5.5%
  expect(strokes(100, [30, 30, 30], 1, 36)).toEqual([30, 30, 30]);
  // 240 pixels: 12 at 5% (the 7th is the common grey), 11 at 4.5% (the 6th is a pen pixel)
  expect(strokes(100, [30, 30, 30], 1, 40)).toEqual([100, 100, 100]);
});

// the pen needs 3 pixels: a 7-pixel speck whose deepest pixel would be taken as the pen when the minimum is 4 pixels
const speck = (cells: [number, number, number][]) => {
  const w = 60, h = 40, px = page(w, h);
  for (const [x, y, v] of cells) put(px, w, x, y, v);
  return glyphMask(px, w, h, { x1: 15, y1: 10, x2: 45, y2: 30 }, WHITE)!.ink[0];
};
test("the pen needs 3 pixels at the end of the ramp: a 7-pixel speck keeps its pen, a 3-pixel one its commonest colour", () => {
  expect(speck([[25, 18, 117], [26, 18, 177], [26, 19, 171], [27, 19, 192], [27, 20, 35], [28, 20, 33], [28, 21, 96]])).toBe(35);
  expect(speck([[25, 18, 92], [26, 18, 179], [27, 18, 164]])).toBe(179);
});

// ---- glyphMask
const box: Box = { x1: 40, y1: 40, x2: 80, y2: 70 };
const scene = (draw: (px: Uint8ClampedArray, w: number) => void, w = 140, h = 110, b: Box = box) => {
  const px = page(w, h);
  draw(px, w);
  return glyphMask(px, w, h, b, WHITE);
};
const hasInk = (g: Traced | null, x: number, y: number) => !!g && g.mask.m[(y - g.mask.y) * g.mask.w + x - g.mask.x] === 1;

test("the glyph trace reaches 24 px beyond the box: a bar to 3 px short of that edge is lettering, one touching it is an outline", () => {
  const bar = (end: number) => (px: Uint8ClampedArray, w: number) => { rect(px, w, 50, 50, 60, 60, 0); rect(px, w, 60, 54, end + 1, 56, 0); };
  expect(hasInk(scene(bar(102)), 102, 54)).toBe(true); // outer edge of the margin is column 103
  expect(hasInk(scene(bar(103)), 103, 54)).toBe(false);
  expect(hasInk(scene(bar(103)), 55, 55)).toBe(false);
});

test("with `split`, lettering joined to the outline by a line 2 px thick is traced, by one 3 px thick it is the outline's; without it both are dropped", () => {
  // a 10 px block of lettering in the box and a line from it to the margin's edge (the ghost of a panel edge across a balloon): a 3×3 opening takes the 2 px line away, not the 3 px one
  const link = (thick: number, split: boolean) => {
    const w = 140, h = 110, px = page(w, h);
    rect(px, w, 50, 50, 60, 60, 0); rect(px, w, 60, 54, 140, 54 + thick, 0);
    return glyphMask(px, w, h, box, WHITE, [], undefined, undefined, false, split);
  };
  expect(hasInk(link(2, true), 55, 55)).toBe(true);
  expect(hasInk(link(3, true), 55, 55)).toBe(false);
  expect(hasInk(link(2, false), 55, 55)).toBe(false);
  expect(hasInk(link(2, true), 100, 54)).toBe(false); // the line itself is no lettering
});

test("a fragment of the second pass lies at most 4 px outside the box: 4 px out is kept, 5 px is dropped", () => {
  // black lettering inside the box; a black bar from inside the box out of it over a grey band that runs to the margin's edge, so the first pass drops bar and band together
  const art = (out: number) => (px: Uint8ClampedArray, w: number) => { rect(px, w, 50, 45, 60, 65, 0); rect(px, w, 82, 0, 140, 110, 128); rect(px, w, 70, 54, 80 + out, 56, 0); };
  expect(hasInk(scene(art(4)), 83, 54)).toBe(true);
  expect(hasInk(scene(art(5)), 84, 54)).toBe(false);
});

test("a dot or accent is at most 10 px wide and tall: 10 px goes with the glyphs, 11 px does not", () => {
  const dot = (s: number) => (px: Uint8ClampedArray, w: number) => { rect(px, w, 62, 45, 78, 65, 0); rect(px, w, 88, 50, 88 + s, 50 + s, 0); };
  expect(hasInk(scene(dot(10)), 93, 55)).toBe(true);
  expect(hasInk(scene(dot(11)), 93, 55)).toBe(false);
});
test("a dot or accent is at most 2.5 times longer than wide: 10 x 4 goes with the glyphs, 8 x 3 does not", () => {
  const dot = (cw: number, ch: number) => (px: Uint8ClampedArray, w: number) => { rect(px, w, 62, 45, 78, 65, 0); rect(px, w, 88, 50, 88 + cw, 50 + ch, 0); };
  expect(hasInk(scene(dot(10, 4)), 93, 51)).toBe(true);
  expect(hasInk(scene(dot(8, 3)), 92, 51)).toBe(false);
});
test("a dot or accent fills 40% of its box: 40 ink pixels in a 10 x 10 box go with the glyphs, 39 do not", () => {
  // the frame of a 10 x 10 box is 36 pixels; the rest are inside it
  const dot = (n: number) => (px: Uint8ClampedArray, w: number) => {
    rect(px, w, 62, 45, 78, 65, 0);
    for (let i = 0; i < 10; i++) { put(px, w, 88 + i, 50, 0); put(px, w, 88 + i, 59, 0); put(px, w, 88, 50 + i, 0); put(px, w, 97, 50 + i, 0); }
    for (let i = 0; i < n - 36; i++) put(px, w, 90 + (i % 5), 52 + ((i / 5) | 0) * 2, 0);
  };
  expect(hasInk(scene(dot(40)), 88, 55)).toBe(true);
  expect(hasInk(scene(dot(39)), 88, 55)).toBe(false);
});
test("a dot or accent belongs to the glyphs within 12 px: 12 px off the glyphs' extent goes with them, 13 px does not", () => {
  const dot = (gap: number) => (px: Uint8ClampedArray, w: number) => { rect(px, w, 62, 45, 78, 65, 0); rect(px, w, 77 + gap, 50, 77 + gap + 5, 55, 0); };
  expect(hasInk(scene(dot(12)), 90, 52)).toBe(true);
  expect(hasInk(scene(dot(13)), 91, 52)).toBe(false);
});

test("a box that is mostly strong ink is no lettering on this surface: 48% black traces, 52% does not", () => {
  const block = (area: number) => (px: Uint8ClampedArray, w: number) => rect(px, w, 45, 42, 45 + area / 20, 62, 0);
  const b: Box = { x1: 45, y1: 42, x2: 95, y2: 62 }; // 1000 px
  expect(glyphMask(((): Uint8ClampedArray => { const px = page(140, 110); block(480)(px, 140); return px; })(), 140, 110, b, WHITE)).not.toBeNull();
  expect(glyphMask(((): Uint8ClampedArray => { const px = page(140, 110); block(520)(px, 140); return px; })(), 140, 110, b, WHITE)).toBeNull();
});
test("a box that is mostly strong ink: the strong bar is 40% of the strongest ink (grey 300 from the surface is weak, 321 strong)", () => {
  const two = (grey: number) => {
    const px = page(140, 110), b: Box = { x1: 45, y1: 42, x2: 95, y2: 62 };
    rect(px, 140, 45, 42, 60, 62, 0); // 30% black
    rect(px, 140, 60, 42, 75, 62, grey); // 30% grey
    return glyphMask(px, 140, 110, b, WHITE);
  };
  expect(two(155)).not.toBeNull(); // 30% strong
  expect(two(148)).toBeNull(); // 60% strong
});
test("ink barely unlike the surface is not lettering: a face 117 from the surface is dropped, 123 is traced", () => {
  const face = (g: number) => scene((px, w) => rect(px, w, 50, 45, 70, 65, g));
  expect(face(216)).toBeNull();
  expect(face(214)).not.toBeNull();
});
test("the pale ink the gate drops is still traced when the caller asks for it: a face 117 from the surface", () => {
  const px = page(140, 110);
  rect(px, 140, 50, 45, 70, 65, 216);
  expect(glyphMask(px, 140, 110, box, WHITE)).toBeNull();
  expect(glyphMask(px, 140, 110, box, WHITE, [], 60, 24, true)).not.toBeNull();
});

// ---- leavesExtremes: specks darker than the ink by 60 luma that the trace did not take
const traced = (w: number, h: number, b: Box) => {
  const px = page(w, h);
  rect(px, w, b.x1 + 5, b.y1 + 5, b.x1 + 9, b.y1 + 25, 110);
  const g = glyphMask(px, w, h, b, WHITE)!;
  return { px, g };
};
test("a trace leaves extremes from 24 specks in a small box: 23 do not, 24 do", () => {
  const w = 80, h = 80, b: Box = { x1: 20, y1: 20, x2: 50, y2: 50 }; // 900 px: 2% = 18
  const { px, g } = traced(w, h, b);
  for (let i = 0; i < 23; i++) put(px, w, 34 + (i % 8) * 2, 25 + ((i / 8) | 0) * 4, 0);
  expect(leavesExtremes(px, w, h, b, g, WHITE, [])).toBe(false);
  put(px, w, 46, 45, 0);
  expect(leavesExtremes(px, w, h, b, g, WHITE, [])).toBe(true);
});
test("a trace leaves extremes from 2% of a large box: 199 specks of 10000 px do not, 200 do", () => {
  const w = 160, h = 160, b: Box = { x1: 30, y1: 30, x2: 130, y2: 130 };
  const { px, g } = traced(w, h, b);
  let n = 0;
  for (let y = 40; y < 128 && n < 199; y += 2) for (let x = 50; x < 128 && n < 199; x += 2) { put(px, w, x, y, 0); n++; }
  expect(leavesExtremes(px, w, h, b, g, WHITE, [])).toBe(false);
  put(px, w, 127, 127, 0);
  expect(leavesExtremes(px, w, h, b, g, WHITE, [])).toBe(true);
});

// ---- haloedGlyphs: black strokes in a white halo wider than the box is tall, on light art (the first trace is dropped as an outline)
type HaloScene = { px: Uint8ClampedArray; w: number; h: number; b: Box };
const haloScene = (bw: number, sw = 3, hw = 5, n = 6, sh = 50): HaloScene => {
  const w = bw + 120, h = 60 + sh + 30, px = page(w, h, 200);
  for (let s = 0; s < n; s++) {
    const x0 = 60 + s * 30;
    rect(px, w, x0 - hw, 50, x0 + sw + hw, 70 + sh, 255);
    rect(px, w, x0, 60, x0 + sw, 60 + sh, 0);
  }
  return { px, w, h, b: { x1: 40, y1: 54, x2: 40 + bw, y2: 66 + sh } };
};
const retrace = (s: HaloScene, ring: Rgb = [200, 200, 200]) => haloedGlyphs(s.px, s.w, s.h, s.b, ring, [], glyphMask(s.px, s.w, s.h, s.b, [200, 200, 200]));
test("the halo's tone is the median of the lightest 15% of the box: a white halo on 7.9% of it finds it, on 7.2% does not", () => {
  expect(retrace(haloScene(800))).not.toBeNull();
  expect(retrace(haloScene(880))).toBeNull();
});
test("the ring already is that tone within 20 levels: a ring 20 off the halo's white skips the retrace, 21 off runs it", () => {
  expect(retrace(haloScene(700), [255, 245, 245])).toBeNull();
  expect(retrace(haloScene(700), [255, 244, 245])).not.toBeNull();
});
test("the halo grows about two stroke widths: a 150 px tall 3 px stroke grows it 6 px, a 10 px stroke is capped at 8", () => {
  const left = (s: HaloScene) => {
    const m = retrace(s)!.mask;
    for (let x = 0; x < m.w; x++) for (let y = 0; y < m.h; y++) if (m.m[y * m.w + x]) return m.x + x;
    return -1;
  };
  expect(left(haloScene(700, 3, 12, 6, 150))).toBe(60 - 6);
  expect(left(haloScene(700, 10, 12))).toBe(60 - 8);
});
test("a dark background reaching the box edge is no halo: a tone covering 30.0% of the edge is the surround, 29.7% is still the halo", () => {
  // an 80 x 80 box on black ground with a white face; its edge is painted white except for the dark remainder, so the dark tone's share of the edge straddles HALO_BORDER
  const plate = (white: number) => {
    const w = 240, h = 200, px = page(w, h, 0), b: Box = { x1: 80, y1: 60, x2: 160, y2: 140 };
    rect(px, w, 100, 80, 140, 94, 255);
    const per: [number, number][] = [];
    for (let x = b.x1 + 1; x < b.x2 - 1; x++) { per.push([x, b.y1]); per.push([x, b.y2 - 1]); }
    for (let y = b.y1 + 1; y < b.y2 - 1; y++) { per.push([b.x1, y]); per.push([b.x2 - 1, y]); }
    for (const [x, y] of per.slice(0, white)) put(px, w, x, y, 255);
    return { px, w, h, b };
  };
  const high = plate(224), low = plate(225); // 96/320 = 0.300 dark, 95/320 = 0.2969 dark
  expect(haloedGlyphs(high.px, high.w, high.h, high.b, [40, 40, 40], [], null)).toBeNull();
  expect(haloedGlyphs(low.px, low.w, low.h, low.b, [40, 40, 40], [], null)).not.toBeNull();
});

// ---- INK: a pixel is ink from 60 levels (L1) off the surface
test("a pixel is lettering ink from 60 levels off the surface: a glow ring 57 off is left out of the trace, 63 off is traced", () => {
  const ring = (g: number) => scene((px, w) => { rect(px, w, 48, 43, 72, 67, g); rect(px, w, 50, 45, 70, 65, 0); });
  expect(hasInk(ring(236), 48, 55)).toBe(false); // 3 * (255 - 236) = 57
  expect(hasInk(ring(234), 48, 55)).toBe(true); // 63
});

// ---- degenerate input: the trace's array lengths are positive integers whatever the box (margin 24, integer boxes by contract)
test("a box off the page traces nothing, and a 1 px box at the page corner traces without an error", () => {
  const px = page(60, 40);
  expect(glyphMask(px, 60, 40, { x1: 70, y1: 10, x2: 90, y2: 20 }, WHITE)).toBeNull();
  expect(glyphMask(px, 60, 40, { x1: -5, y1: -5, x2: 1, y2: 1 }, WHITE)).toBeNull();
  rect(px, 60, 0, 0, 3, 3, 0);
  expect(() => glyphMask(px, 60, 40, { x1: 0, y1: 0, x2: 1, y2: 1 }, WHITE)).not.toThrow();
});
