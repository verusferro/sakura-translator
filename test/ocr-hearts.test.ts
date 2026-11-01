import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { columnsWin, createOcr, heartBoxes, heartOwner, rowsStand } from "../src/ocr";

// Synthetic block letters (no copyrighted art or font) with a filled heart set between two words, as in "AAH♥ AAH♥": the Latin
// dictionary has no ♥ and read it as an O.
const W = 330, H = 90, T = 6, S = 44, TOP = 22;
const ink = new Uint8Array(W * H);
const rect = (x: number, y: number, w: number, h: number) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) ink[j * W + i] = 1; };
const letters: Record<string, (x: number) => void> = {
  H: (x) => { rect(x, TOP, T, S); rect(x + S - T, TOP, T, S); rect(x, TOP + ((S - T) >> 1), S, T); },
  E: (x) => { rect(x, TOP, T, S); rect(x, TOP, S, T); rect(x, TOP + ((S - T) >> 1), S - 6, T); rect(x, TOP + S - T, S, T); },
  I: (x) => { rect(x + ((S - T) >> 1) - 6, TOP, T + 12, T); rect(x + ((S - T) >> 1), TOP, T, S); rect(x + ((S - T) >> 1) - 6, TOP + S - T, T + 12, T); },
  L: (x) => { rect(x, TOP, T, S); rect(x, TOP + S - T, S, T); },
};
const word = (s: string, x: number) => { for (const [i, c] of [...s].entries()) letters[c]!(x + i * (S + 14)); };
word("HE", 10);
// heart: the standard two-lobe curve, filled, as tall as a capital
const cx = 10 + 2 * (S + 14) + 40, cy = TOP + S / 2;
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const k = S / 2.3, u = (x - cx) / k, v = -(y - cy) / k + 0.15;
  if ((u * u + v * v - 1) ** 3 - u * u * v ** 3 <= 0) ink[y * W + x] = 1;
}
word("LE", cx + 60);
const img = { d: new Uint8ClampedArray(W * H * 4), w: W, h: H };
for (let p = 0; p < W * H; p++) img.d.set(ink[p] ? [200, 20, 90, 255] : [255, 255, 255, 255], p * 4);

