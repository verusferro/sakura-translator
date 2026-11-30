// One behaviour test per cut-off of the erase slice P7EraseB (src/pixels.ts: rubyInk, flat and smooth surface evidence, maskRing,
// flatCaption, growBlock). Each straddles its cut-off: the value one step inside passes, the value one step outside does not, so a
// constant moved by 10% (or by one) or a rule switched off fails the test. The doc of every constant names its test.
import { expect, test } from "bun:test";
import { drawings, flatCaption, growBlock, growGlyphs, maskRing, rubyInk, smoothSurface, type Box, type Mask } from "../src/pixels";

type Px = Uint8ClampedArray;
type C = number | [number, number, number];
const page = (w: number, h: number, v = 255): Px => { const px = new Uint8ClampedArray(w * h * 4).fill(v); for (let p = 3; p < px.length; p += 4) px[p] = 255; return px; };
const set = (px: Px, w: number, x: number, y: number, c: C) => { for (let k = 0; k < 3; k++) px[(y * w + x) * 4 + k] = typeof c === "number" ? c : c[k]!; };
const rect = (px: Px, w: number, x1: number, y1: number, x2: number, y2: number, c: C) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) set(px, w, x, y, c); };
/** `ignore` boxes (row runs) hiding every pixel of a w×h page except those `keep` accepts. */
const hideExcept = (w: number, h: number, keep: (x: number, y: number) => boolean): Box[] => {
  const boxes: Box[] = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (keep(x, y)) continue;
    const last = boxes[boxes.length - 1];
    if (last && last.y1 === y && last.x2 === x) last.x2++; else boxes.push({ x1: x, y1: y, x2: x + 1, y2: y + 1 });
  }
  return boxes;
};

// ---------------------------------------------------------------------------------------------------------------------------
// rubyInk: RUBY_HALO
// ---------------------------------------------------------------------------------------------------------------------------
test("ruby ink takes two pixels of the ringing beside its ink, not one and not three", () => {
  const w = 60, h = 40, px = page(w, h, 180), ruby: Box = { x1: 20, y1: 10, x2: 24, y2: 30 };
  rect(px, w, 20, 10, 24, 30, 0); // the pen, dark on a 180 surface
  rect(px, w, 24, 10, 29, 30, 255); // lighter ringing beside it, five columns wide
  const m = rubyInk(px, w, h, [ruby], [180, 180, 180], [0, 0, 0])!;
  const at = (x: number, y: number) => (x >= m.x && y >= m.y && x < m.x + m.w && y < m.y + m.h ? m.m[(y - m.y) * m.w + x - m.x]! : 0);
  expect([at(23, 20), at(24, 20), at(25, 20), at(26, 20), at(27, 20)]).toEqual([1, 1, 1, 0, 0]);
});

// ---------------------------------------------------------------------------------------------------------------------------
// flatSurface through maskRing: FLAT_EVIDENCE, SURFACE_P95, SURFACE_P99, MASK_RING
// ---------------------------------------------------------------------------------------------------------------------------
/** A 100×100 glyph mask at (20, 20) of a 140×140 page: the ring `maskRing` samples is 4 px wide round it. */
const square = (): Mask => { const m = new Uint8Array(120 * 120); for (let y = 10; y < 110; y++) for (let x = 10; x < 110; x++) m[y * 120 + x] = 1; return { x: 10, y: 10, w: 120, h: 120, m }; };
const BASE: [number, number, number] = [240, 240, 240];
const only = (px: Px, keep: (x: number, y: number) => boolean) => maskRing(px, 140, square(), hideExcept(140, 140, keep));

test("a constant surface needs 32 samples in two tiles: 32 are a surface, 31 are not, and 32 in one tile are not", () => {
  const px = page(140, 140, 240);
  const col = (x: number, y1: number, y2: number) => (a: number, b: number) => a === x && b >= y1 && b < y2;
  const two = (drop: number) => only(px, (x, y) => col(16, 30, 46)(x, y) || (col(16, 60, 76)(x, y) && !(y === 75 && drop > 0))); // tiles (0,0) and (0,1)
  expect(two(0)).toEqual(BASE);
  expect(two(1)).toBeNull();
  expect(only(px, (x, y) => (x === 16 || x === 17) && y >= 22 && y < 38)).toBeNull(); // 32 samples, all in one tile
});

