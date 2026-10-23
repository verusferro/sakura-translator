import { expect, test } from "bun:test";
import { centred, ellipseRegion, largest, layoutAt, layoutChat, rectRegion, settle, spanRegion } from "../src/typeset";

// every glyph is half an em wide, spaces a quarter: widths are easy to reason about
const m = { measure: (w: string) => w.length * 0.5, space: 0.25, lh: 1.1 };
const width = (line: string, size: number) => (line.replace(/ /g, "").length * 0.5 + (line.split(" ").length - 1) * 0.25) * size;

test("short text stays on one line in a wide box, a long one wraps and stays inside the box", () => {
  const box = rectRegion(0, 0, 400, 100);
  expect(layoutAt("Give up.", m, box, 20)?.lines).toEqual(["Give up."]);
  const long = layoutAt("I wanted to get through no matter what, to save your pride", m, box, 20)!;
  expect(long.lines.length).toBeGreaterThan(1);
  for (const l of long.lines) expect(width(l, 20)).toBeLessThanOrEqual(400);
});

test("a bubble gets a tapered stack: the middle line is the longest", () => {
  const oval = ellipseRegion(200, 150, 200, 150, 0);
  const lay = layoutAt("Even if your head doesn't remember I will make your body remember it", m, oval, 36)!;
  expect(lay.lines.length).toBeGreaterThanOrEqual(3);
  const widths = lay.lines.map((l) => width(l, 36));
  expect(widths[Math.floor(widths.length / 2)]).toBe(Math.max(...widths));
});

test("a smaller size is chosen when it breaks much better, never a bigger one", () => {
  const oval = ellipseRegion(200, 100, 200, 100, 0), at = (s: number) => layoutAt("Oppa! You're giving up already?!", m, oval, s);
  const top = largest(at, 8, 60)!, settled = settle(at, top.size)!;
  expect(settled.size).toBeLessThanOrEqual(top.size);
  expect(settled.size).toBeGreaterThan(top.size * 0.8);
  expect(settled.cost).toBeLessThanOrEqual(top.cost);
});

test("line widths follow the interior: a pinched middle takes only narrow words", () => {
  // 200 px wide rows with a 60 px waist at y 80..120
  const spans: [number, number][] = Array.from({ length: 20 }, (_, i) => (i >= 8 && i < 12 ? [70, 130] : [0, 200]));
  const r = spanRegion(0, 10, spans, 100, 100, 0);
  expect(r.half(0, 20)).toBe(100);
  expect(r.half(85, 95)).toBe(30);
  expect(r.half(-5, 10)).toBe(0); // outside the sampled rows
  expect(layoutAt("Extraordinary", m, r, 20)).toBeNull(); // 130 px word, 60 px waist
  expect(layoutAt("Extraordinary", m, rectRegion(0, 0, 200, 200), 20)).not.toBeNull();
});

test("largest size shrinks with the box and is null when nothing readable fits", () => {
  const text = "Guilds with power broke free of nations and chased their own desires.";
  const at = (w: number, h: number) => (s: number) => layoutAt(text, m, rectRegion(0, 0, w, h), s);
  const big = largest(at(200, 300), 6, 80)!, small = largest(at(100, 150), 6, 80)!;
  expect(big.size).toBeGreaterThan(small.size);
  expect(largest(at(10, 10), 6, 80)).toBeNull();
});

test("chat messages stay on their own lines", () => {
  const lay = layoutChat("alice: hi\nbob: how are you doing today my friend", m, rectRegion(0, 0, 140, 200), 20)!;
  expect(lay.lines[0]).toBe("alice: hi");
  expect(lay.lines.length).toBeGreaterThan(2);
});

test("a tall bubble's block is centred on its midline at the block's rows, near the middle of its height", () => {
  // 100 px wide rows from y 0 to 300, leaning right at the top (x 60..160) and left at the bottom (x 0..100). A tail has
  // pulled the starting axis to x 50, 30 px off the midline (80) at the middle.
  const spans: [number, number][] = Array.from({ length: 30 }, (_, i) => [60 - 2 * i, 160 - 2 * i]);
  const r = spanRegion(0, 10, spans, 50, 150, 0);
  const text = "Please stop pushing me around like this every single day";
  const fit = (reg: typeof r) => largest((s) => layoutAt(text, m, reg, s), 6, 60);
  const c = centred(r, fit)!;
  expect(c).not.toBeNull();
  expect(Math.abs(c.region.cy - 150)).toBeLessThanOrEqual(0.05 * 300);
  // the midline at row y is 110 - y/5: the axis is its mean over the rows the block covers, not the 50 px start
  expect(Math.abs(c.region.cx - (110 - c.region.cy / 5))).toBeLessThan(2);
  // every line stays inside the interior at its own rows
  const top = c.region.cy - c.fit.h / 2, line = c.fit.h / c.fit.lines.length;
  c.fit.lines.forEach((l, k) => expect(width(l, c.fit.size) / 2).toBeLessThanOrEqual(c.region.half(top + k * line, top + (k + 1) * line)));
});

test("centred() maximises size inside a 5% window, prefers the middle on near ties, and gives up when nothing fits", () => {
  const oval = ellipseRegion(100, 150, 100, 150, 0);
  const text = "Please stop pushing me around like this every single day";
  const fit = (reg: typeof oval) => largest((s) => layoutAt(text, m, reg, s), 6, 60);
  // Discrete line counts need not be optimal exactly at the middle, even in a symmetric oval.
  expect(Math.abs(centred(oval, fit)!.region.cy - 150)).toBeLessThanOrEqual(15);
  expect(centred(oval, () => null)).toBeNull();
  // The room grows upward, but the block may not chase it beyond 5% of the height.
  const lopsided = (reg: typeof oval) => ({ size: 40 - 0.4 * (reg.cy - 105), lines: ["x"], w: 1, h: 10, cost: 0 });
  expect(centred(oval, lopsided)!.region.cy).toBe(135);
  const nearlyFlat = (reg: typeof oval) => ({ ...lopsided(reg), size: 40 - 0.01 * (reg.cy - 135) });
  expect(centred(oval, nearlyFlat)!.region.cy).toBe(150);
});