const models = "models/ocr/";
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-latin.onnx`))("a heart in a Latin line is written back between the words, not read as a letter", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(img, "latin")).text).toBe("HE♥ LE");
}, 60_000);

// A small kana above two drawn hearts: the rows reading takes the hearts for a low-confidence "…"; the column reading (one
// recognized glyph, two hearts read by shape) must still win the retry, while the same column without hearts does not.
test("a column of a letter and hearts beats the rows' made-up ellipsis", () => {
  const own = { sum: 1.09, n: 2, min: 0.19 }, alt = { sum: 0.68, n: 1, min: 0.68 };
  expect(columnsWin(own, alt, "ツ♥♥")).toBe(true);
  expect(columnsWin(own, alt, "ツ")).toBe(false);
});

// A drawn heart is one flat tone. Eroding then dilating the ink (to cut a heart loose from strokes it touches) also leaves a dense kanji's
// thick junctions, such as the head of 聞, as a heart-shaped blob whose gaps are paler than its strokes: that is not a heart.
const canvas = (w: number, h: number, tone: (x: number, y: number) => number) => {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) { const t = tone(p % w, Math.floor(p / w)); d.set([t, t, t, 255], p * 4); }
  return { d, w, h };
};
const inHeart = (x: number, y: number) => { const k = 16, u = (x - 40) / k, v = -(y - 36) / k + 0.15; return (u * u + v * v - 1) ** 3 - u * u * v ** 3 <= 0; };
// two thin bars hang below the head and join it, so the whole glyph is no heart; only the opened ink is
const bars = (x: number, y: number) => y >= 36 && y < 68 && (Math.abs(x - 28.8) < 1.5 || Math.abs(x - 51.2) < 1.5);

test("a heart-shaped blob of strokes and paler gaps is no heart, a flat solid one touching strokes is", () => {
  expect(heartBoxes(canvas(80, 80, (x, y) => (inHeart(x, y) ? (x % 6 < 4 ? 40 : 160) : bars(x, y) ? 40 : 255)), 16)).toEqual([]);
  expect(heartBoxes(canvas(80, 80, (x, y) => (inHeart(x, y) || bars(x, y) ? 40 : 255)), 16)).toHaveLength(1);
  // a lone solid heart is a heart in the ink and in the opened ink alike: found once
  expect(heartBoxes(canvas(80, 80, (x, y) => (inHeart(x, y) ? 40 : 255)), 16)).toHaveLength(1);
});

// A heart belongs to the line of lettering it sits on or ends, one rule for columns and rows (glyph size 30: a column's width, a row's height).
test("a heart is owned by the column or row it sits on or ends, the nearest one, never by art beside the lettering", () => {
  const columns: [number, number, number, number][] = [[100, 10, 130, 300], [60, 10, 90, 300]], size = [30, 30];
  expect(heartOwner([105, 300, 125, 320], columns, size, true)).toBe(0); // ends the right column
  expect(heartOwner([66, 150, 86, 170], columns, size, true)).toBe(1); // on the left one
  expect(heartOwner([160, 150, 180, 170], columns, size, true)).toBe(-1); // beside the balloon
  expect(heartOwner([105, 360, 125, 380], columns, size, true)).toBe(-1); // more than 1.5 glyphs past the end
  expect(heartOwner([90, 300, 150, 340], columns, size, true)).toBe(-1); // twice a glyph wide
  const rows: [number, number, number, number][] = [[0, 50, 200, 80], [0, 100, 200, 130]];
  expect(heartOwner([205, 54, 225, 76], rows, [30, 30], false)).toBe(0); // ends the first row
  expect(heartOwner([100, 104, 120, 126], rows, [30, 30], false)).toBe(1);
  expect(heartOwner([100, 82, 120, 98], rows, [30, 30], false)).toBe(-1); // in the gap: 25 px from both axes, over 0.6 glyphs
  expect(heartOwner([100, 54, 102, 76], rows, [30, 30], false)).toBe(0); // a row's height is no glyph width: no width bound there
});

// Chainsaw Man p5: the top stroke of こ in a 19 px column of この7万 (a wedge, 9 x 5 px, its IoU with a heart 0.79) was a heart: "この" read "♥の". A heart is at least HEART_MIN (7) px a side.
test("a 9 x 5 px wedge stroke of a kana is no heart, the same shape at twice the resolution still is", () => {
  const wedge = ["#########", "#########", ".########", "...####..", "...##...."];
  const at = (scale: number) => canvas(60, 60, (x, y) => { const px = Math.floor((x - 20) / scale), py = Math.floor((y - 20) / scale); return px >= 0 && py >= 0 && py < wedge.length && px < 9 && wedge[py]![px] === "#" ? 40 : 255; });
  expect(heartBoxes(at(1), 19)).toEqual([]);
  expect(heartBoxes(at(2), 19)).toHaveLength(1); // a size in pixels: the same wedge at twice the resolution is a heart by shape (the known limit of the cut-off)
});

// Guards that never fired on the 50-page suite or the OCR sweep, each kept for an off-suite case (see the doc comment on the guard).
test("a decorative heart 0.55 of a glyph beside a column is art, in a row the same offset is the row's heart", () => {
  const column: [number, number, number, number][] = [[100, 10, 130, 300]];
  // 16.5 px from the column's axis (0.55 of its 30 px glyphs): beside the lettering, past the column's 0.45
  expect(heartOwner([122, 150, 141, 170], column, [30], true)).toBe(-1); // centre 131.5, the axis 115
  expect(heartOwner([118, 150, 137, 170], column, [30], true)).toBe(0); // centre 127.5: 12.5 px (0.42) off the axis is still the column's
  const row: [number, number, number, number][] = [[0, 50, 200, 80]];
  expect(heartOwner([100, 48 + 16.5, 120, 80 + 16.5], row, [30], false)).toBe(0); // a row takes up to 0.6 across: centre 15.5 below its axis (0.52, over a column's 0.45)
});

test("a row of at least 0.93 mean and 0.5 min of two glyphs or more stands against the forced columns, a single glyph does not", () => {
  // the transposed caption: rows read 0.94 mean (min 0.9), the forced columns the same glyphs at 0.995 (columnsWin alone would take them)
  const rows = { sum: 0.94 * 12, n: 12, min: 0.9 };
  expect(columnsWin(rows, { sum: 0.995 * 12, n: 12, min: 0.99 }, "ABCDEF\nGHIJKL")).toBe(true);
  expect(rowsStand(rows)).toBe(true);
  expect(rowsStand({ sum: 0.94 * 12, n: 12, min: 0.4 })).toBe(false); // a weak glyph: no longer sure
  expect(rowsStand({ sum: 0.92 * 12, n: 12, min: 0.9 })).toBe(false);
  expect(rowsStand({ sum: 0.96 * 12, n: 12, min: 0.4 })).toBe(true); // over 1 - COLUMNS_MARGIN: columns cannot beat it by the margin
  // one glyph has no order to scramble: `是` at 0.934 gives way to the columns' `是吧` (zh-soshiki-2 p26), `是` at 0.97 does not
  expect(rowsStand({ sum: 0.934, n: 1, min: 0.934 })).toBe(false);
  expect(rowsStand({ sum: 0.97, n: 1, min: 0.97 })).toBe(true);
  expect(rowsStand({ sum: 0, n: 0 })).toBe(false);
});

// A heart drawn as a thin outline of heart shape is a balloon outline, not a heart (HEART_FILL: the stroke fills a share of its box); a heart outline with a stroke of lettering weight is one.
const heartAt = (x: number, y: number, k: number) => { const u = (x - 55) / k, v = -(y - 52) / k + 0.15; return (u * u + v * v - 1) ** 3 - u * u * v ** 3 <= 0; };
test("a heart outline with a lettering-weight stroke is a heart, a hairline ring of the same shape is not", () => {
  const outline = (t: number) => canvas(110, 110, (x, y) => (heartAt(x, y, 44) && !heartAt(x, y, 44 - t) ? 40 : 255));
  expect(heartBoxes(outline(12), 44)).toHaveLength(1);
  expect(heartBoxes(outline(3), 44)).toEqual([]);
});

// With the glow blanked, a line that is nothing but a heart reads as the heart alone.
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-latin.onnx`))("a row of nothing but a heart reads as the heart and nothing else", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  const only = { d: new Uint8ClampedArray(200 * 90 * 4), w: 200, h: 90 };
  for (let p = 0; p < 200 * 90; p++) {
    const u = ((p % 200) - 100) / 19, v = -(Math.floor(p / 200) - 45) / 19 + 0.15, t = (u * u + v * v - 1) ** 3 - u * u * v ** 3 <= 0 ? 60 : 255;
    only.d.set([t, t, t, 255], p * 4);
  }
  expect((await ocr(only, "latin")).text).toBe("♥");
}, 60_000);