test("a tile of three samples says nothing, a tile of four vetoes", () => {
  const px = page(140, 140, 240);
  const corner = (n: number) => { // the lower-right tile holds only n black samples, every other ring pixel is paper
    const black = [[120, 123], [121, 123], [122, 123], [123, 123]].slice(0, n);
    for (const [x, y] of black) set(px, 140, x!, y!, 0);
    return only(px, (x, y) => !(x >= 87 && y >= 87) || black.some(([bx, by]) => bx === x && by === y));
  };
  expect(corner(3)).toEqual(BASE);
  expect(corner(4)).toBeNull();
});

test("a constant surface tolerates a 6% tail at ΔE 2.4 and not at 2.6 (p95), a 2% tail at 4.7 and not at 5.3 (p99)", () => {
  const tail = (mod: number, c: [number, number, number]) => { const px = page(140, 140, 240); for (let y = 0; y < 140; y++) for (let x = 0; x < 140; x++) if ((x * 7 + y * 13) % mod === 0) set(px, 140, x, y, c); return maskRing(px, 140, square()); };
  expect(tail(16, [234, 239, 242])).toEqual(BASE); // ΔE76 2.40 from the median
  expect(tail(16, [244, 237, 236])).toBeNull(); // 2.60
  expect(tail(50, [240, 250, 253])).toEqual(BASE); // 4.70
  expect(tail(50, [226, 240, 244])).toBeNull(); // 5.30
});

test("a tile whose median is 2.4 off the surface passes, 2.6 off is rejected, though 2% of the samples are no tail", () => {
  const patch = (c: [number, number, number]) => { // the upper-left tile is only a 4×10 patch of colour c, everything else is paper
    const px = page(140, 140, 240);
    rect(px, 140, 16, 22, 20, 32, c);
    return only(px, (x, y) => !(x < 53 && y < 53) || (x >= 16 && x < 20 && y >= 22 && y < 32));
  };
  expect(patch([234, 239, 242])).toEqual(BASE);
  expect(patch([244, 237, 236])).toBeNull();
});

test("the ring is four pixels wide: a streak four away is sampled, one five away is not", () => {
  const streak = (d: number) => { const px = page(140, 140, 240); for (const y of [20 - d, 119 + d]) rect(px, 140, 20, y, 120, y + 1, 150); return maskRing(px, 140, square()); };
  expect(streak(4)).toBeNull(); // rows 16 and 123: 2 × 100 of the ~1700 ring samples
  expect(streak(5)).toEqual(BASE);
});

// ---------------------------------------------------------------------------------------------------------------------------
// smoothSurface: SMOOTH_PLANE
// ---------------------------------------------------------------------------------------------------------------------------
/** A 60×60 mask at (10, 10) of an 80×80 page holding a 20×20 glyph in its middle (local 20..39). */
const glyph = (): Mask => { const m = new Uint8Array(60 * 60); for (let y = 20; y < 40; y++) for (let x = 20; x < 40; x++) m[y * 60 + x] = 1; return { x: 10, y: 10, w: 60, h: 60, m }; };
/** Ring patches by mask-local rectangle [x1, y1, x2, y2): the only pixels of the ring that are samples. */
const patches = (px: Px, rects: number[][], skip: [number, number][] = []) => smoothSurface(px, 80, glyph(), hideExcept(80, 80, (x, y) => {
  const lx = x - 10, ly = y - 10;
  return rects.some(([a, b, c, d]) => lx >= a! && lx < c! && ly >= b! && ly < d!) && !skip.some(([sx, sy]) => sx === lx && sy === ly);
}));
/** One patch of the ring in each corner tile, `wx` × `hy` px, each touching the seed band 4 px from the glyph (local 16 and 43). */
const CORNERS = (wx: number, hy: number) => [[17 - wx, 19 - hy, 17, 19], [43, 19 - hy, 43 + wx, 19], [17 - wx, 41, 17, 41 + hy], [43, 41, 43 + wx, 41 + hy]];

test("a smooth surface stops at near-black lines (RGB sum under 150) and samples lines above it", () => {
  const line = (v: number) => { const px = page(80, 80, 240); rect(px, 80, 54, 21, 56, 59, v); return smoothSurface(px, 80, glyph(), []); };
  expect(line(46)).not.toBeNull(); // sum 138: a wall, the ring on this side of it is clean paper
  expect(line(54)).toBeNull(); // sum 162: not a wall, the line is a sample and the plane cannot follow it
});

