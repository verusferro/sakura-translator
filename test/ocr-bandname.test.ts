import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createOcr } from "../src/ocr";

// Synthetic block letters (no copyrighted art or font) turned 90° clockwise and stacked down a column, as a band name is set
// inside a vertical Japanese caption: the upright-cell reading turned the letters into kana and look-alike Han characters.
const S = 44, T = 6, PITCH = S + 14, W = S + 60;
const upright: Record<string, (x: number, y: number, r: (x: number, y: number, w: number, h: number) => void) => void> = {
  H: (x, y, r) => { r(x, y, T, S); r(x + S - T, y, T, S); r(x, y + ((S - T) >> 1), S, T); },
  E: (x, y, r) => { r(x, y, T, S); r(x, y, S, T); r(x, y + ((S - T) >> 1), S - 6, T); r(x, y + S - T, S, T); },
  L: (x, y, r) => { r(x, y, T, S); r(x, y + S - T, S, T); },
  F: (x, y, r) => { r(x, y, T, S); r(x, y, S, T); r(x, y + ((S - T) >> 1), S - 6, T); },
  T: (x, y, r) => { r(x, y, S, T); r(x + ((S - T) >> 1), y, T, S); },
  // a turned 三 is three vertical bars: the Latin recognizer reads it as I, l or 1
  三: (x, y, r) => { r(x, y, S, T); r(x + 8, y + ((S - T) >> 1), S - 16, T); r(x, y + S - T, S, T); },
};
const column = (word: string) => {
  const H = word.length * PITCH + 40, ink = new Uint8Array(W * H);
  const turned = (x: number, y: number, w: number, h: number) => {
    // upright (x, y) → image (W0 - 1 - y, x): the letter's top points right, its reading runs down
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) ink[(20 + i) * W + (30 + S - 1 - j)] = 1;
  };
  for (const [k, c] of [...word].entries()) upright[c]!(k * PITCH, 0, (x, y, w, h) => turned(x, y, w, h));
  const img = { d: new Uint8ClampedArray(W * H * 4), w: W, h: H };
  for (let p = 0; p < W * H; p++) img.d.set(ink[p] ? [10, 10, 10, 255] : [255, 255, 255, 255], p * 4);
  return img;
};

const models = "models/ocr/";
const have = existsSync(`${models}det.onnx`) && existsSync(`${models}rec-latin.onnx`) && existsSync(`${models}rec-cjk.onnx`);
test.skipIf(!have)("a Latin word set sideways down a vertical column is read as Latin, not as kana, and is never re-read by manga-ocr", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  const r = await ocr(column("FETHEL"), "japanese");
  expect(r.text).toBe("FETHEL");
  expect(r.weak).toBeUndefined(); // only `weak` readings are re-read by manga-ocr
}, 60_000);

test.skipIf(!have)("strokes that turn into the letter I are not Latin: a column of 三 stays out of the sideways reading", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(column("三三三三"), "japanese")).text).not.toMatch(/[A-Za-z]/);
}, 60_000);

test.skipIf(!have)("letters whose upright kana reading is sure stay as that reading (sweep: モンスタ, おいおい read 0.93 to 1.00 and the Latin recognizer also read them as letters)", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(column("HELLHE"), "japanese")).text).not.toBe("HELLHE"); // the kana reading of these block letters averages 0.76
}, 60_000);

// Narrow block letters (22 px wide along the column, 44 across): three of them fill a column only two glyphs long.
test.skipIf(!have)("a three-letter word set sideways in a column two glyphs long is read as Latin", async () => {
  const LW = 22, N = LW + 8, H = 3 * N + 60, ink = new Uint8Array(W * H);
  const r = (x: number, y: number, w: number, h: number) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) ink[(20 + i) * W + (30 + S - 1 - j)] = 1; };
  const arm = (x: number) => { r(x, 0, 5, S); r(x, 0, LW, 5); };
  arm(0); r(0, (S - 5) >> 1, LW - 4, 5); // F
  r(N, 0, LW, 5); r(N + ((LW - 5) >> 1), 0, 5, S); // T
  arm(2 * N); r(2 * N, (S - 5) >> 1, LW - 4, 5); r(2 * N, S - 5, LW, 5); // E
  const img = { d: new Uint8ClampedArray(W * H * 4), w: W, h: H };
  for (let p = 0; p < W * H; p++) img.d.set(ink[p] ? [10, 10, 10, 255] : [255, 255, 255, 255], p * 4);
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(img, "japanese")).text).toBe("FTE");
}, 60_000);

// A horizontal line of block letters is read by the rows path. On a crop as tall as wide that reading is `weak` and `rows` (manga-ocr re-reads it, and replaces it only when sure:
// tight columns the detector joined into rows read as the right glyphs in the wrong order, at any confidence); on a wide crop (a caption line) it is left as read.
const strip = (word: string, W: number, H: number) => {
  const ink = new Uint8Array(W * H), y0 = (H - S) >> 1;
  for (const [k, c] of [...word].entries()) upright[c]!(20 + k * PITCH, y0, (x, y, w, h) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) ink[j * W + i] = 1; });
  const img = { d: new Uint8ClampedArray(W * H * 4), w: W, h: H };
  for (let p = 0; p < W * H; p++) img.d.set(ink[p] ? [10, 10, 10, 255] : [255, 255, 255, 255], p * 4);
  return img;
};
test.skipIf(!have)("a rows-path Japanese reading of a crop at least as tall as wide is weak and rows; of a wide crop it is neither", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  const tall = await ocr(strip("HELLHE", 6 * PITCH + 40, 6 * PITCH + 40), "japanese"), wide = await ocr(strip("HELLHE", 6 * PITCH + 40, S + 40), "japanese");
  expect(tall.text).not.toBe("");
  expect(wide.text).not.toBe("");
  expect([tall.weak, tall.rows]).toEqual([true, true]);
  expect([wide.weak, wide.rows]).toEqual([undefined, undefined]);
}, 60_000);
