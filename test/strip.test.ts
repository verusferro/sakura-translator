import { expect, test } from "bun:test";
import { gutterRows, planCuts, quietRow } from "../src/strip";

// A 400 px wide strip of busy striped art (no flat gutter rows, edges every few px) with a white bubble right across the
// planned cut at y=2500: a row through the bubble has far fewer edges than any art row, but it is the bubble.
const strip = () => {
  const w = 400, h = 6000, data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = x % 8 < 2 ? 220 : 40; data.set([v, v, v, 255], (y * w + x) * 4); }
  const box = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.set([v, v, v, 255], (y * w + x) * 4); };
  box(60, 2380, 340, 2640, 0); box(63, 2383, 337, 2637, 250); // a bubble: outline ring with lettering inside
  for (let y = 2430; y < 2590; y += 40) box(110, y, 290, y + 14, 20);
  return { w, h, data };
};

test("a hard cut (no flat gutter within reach) falls between bubbles, never through a bubble or its lettering", () => {
  const { w, h, data } = strip();
  expect(gutterRows(data, w, h)).toEqual([]); // no row of the strip is flat
  const old = planCuts([], h);
  expect(old[1]).toBe(2500); // the plain hard cut lands inside the bubble
  const cuts = planCuts([], h, undefined, undefined, (from, to, want) => quietRow(data, w, from, to, want));
  expect(cuts[0]).toBe(0);
  expect(cuts.at(-1)).toBe(h);
  expect(cuts[1]! < 2380 || cuts[1]! >= 2640).toBe(true); // outside the bubble's rectangle
  expect(Math.abs(cuts[1]! - 2500)).toBeLessThanOrEqual(600);
});

test("with a flat gutter in reach the cut still uses it", () => {
  const { w, h, data } = strip();
  expect(planCuts([2200], h, undefined, undefined, (from, to, want) => quietRow(data, w, from, to, want))[1]).toBe(2200);
});
