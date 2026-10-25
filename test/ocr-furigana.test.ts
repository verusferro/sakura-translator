import { expect, test } from "bun:test";
import { heartGlyph, rubyBeside } from "../src/ocr";

test("vertical ruby belongs only to the nearby larger column on its left", () => {
  const base = { x1: 30, x2: 77, y1: 9, y2: 366 };
  const ruby = { x1: 85, x2: 103, y1: 66, y2: 207 };
  expect(rubyBeside(ruby, base)).toBe(true);
  expect(rubyBeside(base, ruby)).toBe(false);
  expect(rubyBeside({ ...ruby, x1: 120, x2: 138 }, base)).toBe(false);
  expect(rubyBeside({ ...ruby, x2: 120 }, base)).toBe(false);
  expect(rubyBeside({ ...ruby, y1: 400, y2: 500 }, base)).toBe(false);
  expect(rubyBeside({ ...ruby, x2: 88 }, base)).toBe(false);
});

test("heart silhouettes accept filled and outlined glyphs, not circles, squares or kana-like strokes", () => {
  // A small hand-drawn symmetric heart, independent of the parametric template in the classifier.
  const rows = [
    "  ####   ####  ",
    " ###### ###### ",
    "###############",
    "###############",
    "###############",
    " ############# ",
    "  ###########  ",
    "   #########   ",
    "    #######    ",
    "     #####     ",
    "      ###      ",
    "       #       ",
  ];
  const w = rows[0]!.length, h = rows.length;
  const filled = Uint8Array.from(rows.join(""), (c) => c === "#" ? 1 : 0);
  expect(heartGlyph(filled, w, h)).toBe(true);
  const outline = filled.map((v, p) => v && (p % w === 0 || p % w === w - 1 || p < w || p >= w * (h - 1)
    || !filled[p - 1] || !filled[p + 1] || !filled[p - w] || !filled[p + w]) ? 1 : 0);
  expect(heartGlyph(outline, w, h)).toBe(true);
  expect(heartGlyph(new Uint8Array(w * h).fill(1), w, h)).toBe(false);
  const circle = Uint8Array.from({ length: w * h }, (_, p) => ((p % w - (w - 1) / 2) / (w / 2)) ** 2 + ((Math.floor(p / w) - (h - 1) / 2) / (h / 2)) ** 2 <= 1 ? 1 : 0);
  expect(heartGlyph(circle, w, h)).toBe(false);
  const stroke = Uint8Array.from({ length: w * h }, (_, p) => p % w < 3 || Math.floor(p / w) > h - 4 ? 1 : 0);
  expect(heartGlyph(stroke, w, h)).toBe(false);
});
