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
  expect(r.vertical).toBeUndefined(); // Better and Best Japanese OCR re-read `vertical` and `weak` readings only
  expect(r.weak).toBeUndefined();
}, 60_000);

test.skipIf(!have)("strokes that turn into the letter I are not Latin: a column of 三 stays out of the sideways reading", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(column("三三三三"), "japanese")).text).not.toMatch(/[A-Za-z]/);
}, 60_000);

test.skipIf(!have)("letters whose upright kana reading is sure stay as that reading (sweep: モンスタ, おいおい read 0.93 to 1.00 and the Latin recognizer also read them as letters)", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(column("HELLHE"), "japanese")).text).not.toBe("HELLHE"); // the kana reading of these block letters averages 0.76
}, 60_000);
