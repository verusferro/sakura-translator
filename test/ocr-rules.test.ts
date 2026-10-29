import { expect, test } from "bun:test";
import { blocksOf, borderBg, CLOSING, columnRuns, columnsWin, detections, edgeInk, pixelBox, sidewaysRuns, surfaceOf, wordGaps } from "../src/ocr";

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

test("detector: a bar of probability is a text box grown by the DB unclip; a weak or tiny one is dropped; only a clearly line-shaped, near-level bar votes on the slant", () => {
  const W = 64, H = 32, prob = new Float32Array(W * H);
  for (let y = 10; y < 16; y++) for (let x = 8; x < 48; x++) prob[y * W + x] = 0.9; // 40 x 6 bar
  for (let y = 24; y < 30; y++) for (let x = 8; x < 48; x++) prob[y * W + x] = 0.5; // text-like but under the box threshold on average
  prob[2 * W + 2] = 1; // a speck
  const { boxes, slants } = detections(prob, W, H, 2, 100, 100);
  expect(boxes).toHaveLength(1);
  const u = (40 * 6 * 1.5) / (2 * (40 + 6)); // area * 1.5 / perimeter
  expect(boxes[0]![0]).toBeCloseTo((8 - u) / 2, 5);
  expect(boxes[0]![3]).toBeCloseTo((16 + u) / 2, 5);
  expect(slants).toEqual([expect.closeTo(0, 5)]);
  // a bar leaning by about 0.3 rad votes with that slant; a square blob (no long axis) and a vertical bar do not
  const lean = new Float32Array(W * H);
  for (let x = 4; x < 60; x++) for (let t = 0; t < 4; t++) lean[Math.round(8 + 0.3 * (x - 4) + t) * W + x] = 0.9;
  expect(detections(lean, W, H, 1, W, H).slants[0]).toBeGreaterThan(0.2);
  const upright = new Float32Array(W * H);
  for (let y = 2; y < 30; y++) for (let x = 10; x < 14; x++) upright[y * W + x] = 0.9;
  for (let y = 4; y < 14; y++) for (let x = 30; x < 40; x++) upright[y * W + x] = 0.9;
  const found = detections(upright, W, H, 1, W, H);
  expect(found.boxes).toHaveLength(2);
  expect(found.slants).toEqual([]);
});

test("border ink: ink joined to the block's edge, across a 1 px gap too, is outline or art; ink inside is lettering; nothing wraps round the sides of the block", () => {
  const W = 12, H = 6, ink = new Uint8Array(W * H);
  const at = (x: number, y: number) => y * W + x;
  for (let x = 0; x < W; x++) ink[at(x, 0)] = 1; // the top outline
  ink[at(5, 2)] = 1; // one px gap under it (5x5 reach): still the outline's
  ink[at(5, 3)] = 1; ink[at(5, 4)] = 1;
  for (let y = 3; y < 5; y++) ink[at(9, y)] = 1; // a stroke 3 px from the outline and off every side
  const edge = edgeInk(ink, W, H);
  expect(edge[at(3, 0)]).toBe(1);
  expect(edge[at(5, 4)]).toBe(1);
  expect(edge[at(9, 3)]).toBe(0);
  // a pixel on the left edge, and a chain at the right end of the row above it: one step left of column 0 is not the end of the row above
  const wrap = new Uint8Array(W * H);
  wrap[at(0, 3)] = 1;
  for (let x = W - 6; x < W - 1; x++) wrap[at(x, 1)] = 1;
  const apart = edgeInk(wrap, W, H);
  expect(apart[at(0, 3)]).toBe(1); // it is on the edge itself
  expect(apart[at(W - 6, 1)]).toBe(0); // a chain that stays off the edge is not joined to it by a wrapped step
});

test("a detector box in the last sliver of the detector map, beyond the crop's edge, covers no pixels instead of a negative size", () => {
  expect(pixelBox([10.4, 5.2, 20.1, 30.9], 100, 40)).toEqual([10, 5, 21, 31]);
  expect(pixelBox([-3, -1, 150, 60], 100, 40)).toEqual([0, 0, 100, 40]);
  const [x1, , x2] = pixelBox([101.5, 0, 108, 20], 100, 40); // entirely right of a 100 px crop
  expect(x2 - x1).toBe(0);
  expect(pixelBox([0, 45, 30, 52], 100, 40)[3] - pixelBox([0, 45, 30, 52], 100, 40)[1]).toBe(0);
});

test("word gaps: the middle of the gap between boxes that do not overlap; overlapping boxes are one word, and no space goes before closing punctuation", () => {
  const row: [number, number, number, number][] = [[0, 0, 40, 20], [38, 0, 90, 20], [100, 0, 150, 20]];
  expect(wordGaps(row, 0, 150)).toEqual([95 / 150]); // the first two boxes overlap (the detector split a word: "PREOCUP|AN"), the third is a word apart
  expect(wordGaps([[0, 0, 40, 20], [40, 0, 90, 20]], 0, 90)).toEqual([]); // touching is not apart
  expect(wordGaps([[10, 0, 40, 20]], 0, 100)).toEqual([]);
  expect(CLOSING.test(".")).toBe(true);
  expect(CLOSING.test("…")).toBe(true);
  expect(CLOSING.test("A")).toBe(false);
});