test("a smooth surface needs 64 training and 64 held-out pixels", () => {
  const px = page(80, 80, 240);
  const four = CORNERS(4, 8); // 4×8 = 32 pixels each: 16 + 16 per patch
  expect(patches(px, four)).not.toBeNull();
  expect(patches(px, four, [[14, 11]])).toBeNull(); // one training pixel less (odd x + y)
  expect(patches(px, four, [[13, 11]])).toBeNull(); // one held-out pixel less (even x + y)
});

test("a held-out tile counts from 8 pixels and the plane needs four tiles", () => {
  const px = page(80, 80, 240);
  const big = CORNERS(6, 8); // 6×8 = 48 pixels per patch
  expect(patches(px, big)).not.toBeNull();
  expect(patches(px, big.slice(0, 3))).toBeNull(); // three tiles
  const bad = (n: number) => { const p = page(80, 80, 240); rect(p, 80, 34, 25, 34 + n, 27, 200); return patches(p, [...big, [24, 15, 24 + n, 17]]); }; // a fifth tile, art, with n held-out pixels
  expect(bad(7)).not.toBeNull(); // 7: too few to judge
  expect(bad(8)).toBeNull(); // 8: judged, and rejected
});

test("a plane is refused when the 3 px beside the mask are another colour (median 20 ΔE76 off the plane), kept when a minority is", () => {
  // the 3 px round the glyph (page 30..49) are `g`; `side`: only the 3 columns left of it, the rest paper
  const beside = (g: number, side = false) => {
    const px = page(80, 80, 240);
    for (let y = 27; y < 53; y++) for (let x = 27; x < (side ? 30 : 53); x++) if (side || x < 30 || x >= 50 || y < 30 || y >= 50) set(px, 80, x, y, g);
    return smoothSurface(px, 80, glyph(), []);
  };
  expect(beside(185)).not.toBeNull(); // ΔE76 19.65 off the 240 paper
  expect(beside(183)).toBeNull(); // 20.38
  expect(beside(189)).not.toBeNull(); // 18.19: a cut-off of 18 would refuse it
  expect(beside(179)).toBeNull(); // 21.85: a cut-off of 22 would keep it
  expect(beside(0, true)).not.toBeNull(); // a bubble outline along one side (a quarter of the ring), black: the median is still paper
});

test("white lettering on a dark hatched strip as wide as the mask gets no white plane from the paper beyond the strip", () => {
  const w = 100, h = 140, px = page(w, h, 255);
  for (let y = 0; y < h; y++) for (let x = 30; x < 70; x++) set(px, w, x, y, (x + y) % 8 < 2 ? 110 : 25); // near-black strip with light diagonal lines (wall and sample)
  const m = new Uint8Array(64 * 100);
  for (const y0 of [10, 42, 74]) for (let y = y0; y < y0 + 20; y++) for (let x = 10; x < 54; x++) m[y * 64 + x] = 1; // three bars across it (page x 28..72), the lettering and its outline
  // the only samples the fit may take are the margin beyond the strip: a white plane over the strip
  expect(smoothSurface(px, w, { x: 18, y: 30, w: 64, h: 100, m }, [])).toBeNull();
});

// ---------------------------------------------------------------------------------------------------------------------------
// flatCaption: CAPTION_SEARCH
// ---------------------------------------------------------------------------------------------------------------------------
/** Gray caption rectangle on white, lettering (three black bars) in `text`; `padX` / `padY` of caption on each side of the text box. */
const caption = (text: Box, padX: number, padY: number) => {
  const w = text.x2 + padX + 80, h = text.y2 + padY + 80, px = page(w, h, 255);
  rect(px, w, text.x1 - padX, text.y1 - padY, text.x2 + padX, text.y2 + padY, 185);
  const bar = (text.x2 - text.x1) / 4;
  for (let i = 0; i < 3; i++) rect(px, w, Math.round(text.x1 + bar * (i + 0.5)), text.y1, Math.round(text.x1 + bar * (i + 0.5)) + 5, text.y2, 0);
  return flatCaption(px, w, h, text);
};

test("a caption box is found when it ends within 64 px (+24 of the flood's crop) of a small text, not beyond", () => {
  const text = { x1: 300, y1: 200, x2: 340, y2: 220 };
  expect(caption(text, 84, 84)).not.toBeNull();
  expect(caption(text, 92, 92)).toBeNull();
});

