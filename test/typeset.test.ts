import { expect, test } from "bun:test";
import { ellipseRegion, largest, layoutAt, layoutChat, rectRegion, settle, spanRegion } from "../src/typeset";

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
