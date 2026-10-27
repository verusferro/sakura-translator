import { expect, test } from "bun:test";
import { artMask, bubbleInterior, components, connected, exterior, filled, glyphMask, maskRing, smoothSurface, type Box, type Mask } from "../src/pixels";

const grid = (rows: string[]) => Uint8Array.from(rows.join("").split("").map((c) => (c === "#" ? 1 : 0)));

test("exterior is what the border reaches through unset pixels; filled adds the enclosed gaps back", () => {
  const ring = grid(["......", ".####.", ".#..#.", ".#..#.", ".####.", "......"]);
  const out = exterior(ring, 6, 6);
  expect(out[0]).toBe(1); // outside the ring
  expect(out[2 * 6 + 2]).toBe(0); // inside it
  expect(out[1 * 6 + 1]).toBe(0); // on the wall
  const solid = filled(ring, 6, 6);
  expect(solid[2 * 6 + 2]).toBe(1);
  expect(solid[0]).toBe(0);
  // a gap in the wall lets the border in
  const open = grid(["......", ".####.", ".#..#.", ".#....", ".####.", "......"]);
  expect(filled(open, 6, 6)[2 * 6 + 2]).toBe(0);
});

test("components link by cross, by 3×3 or by a wider reach, and label every piece once", () => {
  const m = grid(["#.....", ".#....", "......", "....##", "......", "#....."]);
  expect(components(m, 6, 6, 1, true).comps.length).toBe(4); // 4-connected: the diagonal pair is two pieces
  expect(components(m, 6, 6, 1).comps.length).toBe(3); // 8-connected: the diagonal pair joins
  const wide = components(m, 6, 6, 3);
  expect(wide.comps.map((c) => c.length).sort()).toEqual([1, 4]); // a reach of 3 px bridges the gaps but not the one down at the corner
  const { label, comps } = components(m, 6, 6, 1);
  expect([...label].filter(Boolean).length).toBe(comps.reduce((n, c) => n + c.length, 0));
  expect(label[0]).toBe(label[7]); // (0,0) and (1,1)
  expect(label[0]).not.toBe(label[3 * 6 + 4]);
});

test("connected keeps only the set pixels linked to a seed through set pixels", () => {
  const on = grid(["##..##", "#...#.", "......"]);
  const seeds = new Uint8Array(18);
  seeds[0] = 1;
  expect([...connected(on, 6, 3, seeds)]).toEqual([...grid(["##....", "#.....", "......"])]);
  seeds[2] = 1; // a seed on an unset pixel starts nothing
  expect(connected(on, 6, 3, seeds)[2]).toBe(0);
});

test("a constant surface may carry JPEG noise and a short tail, not a streak across it", () => {
  const w = 80, h = 50, px = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let p = 0; p < w * h; p++) for (let c = 0; c < 3; c++) px[p * 4 + c] = 240 + ((p * 7) % 3) - 1; // ±1 level of noise
  const mask = { x: 0, y: 0, w, h, m: new Uint8Array(w * h) };
  for (let y = 20; y < 30; y++) for (let x = 30; x < 50; x++) mask.m[y * w + x] = 1;
  expect(maskRing(px, w, mask)).toEqual([240, 240, 240]);
  // a streak of darker paper through the ring: 12% of its pixels, over the p95 budget
  for (let x = 20; x < 60; x++) for (const y of [16, 17, 33]) for (let c = 0; c < 3; c++) px[(y * w + x) * 4 + c] = 215;
  expect(maskRing(px, w, mask)).toBeNull();
});