test("a caption box is found when it ends within half the text's own width (+24) of a wide text, not beyond", () => {
  const text = { x1: 300, y1: 200, x2: 600, y2: 220 };
  expect(caption(text, 170, 60)).not.toBeNull(); // 150 + 24 = 174
  expect(caption(text, 180, 60)).toBeNull();
});

// ---------------------------------------------------------------------------------------------------------------------------
// growBlock: GROW
// ---------------------------------------------------------------------------------------------------------------------------
const W = 460, H = 300;
/** A line of dashed lettering (1 px ink in 3: the box median stays paper) from x = xa to xb over rows [y1, y2). */
const dashes = (px: Px, y1: number, y2: number, xa = 100, xb = 300) => { for (let y = y1; y < y2; y++) for (let x = xa; x < xb; x++) if (x % 3 === 0) set(px, W, x, y, 0); };
const BLOCK: Box = { x1: 100, y1: 100, x2: 300, y2: 110 }; // the first line, 10 rows: its glyph line height is 10

test("a block grows over a gap of 1.2 line heights (12 rows of 10) and not over 13", () => {
  for (const [gap, grows] of [[12, true], [13, false]] as const) {
    const px = page(W, H);
    dashes(px, 100, 110);
    dashes(px, 110 + gap, 120 + gap);
    expect(growBlock(px, W, H, BLOCK).y2).toBe(grows ? 120 + gap : 110);
  }
});

test("a block takes a band of 1.6 line heights (16 rows of 10) as a line and not 17 as art", () => {
  for (const [rows, grows] of [[16, true], [17, false]] as const) {
    const px = page(W, H);
    dashes(px, 100, 110);
    dashes(px, 115, 115 + rows);
    expect(growBlock(px, W, H, BLOCK).y2).toBe(grows ? 115 + rows : 110);
  }
});

test("a band inked over 90% of the scanned width is a border and stops the growth; 89.6% is a line", () => {
  for (const [ink, grows] of [[216, false], [215, true]] as const) { // the scan covers the box ±10%: 80..320, 240 px
    const px = page(W, H);
    dashes(px, 100, 110);
    rect(px, W, 90, 115, 90 + ink, 125, 0);
    expect(growBlock(px, W, H, BLOCK).y2).toBe(grows ? 125 : 110);
  }
});

test("a block widens over the lettering within 10% of its box on either side, no further", () => {
  const px = page(W, H);
  dashes(px, 100, 110, 40, 360);
  dashes(px, 115, 125, 40, 360);
  const g = growBlock(px, W, H, BLOCK);
  expect([g.x1, g.x2, g.y1, g.y2]).toEqual([81, 319, 100, 125]);
});

test("widening skips a column inked on 23 of 25 rows (92%, a border) and takes one inked on 22 (88%)", () => {
  const px = page(W, H);
  dashes(px, 100, 110);
  dashes(px, 115, 125);
  rect(px, W, 85, 100, 86, 122, 0); // 22 of the 25 rows
  rect(px, W, 315, 100, 316, 123, 0); // 23 of the 25 rows
  const g = growBlock(px, W, H, BLOCK);
  expect([g.x1, g.x2]).toEqual([85, 300]);
});

test("a box on a gradient is not grown: its ring is no paper to measure ink against; the same box on paper still grows", () => {
  const w = 500, h = 400, box: Box = { x1: 100, y1: 100, x2: 300, y2: 200 };
  const lettered = (ramp: number) => {
    const px = page(w, h);
    for (let y = 0; y < h; y++) rect(px, w, 0, y, w, y + 1, [40 + ramp * y, 30 + ramp * y, 20 + ramp * y].map((v) => Math.min(255, v)) as [number, number, number]);
    for (let y = 100; y < 110; y++) for (let x = 100; x < 300; x += 3) set(px, w, x, y, 0); // a line of lettering at the top of the box
    for (let y = 205; y < 215; y++) for (let x = 100; x < 300; x += 3) set(px, w, x, y, 0); // a second line of its block below
    return growBlock(px, w, h, box);
  };
  expect(lettered(2)).toEqual(box); // a blurred ramp: 2 levels a row, the ring is 13% flat
  expect(lettered(0).y2).toBe(215); // flat paper: the second line is taken
});

