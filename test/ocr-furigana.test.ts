import { expect, test } from "bun:test";
import { heartGlyph, rubyBands, rubyBeside, rubyGlyphs, rubySure } from "../src/ocr";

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

test("ruby bands: rows of lettering are glyph bands, a gap of a quarter of the glyph width or less joins the strokes of one kana, a lone pixel is noise", () => {
  const rows = (s: string) => [...s].map((c) => (c === "#" ? 9 : c === ":" ? 1 : 0)); // # ink, : one lone pixel, . blank
  expect(rubyBands(rows("####.....####"), 100, 20)).toEqual([[100, 113]]); // 5 blank rows: 0.25 of a glyph 20 px wide
  expect(rubyBands(rows("####......####"), 100, 20)).toEqual([[100, 104], [110, 114]]); // 6: two glyphs
  expect(rubyBands(rows("..:..###"), 0, 20)).toEqual([[5, 8]]);
  expect(rubyBands(rows("........"), 0, 20)).toEqual([]);
});

test("ruby glyphs: every band is one kana (0.35 to 1.6 glyph widths tall); a speck or a column of touching glyphs is left unannotated", () => {
  expect(rubyGlyphs([[0, 20], [30, 52]], 20)).toBe(true);
  expect(rubyGlyphs([[0, 6]], 20)).toBe(false); // 0.30 of a glyph: a speck
  expect(rubyGlyphs([[0, 7]], 20)).toBe(true);
  expect(rubyGlyphs([[0, 32]], 20)).toBe(true);
  expect(rubyGlyphs([[0, 33]], 20)).toBe(false);
  expect(rubyGlyphs([[0, 1000]], 8)).toBe(false); // not a strip to allocate
  expect(rubyGlyphs([], 20)).toBe(false);
});

test("ruby is read surely or not at all: a mean of 0.8 and no glyph under 0.65", () => {
  expect(rubySure({ sum: 0.957, n: 1, min: 0.743 })).toBe(true); // the sweep's one accepted annotation
  expect(rubySure({ sum: 0.816 * 5, n: 5, min: 0.705 })).toBe(true); // the nearest kept ruby column
  expect(rubySure({ sum: 0.774, n: 1, min: 0.774 })).toBe(false); // the nearest dropped
  expect(rubySure({ sum: 0.9 * 4, n: 4, min: 0.51 })).toBe(false); // one glyph guessed
  expect(rubySure({ sum: 0, n: 0 })).toBe(false);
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