// A small glyph with two hearts stacked under it (a gasp, "っ♥♥"): the detector boxes the glyph and at most a sliver of a heart, so the crop was no vertical block by its
// boxes: its rows reading dropped the hearts ("つ"; the glyph's size too) and the weak reading went on to manga-ocr, which cannot see the hearts either. A cross stands for the glyph.
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-cjk.onnx`))("a glyph with two hearts stacked under it reads as one column with its hearts", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  const heart = (cy: number, k: number) => (x: number, y: number) => { const u = (x - 34) / k, v = -(y - cy) / k + 0.15; return (u * u + v * v - 1) ** 3 - u * u * v ** 3 <= 0; };
  const hearts = [heart(50, 7), heart(78, 7)], glow = [heart(50, 7.5), heart(78, 7.5)]; // a faint rim, as in a scan
  const crop = canvas(69, 110, (x, y) => ((x >= 25 && x < 43 && y >= 26 && y < 29) || (x >= 32.5 && x < 35.5 && y >= 18 && y < 38) || hearts.some((h) => h(x, y)) ? 30 : glow.some((h) => h(x, y)) ? 190 : 255));
  const r = await ocr(crop, "japanese");
  expect(r.text).toMatch(/^.♥♥$/u);
  expect(r.weak).toBeUndefined(); // a sure reading: manga-ocr never re-reads it
}, 60_000);