test("pink lettering keeps its saturated core when a few black outline pixels sit in the box", () => {
  const w = 140, h = 70, px = new Uint8ClampedArray(w * h * 4).fill(255);
  const set = (x: number, y: number, c: number[]) => { for (let k = 0; k < 3; k++) px[(y * w + x) * 4 + k] = c[k]!; };
  // two bars 7 px thick: a 2 px washed rim round a saturated core (as a gradient-filled pink with a white inner glow)
  for (const y0 of [18, 40]) for (let y = y0; y < y0 + 7; y++) for (let x = 30; x < 110; x++) set(x, y, y === y0 || y === y0 + 6 || y === y0 + 1 || y === y0 + 5 ? [235, 170, 180] : [225, 50, 110]);
  for (let i = 0; i < 12; i++) set(60 + i, 12, [0, 0, 0]); // a stray black line from the art, 12 px
  const g = glyphMask(px, w, h, { x1: 25, y1: 10, x2: 115, y2: 55 }, [255, 255, 255]);
  expect(g).not.toBeNull();
  expect(Math.abs(g!.ink[0] - 225) + Math.abs(g!.ink[1] - 50) + Math.abs(g!.ink[2] - 110)).toBeLessThan(40);
});

// Guards that never fired on the 50-page suite, each kept for an off-suite case (see the doc comment on the guard).
const solid = (w: number, h: number, v = 255) => new Uint8Array(w * h * 4).fill(v);
const setRgb = (px: Uint8Array | Uint8ClampedArray, w: number, x: number, y: number, c: number | [number, number, number]) => { for (let k = 0; k < 3; k++) px[(y * w + x) * 4 + k] = typeof c === "number" ? c : c[k]!; };
const fillRect = (px: Uint8Array | Uint8ClampedArray, w: number, x1: number, y1: number, x2: number, y2: number, c: number | [number, number, number]) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) setRgb(px, w, x, y, c); };
/** `ignore` boxes (row runs) hiding every pixel of a w×h page except those `keep` accepts: the surface samples are what `keep` leaves. */
const hideExcept = (w: number, h: number, keep: (x: number, y: number) => boolean): Box[] => {
  const boxes: Box[] = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (keep(x, y)) continue;
    const last = boxes[boxes.length - 1];
    if (last && last.y1 === y && last.x2 === x) last.x2++; else boxes.push({ x1: x, y1: y, x2: x + 1, y2: y + 1 });
  }
  return boxes;
};
/** A 100×100 glyph mask at (20, 20) of a 140×140 page, on a rectangle with a 10 px margin: the ring `maskRing` samples is 4 px wide round it. */
const square = (): Mask => { const m = new Uint8Array(120 * 120); for (let y = 10; y < 110; y++) for (let x = 10; x < 110; x++) m[y * 120 + x] = 1; return { x: 10, y: 10, w: 120, h: 120, m }; };
const checkers = (w: number, h: number) => { const px = solid(w, h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) setRgb(px, w, x, y, (x + y) % 2 ? 90 : 230); return px; };

test("a constant surface needs at least 32 samples: one surviving white ring pixel over texture is no surface", () => {
  const px = checkers(140, 140);
  setRgb(px, 140, 16, 70, 255);
  expect(maskRing(px, 140, square(), hideExcept(140, 140, (x, y) => x === 16 && y === 70))).toBeNull();
});

test("a constant surface needs samples in two tiles of the mask: 64 white ones in one tile say nothing of the rest, which crosses shading", () => {
  const px = solid(140, 140);
  for (let y = 0; y < 140; y++) for (let x = 0; x < 140; x++) setRgb(px, 140, x, y, 90 + x); // shading across the mask and its ring
  fillRect(px, 140, 16, 30, 20, 46, 255);
  expect(maskRing(px, 140, square(), hideExcept(140, 140, (x, y) => x >= 16 && x < 20 && y >= 30 && y < 46))).toBeNull();
  // the same white ring all round the mask is a surface
  const flat = solid(140, 140);
  expect(maskRing(flat, 140, square(), [])).toEqual([255, 255, 255]);
});

test("a constant surface needs every tile's own median to agree: 4 black samples that are a tile's whole evidence reject 1384 white ones", () => {
  const px = solid(140, 140);
  fillRect(px, 140, 122, 122, 124, 124, 0);
  // the lower-right tile (x, y from 87) is only those 4 pixels; every other tile of the ring is white
  const ignore = hideExcept(140, 140, (x, y) => (x >= 122 && y >= 122) || x < 80 || y < 80);
  expect(maskRing(px, 140, square(), ignore)).toBeNull();
  // without the black pixels the same samples are a surface
  expect(maskRing(solid(140, 140), 140, square(), ignore)).toEqual([255, 255, 255]);
});

