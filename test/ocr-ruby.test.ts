import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createOcr } from "../src/ocr";

// Synthetic furigana (no copyrighted art or font): small drawn kana beside a column. レ is read surely (an annotation of the base glyph, in brackets);
// ス is read unsurely (neither an annotation nor a column of its own, but its box is still reported: it is erased with the lettering).
const KS = 18, models = "models/ocr/";
const have = existsSync(`${models}det.onnx`) && existsSync(`${models}rec-cjk.onnx`) && existsSync(`${models}rec-latin.onnx`);
type Canvas = { W: number; H: number; ink: Uint8Array; rect: (x: number, y: number, w: number, h: number) => void };
const canvas = (W: number, H: number): Canvas => {
  const ink = new Uint8Array(W * H);
  return { W, H, ink, rect: (x, y, w, h) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) if (i >= 0 && j >= 0 && i < W && j < H) ink[j * W + i] = 1; } };
};
const image = ({ W, H, ink }: Canvas) => {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p++) d.set(ink[p] ? [10, 10, 10, 255] : [255, 255, 255, 255], p * 4);
  return { d, w: W, h: H };
};
const kana = (c: Canvas, name: "レ" | "ス", x: number, y: number) => {
  const line = (x1: number, y1: number, x2: number, y2: number) => {
    const n = Math.ceil(Math.hypot(x2 - x1, y2 - y1));
    for (let i = 0; i <= n; i++) c.rect(Math.round(x + x1 + ((x2 - x1) * i) / n - 1.5), Math.round(y + y1 + ((y2 - y1) * i) / n - 1.5), 3, 3);
  };
  if (name === "レ") { line(KS * 0.2, 0, KS * 0.2, KS); line(KS * 0.2, KS * 0.6, KS * 0.85, KS * 0.2); }
  else { line(0, KS * 0.2, KS * 0.85, KS * 0.2); line(KS * 0.8, KS * 0.2, KS * 0.1, KS * 0.9); line(KS * 0.4, KS * 0.6, KS * 0.9, KS * 0.95); }
};

// a column of block 日田王 (the other OCR tests' glyphs), the ruby column 8 px to its right
const S = 34, T = 5, BX = 40;
const withRuby = (name: "レ" | "ス") => {
  const c = canvas(130, 220), { rect } = c;
  const frame = (x: number, y: number) => { rect(x, y, S, T); rect(x, y + S - T, S, T); rect(x, y, T, S); rect(x + S - T, y, T, S); };
  const mid = (x: number, y: number) => rect(x, y + ((S - T) >> 1), S, T);
  frame(BX, 20); mid(BX, 20);
  frame(BX, 64); mid(BX, 64); rect(BX + ((S - T) >> 1), 64, T, S);
  rect(BX, 108, S, T); rect(BX + ((S - T) >> 1), 108, T, S); mid(BX, 108); rect(BX, 108 + S - T, S, T);
  for (let i = 0; i < 3; i++) kana(c, name, BX + S + 8, 32 + i * (S + 10));
  return image(c);
};
test.skipIf(!have)("a ruby column read surely is attached to its base glyph in brackets; one read unsurely is erased with the lettering, not lettered", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  const sure = await ocr(withRuby("レ"), "japanese");
  expect(sure.text).toMatch(/^日田王\([\p{Script=Katakana}\p{Script=Hiragana}ー]+\)$/u);
  expect(sure.ruby.length).toBeGreaterThan(0);
  const unsure = await ocr(withRuby("ス"), "japanese");
  expect(unsure.text).toBe("日田王");
  expect(unsure.ruby.length).toBeGreaterThan(0);
}, 60_000);

// Block letters turned 90° clockwise and stacked down a column, as a band name is set (see ocr-bandname.test.ts), with a drawn ruby column beside it.
const PITCH = 58, LS = 44, LT = 6;
const letters: Record<string, (x: number, y: number, r: (x: number, y: number, w: number, h: number) => void) => void> = {
  H: (x, y, r) => { r(x, y, LT, LS); r(x + LS - LT, y, LT, LS); r(x, y + ((LS - LT) >> 1), LS, LT); },
  E: (x, y, r) => { r(x, y, LT, LS); r(x, y, LS, LT); r(x, y + ((LS - LT) >> 1), LS - 6, LT); r(x, y + LS - LT, LS, LT); },
  L: (x, y, r) => { r(x, y, LT, LS); r(x, y + LS - LT, LS, LT); },
  F: (x, y, r) => { r(x, y, LT, LS); r(x, y, LS, LT); r(x, y + ((LS - LT) >> 1), LS - 6, LT); },
  T: (x, y, r) => { r(x, y, LS, LT); r(x + ((LS - LT) >> 1), y, LT, LS); },
};
test.skipIf(!have)("a ruby beside a sideways Latin word is its furigana: erased with it, never lettered as a column of its own", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  const c = canvas(LS + 60, 6 * PITCH + 40);
  for (const [k, ch] of [..."FETHEL"].entries()) letters[ch]!(k * PITCH, 0, (x, y, w, h) => c.rect(30 + LS - y - h, 20 + x, h, w));
  for (let i = 0; i < 2; i++) kana(c, "レ", 82, 60 + i * 28);
  const r = await ocr(image(c), "japanese");
  expect(r.text).toBe("FETHEL");
  expect(r.ruby.length).toBeGreaterThan(0);
}, 60_000);