/** A 300×200 white caption box on a black page whose 20 px black frame sits (top, bottom, left, right) px inside the box edge. */
const framed = (top: number, bottom: number, left: number, right: number) => {
  const w = 600, h = 400, px = page(w, h, 0), box: Box = { x1: 100, y1: 100, x2: 400, y2: 300 };
  rect(px, w, 100, 100, 400, 300, 255);
  rect(px, w, 100 + left, 100 + top, 400 - right, 300 - bottom, 0);
  rect(px, w, 100 + left + 20, 100 + top + 20, 400 - right - 20, 300 - bottom - 20, 255);
  return growBlock(px, w, h, box);
};
const WHOLE = { x1: 100, y1: 100, x2: 400, y2: 300 };

test("a whole caption box gives back its glyphs when its paper lines the inside of the edge: 6 px band, 50% of it", () => {
  // paper share of the 6 px band: 47.3% (frame insets 0,4,4,4) is no caption, 54.0% (0,4,4,6) is; 5 px and 7 px bands judge them the other way
  expect(framed(0, 4, 4, 4)).toEqual(WHOLE);
  expect(framed(0, 4, 4, 6)).not.toEqual(WHOLE);
});

test("a caption's glyph columns exclude a column inked on 180 of 200 rows (90%, a border) and include one inked on 179", () => {
  const w = 600, h = 400, px = page(w, h, 0), box: Box = { x1: 100, y1: 100, x2: 400, y2: 300 };
  rect(px, w, 100, 100, 400, 300, 255);
  rect(px, w, 120, 110, 123, 289, 0); // 179 rows: a glyph
  rect(px, w, 370, 110, 373, 290, 0); // 180 rows: a border
  rect(px, w, 240, 150, 260, 250, 0); // lettering in the middle
  const g = growBlock(px, w, h, box);
  expect([g.x1, g.x2]).toEqual([120, 260]);
});

// ---------------------------------------------------------------------------------------------------------------------------
// drawings: DRAWING_SIDE, LETTERING_SHARE, DRAWING_REACH
// ---------------------------------------------------------------------------------------------------------------------------
/** A 200 × 120 flat balloon interior: four 8 × 24 px glyphs in the lettering box (typical lettering size 24), plus `art` painted on it. */
const balloon = (art: (px: Px, w: number) => void, extra: Box[] = []) => {
  const w = 200, h = 120, px = page(w, h);
  for (const x of [20, 60, 100, 140]) rect(px, w, x, 5, x + 8, 29, 0);
  art(px, w);
  const room: Box = { x1: 0, y1: 0, x2: w, y2: h }, mask: Mask = { x: 0, y: 0, w, h, m: new Uint8Array(w * h).fill(1) };
  return drawings(px, w, mask, [255, 255, 255], [{ x1: 10, y1: 0, x2: 190, y2: 35 }, ...extra], room);
};

test("a piece outside the lettering boxes with both sides 1.5 times the lettering's size is a drawing: 36 px of 24 is, 35 is not", () => {
  expect(balloon((px, w) => rect(px, w, 80, 60, 116, 96, 0))).toEqual([{ x1: 80, y1: 60, x2: 116, y2: 96 }]);
  expect(balloon((px, w) => rect(px, w, 80, 60, 115, 95, 0))).toEqual([]);
});

test("a piece is lettering when half of it lies in a lettering box: 20 of 40 columns is, 19 is a drawing", () => {
  const square = (px: Px, w: number) => rect(px, w, 100, 55, 140, 95, 0);
  expect(balloon(square, [{ x1: 0, y1: 50, x2: 120, y2: 100 }])).toEqual([]); // 50%
  expect(balloon(square, [{ x1: 0, y1: 50, x2: 119, y2: 100 }])).toEqual([{ x1: 100, y1: 55, x2: 140, y2: 95 }]); // 47.5%
});

test("a small mark goes with the drawing within half a lettering size (12 px of 24): 12 px away joins, 13 does not", () => {
  const near = (gap: number) => (px: Px, w: number) => { rect(px, w, 100, 55, 140, 95, 0); rect(px, w, 139 + gap, 70, 144 + gap, 75, 0); };
  expect(balloon(near(12))).toEqual([{ x1: 100, y1: 55, x2: 156, y2: 95 }]);
  expect(balloon(near(13))).toEqual([{ x1: 100, y1: 55, x2: 140, y2: 95 }]);
  expect(balloon((px, w) => rect(px, w, 150, 70, 155, 75, 0))).toEqual([]); // a mark alone is no drawing
});

