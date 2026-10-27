import { expect, test } from "bun:test";
import { components, connected, exterior, filled, glyphMask, maskRing } from "../src/pixels";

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
