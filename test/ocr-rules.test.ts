import { expect, test } from "bun:test";
import { blocksOf, columnRuns, surfaceOf } from "../src/ocr";

test("columns: runs of ink split at blank columns; a dip nearly blank beside both peaks splits touching columns, a glyph's own gap does not", () => {
  expect(columnRuns([0, 0, 5, 6, 5, 0, 0, 4, 5, 0], 10)).toEqual([[12, 15], [17, 19]]);
  expect(columnRuns([0, 9, 9, 9, 0, 9, 9, 9, 0], 0)).toEqual([[1, 4], [5, 8]]); // one blank pixel apart
  expect(columnRuns([0, 9, 9, 3, 9, 9, 0], 0)).toEqual([[1, 6]]); // a left-right glyph such as 啊 dips to a few pixels
  expect(columnRuns([20, 20, 0, 2, 2], 0)).toEqual([[0, 5]]); // a thin fringe of the wide column is no column
});

test("blocks: boxes that stack up are one vertical block, short wide lines are not vertical, force makes one block of everything", () => {
  const stacked: [number, number, number, number][] = [[10, 0, 40, 60], [10, 62, 40, 120]];
  expect(blocksOf(stacked, false)).toEqual([{ u: [10, 0, 40, 120], m: stacked }]);
  const lines: [number, number, number, number][] = [[0, 0, 120, 20], [0, 24, 120, 44]];
  expect(blocksOf(lines, false)).toBeUndefined();
  expect(blocksOf(lines, true)).toEqual([{ u: [0, 0, 120, 44], m: [[0, 0, 120, 44]] }]);
  // nine lines of a caption stack into a block taller than wide: still rows, not columns
  const caption = Array.from({ length: 9 }, (_, i): [number, number, number, number] => [0, i * 24, 120, i * 24 + 20]);
  expect(blocksOf(caption, false)).toBeUndefined();
});

// Lettering on a surface with an outline round it. The side the lettering is on is the side the other wraps, not the stronger side.
const sign = (surface: number, halo: number, face: number) => {
  const W = 60, H = 60, grey = (x: number, y: number) => (x >= 20 && x < 40 && y >= 20 && y < 40 ? face : x >= 12 && x < 48 && y >= 12 && y < 48 ? halo : surface);
  return surfaceOf(grey, 0, 0, W, H).sign;
};
test("polarity: outlined lettering is the side the outline wraps, whichever side is stronger; one far side is the ink", () => {
  expect(sign(157, 15, 250)).toBe(1); // white text, dark outline, mid-grey art: the outline is the stronger side
  expect(sign(90, 255, 15)).toBe(-1); // black text, white halo, dark art: the halo is the stronger side
  expect(sign(157, 255, 15)).toBe(-1);
  expect(sign(0, 0, 255)).toBe(0); // white text on a black balloon: only one side is far from the surface, no choice to make
  expect(sign(255, 255, 255)).toBe(0); // nothing far from the surface
});