test("marks chain onto a drawing (each within half a size of the one before), by the nearest pixels in both axes, and a far drawing stays its own", () => {
  expect(balloon((px, w) => { rect(px, w, 100, 55, 140, 95, 0); rect(px, w, 150, 70, 155, 75, 0); rect(px, w, 165, 70, 170, 75, 0); })).toEqual([{ x1: 100, y1: 55, x2: 170, y2: 95 }]);
  const corner = (dx: number) => (px: Px, w: number) => { rect(px, w, 100, 55, 140, 95, 0); rect(px, w, 139 + dx, 106, 144 + dx, 111, 0); }; // 12 px below the drawing's last row
  expect(balloon(corner(12))).toEqual([{ x1: 100, y1: 55, x2: 156, y2: 111 }]);
  expect(balloon(corner(13))).toEqual([{ x1: 100, y1: 55, x2: 140, y2: 95 }]);
  expect(balloon((px, w) => { rect(px, w, 100, 55, 140, 95, 0); rect(px, w, 160, 60, 196, 96, 0); })).toEqual([{ x1: 100, y1: 55, x2: 140, y2: 95 }, { x1: 160, y1: 60, x2: 196, y2: 96 }]);
});

test("ink outside the balloon's own box is not looked at", () => {
  const w = 200, h = 120, px = page(w, h);
  for (const x of [20, 60, 100, 140]) rect(px, w, x, 5, x + 8, 29, 0);
  rect(px, w, 80, 60, 120, 100, 0);
  const mask: Mask = { x: 0, y: 0, w, h, m: new Uint8Array(w * h).fill(1) };
  expect(drawings(px, w, mask, [255, 255, 255], [{ x1: 10, y1: 0, x2: 190, y2: 35 }], { x1: 0, y1: 0, x2: w, y2: 50 })).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------------------------------
// growGlyphs: CUT_REACH, CUT_MIN, CUT_SHARE, and LETTERING_SHARE at its second site
// ---------------------------------------------------------------------------------------------------------------------------
const PINK: [number, number, number] = [255, 175, 186];
const frame = { x1: 100, y1: 250, x2: 300, y2: 450 }; // a 200 × 200 text box on pink paper: a window of 40 px (0.2 of 200) on every side
/** A black glyph x `left`-`right` from row `top` to row `bottom` across the box's top edge. */
const cut = (top: number, bottom: number, left = 120, right = 180) => {
  const w = 500, h = 600, px = page(w, h);
  rect(px, w, 0, 0, w, h, PINK);
  rect(px, w, left, top, right, bottom, 0);
  return growGlyphs(px, w, h, frame);
};

test("a text box grows over a glyph it cuts: a piece with half of its pixels in the box is lettering (39 of 78 rows is, 38 of 77 is not)", () => {
  expect(cut(211, 289)).toEqual({ x1: 100, y1: 211, x2: 300, y2: 450 });
  expect(cut(211, 288)).toBe(frame);
});

test("a glyph's tip must lie further than the trace's reach (32 px) from the box: 33 px does, 32 does not", () => {
  expect(cut(217, 330)).toEqual({ x1: 100, y1: 217, x2: 300, y2: 450 });
  expect(cut(218, 330)).toBe(frame);
});

test("a glyph's tip may lie up to the window's edge (0.2 of the longer side: 40 px) from the box; a piece that reaches the window's edge is outline or art", () => {
  expect(cut(211, 330)).toEqual({ x1: 100, y1: 211, x2: 300, y2: 450 });
  expect(cut(210, 330)).toBe(frame);
});

test("a piece counts when it holds 2% of the box's ink: a stray line with 288 of 14288 pixels does, 285 of 14285 does not", () => {
  const stray = (bottom: number) => {
    const w = 500, h = 600, px = page(w, h);
    rect(px, w, 0, 0, w, h, PINK);
    rect(px, w, 150, 300, 290, 400, 0); // the lettering: 14000 pixels in the box
    rect(px, w, 110, 215, 113, bottom, 0); // a 3 px line across the top edge, 96 rows in the box
    return growGlyphs(px, w, h, frame);
  };
  expect(stray(346)).toEqual({ x1: 100, y1: 215, x2: 300, y2: 450 });
  expect(stray(345)).toBe(frame);
});

test("a box with nothing cut, and a box that is mostly ink, stay as they are (the same object)", () => {
  const w = 500, h = 600, px = page(w, h);
  rect(px, w, 0, 0, w, h, PINK);
  expect(growGlyphs(px, w, h, frame)).toBe(frame);
  rect(px, w, 90, 240, 310, 460, 0); // the box lies in black: no paper to measure against
  expect(growGlyphs(px, w, h, frame)).toBe(frame);
});