test("a smooth surface needs 64 training and 64 held-out pixels: four 16 px patches in four tiles pass the tile test alone, art may lie between", () => {
  const w = 80, px = checkers(w, w), glyph = new Uint8Array(60 * 60);
  for (let y = 20; y < 40; y++) for (let x = 20; x < 40; x++) glyph[y * 60 + x] = 1;
  const mask: Mask = { x: 10, y: 10, w: 60, h: 60, m: glyph };
  const patch = (x: number, y: number) => x >= 13 && x < 17 || x >= 43 && x < 47 ? (y >= 13 && y < 17 || y >= 43 && y < 47) : false;
  for (let y = 0; y < 60; y++) for (let x = 0; x < 60; x++) if (patch(x, y)) setRgb(px, w, 10 + x, 10 + y, 255);
  expect(smoothSurface(px, w, mask, hideExcept(w, w, (x, y) => patch(x - 10, y - 10)))).toBeNull();
  // with the whole ring white the same mask has a plane
  expect(smoothSurface(solid(w, w), w, mask, [])).not.toBeNull();
});

test("a solid black art patch inside a larger white component on grey is no halo and never the face", () => {
  const w = 260, px = solid(w, w, 128);
  fillRect(px, w, 70, 70, 190, 190, 255);
  fillRect(px, w, 98, 98, 162, 162, 0);
  const g = glyphMask(px, w, w, { x1: 40, y1: 40, x2: 220, y2: 220 }, [128, 128, 128]);
  expect(g).not.toBeNull();
  expect(g!.ink).toEqual([255, 255, 255]);
});

test("a detection holding only a closed 20×30 pocket of paper is no bubble: the pocket is a sliver of its box", () => {
  const w = 200, px = solid(w, w, 100);
  fillRect(px, w, 87, 82, 113, 118, 0);
  fillRect(px, w, 90, 85, 110, 115, 255);
  expect(bubbleInterior(px, w, w, { x1: 50, y1: 50, x2: 150, y2: 150 }, [{ x1: 94, y1: 90, x2: 106, y2: 110 }])).toBeNull();
  // the same pocket as the whole of a box that fits it is a bubble
  expect(bubbleInterior(px, w, w, { x1: 87, y1: 82, x2: 113, y2: 118 }, [{ x1: 94, y1: 90, x2: 106, y2: 110 }])).not.toBeNull();
});

test("a 40×40 box in a closed 44×44 paper region is no bubble: the flood holds 1.21 times the box and would repaint the strip round it", () => {
  const w = 200, q = solid(w, w, 100);
  fillRect(q, w, 75, 75, 125, 125, 0);
  fillRect(q, w, 78, 78, 122, 122, 255);
  expect(bubbleInterior(q, w, w, { x1: 80, y1: 80, x2: 120, y2: 120 }, [{ x1: 90, y1: 90, x2: 110, y2: 110 }])).toBeNull();
  // the box and its paper agree: a bubble
  expect(bubbleInterior(q, w, w, { x1: 78, y1: 78, x2: 122, y2: 122 }, [{ x1: 90, y1: 90, x2: 110, y2: 110 }])).not.toBeNull();
});

test("a 10×80 page with a whole-page detection is no bubble: the page edge is not an outline, and an isolated mark is left alone", () => {
  const px = solid(10, 80);
  fillRect(px, 10, 4, 38, 6, 42, 0);
  expect(bubbleInterior(px, 10, 80, { x1: 0, y1: 0, x2: 10, y2: 80 }, [{ x1: 1, y1: 30, x2: 9, y2: 50 }])).toBeNull();
});

test("local contrast finds nothing in a strip under 4 px wide: three 1 px bars across a 3×100 page are not lettering", () => {
  const px = solid(3, 100);
  for (const y of [20, 50, 80]) fillRect(px, 3, 0, y, 3, y + 1, 0);
  expect(artMask(px, 3, 100, { x1: 0, y1: 0, x2: 3, y2: 100 }, [255, 255, 255])).toBeNull();
});