test("sideways Latin: letters a glyph or so apart are one run, isolated guesses far apart along the column are not", () => {
  const len = 300, cw0 = 30, hit = (ch: string, x: number): [string, number, number] => [ch, x, 0.95];
  // SICK: four sure letters 12 px apart (0.04 of the column): one run
  expect(sidewaysRuns([hit("S", 0.1), hit("I", 0.14), hit("C", 0.18), hit("K", 0.22)], len, cw0).map((r) => r.map(([c]) => c).join(""))).toEqual(["SICK"]);
  // a space inside a word keeps the run, a trailing one is dropped
  expect(sidewaysRuns([hit("H", 0.1), hit("A", 0.14), hit("C", 0.18), [" ", 0.2, 0.9], hit("K", 0.22), [" ", 0.26, 0.9]], len, cw0).map((r) => r.map(([c]) => c).join(""))).toEqual(["HAC K"]);
  // A at 0.1, B at 0.5, C at 0.9 of the column, each sure: 120 px apart (4 glyph widths) is no word, and three letters spread over a whole column would blank real kana between them
  expect(sidewaysRuns([hit("A", 0.1), hit("B", 0.5), hit("C", 0.9)], len, cw0)).toEqual([]);
  // two letters and a stray one far away: neither side reaches three letters
  expect(sidewaysRuns([hit("A", 0.1), hit("B", 0.14), hit("C", 0.9)], len, cw0)).toEqual([]);
  // a letter under the sure cut-off closes the run
  expect(sidewaysRuns([hit("A", 0.1), hit("B", 0.14), ["C", 0.18, 0.5], hit("D", 0.22)], len, cw0)).toEqual([]);
});

test("sideways Latin: whatever the letters, gaps and confidences, no run is empty, none ends in a space, each holds the letters it needs", () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pool = ["S", "I", "C", "K", " ", "|", "1", "a", "漢", "?"];
  let seen = 0;
  for (let k = 0; k < 600; k++) {
    let x = 0;
    const items = Array.from({ length: Math.floor(rnd() * 16) }, (): [string, number, number] => [pool[Math.floor(rnd() * pool.length)]!, (x += rnd() * 0.08), rnd() < 0.1 ? 0.5 : 0.9 + rnd() * 0.1]);
    for (const run of sidewaysRuns(items, 300, 30)) {
      seen++;
      expect(run.length).toBeGreaterThan(0);
      expect(run.at(-1)![0]).not.toBe(" ");
      expect(run.filter(([ch]) => /[\p{L}\p{N}]/u.test(ch) && !/[Il1i|]/.test(ch)).length).toBeGreaterThanOrEqual(3);
    }
  }
  expect(seen).toBeGreaterThan(20); // the generator does make runs
});

test("columns replace a rows reading only with enough glyphs per column, as much confidence mass and a clearly higher mean", () => {
  const own = { sum: 4.5, n: 5, min: 0.8 }; // mean 0.90
  expect(columnsWin(own, { sum: 4.95, n: 5, min: 0.95 }, "ABC\nDE")).toBe(true); // mean 0.99, five glyphs in two columns
  expect(columnsWin(own, { sum: 2.97, n: 3, min: 0.99 }, "ABC\nDE")).toBe(false); // a glyph per column or so: no order to correct
  expect(columnsWin({ sum: 9, n: 10, min: 0.8 }, { sum: 4.95, n: 5, min: 0.95 }, "ABC\nDE")).toBe(false); // less mass than the rows
  expect(columnsWin(own, { sum: 4.65, n: 5, min: 0.9 }, "ABC\nDE")).toBe(false); // mean 0.93: under the 0.05 margin over 0.90
  // a rows mean over 0.95 cannot be beaten by the margin by any reading (probabilities are at most 1): what `rowsStand` saves reading
  expect(columnsWin({ sum: 0.97 * 8, n: 8, min: 0.9 }, { sum: 8, n: 8, min: 1 }, "ABCD\nEFGH")).toBe(false);
});

test("a border-art block: ink joined to the border is found, a block with no ink on its border returns at once", () => {
  const W = 30, H = 30, ink = new Uint8Array(W * H);
  for (let y = 10; y < 20; y++) for (let x = 10; x < 20; x++) ink[y * W + x] = 1;
  expect(edgeInk(ink, W, H).every((v) => v === 0)).toBe(true);
  for (let x = 0; x < 12; x++) ink[x] = 1;
  for (const y of [2, 4, 6, 8]) ink[y * W + 11] = 1; // a chain of 2 px steps (a 1 px gap each) from the border to the block
  expect(edgeInk(ink, W, H)[15 * W + 15]).toBe(1);
});

test("the surface of a text line is the median of its top and bottom rows: black sides (art) do not flip it", () => {
  const W = 100, H = 20, grey = (x: number, y: number) => ((y === 0 || y === H - 1) ? (x < 49 ? 0 : 255) : x === 0 || x === W - 1 ? 0 : 128); // top and bottom: 51 white, 49 black each; sides black
  expect(borderBg(grey, 0, 0, W, H, false)).toBe(255);
  expect(borderBg(grey, 0, 0, W, H)).toBe(0); // a block's whole border: the sides count
});
