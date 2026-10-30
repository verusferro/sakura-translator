import { expect, test } from "bun:test";
import { gutterRows, planCuts, quietRow } from "../src/strip";
import { luma } from "../src/pixels";

// One behaviour test per rule of strip.ts. Each builds the smallest strip where the rule decides the result; deleting or
// neutralising the rule makes its test fail (checked by mutating the constant in a copy, see REPORT.md).
const W = 400, H = 6000;
type Fill = (x: number, y: number) => number;
const make = (fill: Fill, h = H) => {
  const data = new Uint8Array(W * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < W; x++) { const v = fill(x, y); data.set([v, v, v, 255], (y * W + x) * 4); }
  return data;
};
// busy art: strong vertical stripes, 100 edges and a quarter white per row, no gutter, never walled by itself
const art: Fill = (x) => (x % 8 < 2 ? 220 : 40);
const inside = (y: number, a: number, b: number) => y >= a && y < b;
const cutOf = (data: Uint8Array) => planCuts([], H, undefined, undefined, (from, to, want) => quietRow(data, W, from, to, want))[1]!;

test("gutters: faint noise is still flat, a thin flat stripe is not a gutter, contrasty art is not flat", () => {
  const data = make((x, y) => (inside(y, 300, 360) ? 120 + ((x >> 1) % 2) * 8 : inside(y, 700, 703) ? 128 : art(x, y)), 1200);
  expect(gutterRows(data, W, 1200)).toEqual([330]);
});

test("a row of an outline (a long dark run) is never a cut row, a cut keeps clear of it", () => {
  // a solid dark band where the cut would land: it has no edges at all, so only the dark-run rule keeps the cut out of it
  const data = make((x, y) => (inside(y, 2480, 2520) ? 0 : art(x, y)));
  expect(inside(cutOf(data), 2474, 2526)).toBe(false);
});

test("a row between the side walls of a bubble is never a cut row", () => {
  // white interior between two 3 px walls on striped art: few edges, but it is a bubble, not a gutter
  const data = make((x, y) => (inside(y, 2380, 2640) && x >= 63 && x < 337 ? 250 : inside(y, 2380, 2640) && ((x >= 60 && x < 63) || (x >= 337 && x < 340)) ? 0 : art(x, y)));
  expect(inside(cutOf(data), 2380, 2640)).toBe(false);
});

test("a short white gap between two dark marks does not make a row a bubble", () => {
  // white page with two 10 px marks 30 px apart on every row: span below the bubble width, so the quiet rows stay usable
  const data = make((x, y) => (inside(y, 2380, 2640) ? ((x >= 100 && x < 110) || (x >= 140 && x < 150) ? 0 : 250) : art(x, y)));
  expect(inside(cutOf(data), 2380, 2640)).toBe(true);
});

test("a stretch between dark walls that is not white is not a bubble", () => {
  // two dark marks 270 px apart with grey 150 between them (a panel, not paper): usable
  const data = make((x, y) => (inside(y, 2380, 2640) ? ((x >= 60 && x < 70) || (x >= 330 && x < 340) ? 0 : x >= 70 && x < 330 ? 150 : 250) : art(x, y)));
  expect(inside(cutOf(data), 2380, 2640)).toBe(true);
});

test("among rows that are not walled, the one with fewer strong edges wins over the one nearest the target", () => {
  // soft stripes (steps of 50) 150 px above the target, strong stripes everywhere else
  const data = make((x, y) => (inside(y, 2300, 2350) ? (x % 8 < 2 ? 170 : 120) : art(x, y)));
  expect(inside(cutOf(data), 2300, 2350)).toBe(true);
});

test("the cut keeps a margin of rows clear of a walled row", () => {
  // flat grey everywhere except one dark line at 2500; the target is 3 rows below it: the nearest allowed row is 7 below
  const data = make((_x, y) => (y === 2500 ? 0 : 128));
  const y = quietRow(data, W, 1900, 3100, 2503);
  expect(Math.abs(y - 2500)).toBeGreaterThan(6);
  expect(y).toBeGreaterThan(2500);
});

test("chunks: the gutter nearest the target within the slack wins, one outside it is ignored, a short strip is not cut", () => {
  expect(planCuts([2300, 2650], 6000)[1]).toBe(2650);
  expect(planCuts([1850], 6000)[1]).toBe(2500); // 650 px from the target: outside the slack, hard cut at the target
  expect(planCuts([], 3100)).toEqual([0, 3100]); // target + slack: one chunk
  expect(planCuts([], 3101)).toHaveLength(3);
  const cuts = planCuts([], 20000);
  for (let i = 1; i < cuts.length; i++) expect(cuts[i]! - cuts[i - 1]!).toBeLessThanOrEqual(3100);
});

test("one luma: the integer (77r + 150g + 29b) >> 8 that strip.ts cuts by, shared with pixels.ts", () => {
  expect(luma(0, 0, 45)).toBe(5); // the float 0.3/0.59/0.11 form gives 4.95
  expect(luma(0, 0, 80)).toBe(9);
  expect(luma(255, 255, 255)).toBe(255);
  expect(luma(0, 0, 0)).toBe(0);
});
