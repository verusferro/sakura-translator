import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createOcr, rubyRow } from "../src/ocr";

// Synthetic furigana (no copyrighted art or font): small drawn kana beside a column. レ is read surely (an annotation of the base glyph, in brackets);
// ス is read unsurely (neither an annotation nor a column of its own, but its box is still reported: it is erased with the lettering).
const models = "models/ocr/";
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
const kana = (c: Canvas, name: "レ" | "ス", x: number, y: number, KS = 18) => {
  const line = (x1: number, y1: number, x2: number, y2: number) => {
    const n = Math.ceil(Math.hypot(x2 - x1, y2 - y1));
    for (let i = 0; i <= n; i++) c.rect(Math.round(x + x1 + ((x2 - x1) * i) / n - 1.5), Math.round(y + y1 + ((y2 - y1) * i) / n - 1.5), 3, 3);
  };
  if (name === "レ") { line(KS * 0.2, 0, KS * 0.2, KS); line(KS * 0.2, KS * 0.6, KS * 0.85, KS * 0.2); }
  else { line(0, KS * 0.2, KS * 0.85, KS * 0.2); line(KS * 0.8, KS * 0.2, KS * 0.1, KS * 0.9); line(KS * 0.4, KS * 0.6, KS * 0.9, KS * 0.95); }
};

// block 日田王 (the other OCR tests' glyphs); a ruby column 8 px to its right, or a ruby row above it when set horizontally
const S = 34, BX = 40;
const block = ({ rect }: Canvas, i: number, x: number, y: number, S = 34, T = 5) => {
  const frame = () => { rect(x, y, S, T); rect(x, y + S - T, S, T); rect(x, y, T, S); rect(x + S - T, y, T, S); };
  const mid = () => rect(x, y + ((S - T) >> 1), S, T);
  if (i === 0) { frame(); mid(); }
  else if (i === 1) { frame(); mid(); rect(x + ((S - T) >> 1), y, T, S); }
  else { rect(x, y, S, T); rect(x + ((S - T) >> 1), y, T, S); mid(); rect(x, y + S - T, S, T); }
};
const withRuby = (name: "レ" | "ス") => {
  const c = canvas(130, 220);
  for (let i = 0; i < 3; i++) block(c, i, BX, 20 + i * 44);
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
  expect(unsure.ruby.some((b) => b.base && "日田王".includes(b.base))).toBe(true); // not annotated: carries the kanji it stands beside, for withMangaOcr to write the reading after them
}, 60_000);

// The same set horizontally (3804万円 with まんえん over 万円, Chainsaw Man p1): a small row of kana over a larger row is its furigana, not a line of its own: the reading of the base row has it in
// brackets after the Han characters under it (never ahead of it as a line, never as the Han characters the recognizer takes small kana for), and its box is reported (erased with the lettering).
const withRubyAbove = () => {
  const c = canvas(210, 120);
  for (let i = 0; i < 3; i++) block(c, i, 30 + i * 56, 56, 44, 6);
  kana(c, "レ", 30 + 2 * 56 + 13, 22, 18);
  return image(c);
};
test.skipIf(!have)("a row of small kana over Han characters is their furigana: in brackets after them, its box reported, never a line of its own", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  const r = await ocr(withRubyAbove(), "japanese");
  expect(r.text).toMatch(/^日田王\([\p{Script=Katakana}\p{Script=Hiragana}ー]+\)$/u);
  expect(r.ruby).toHaveLength(1);
  expect(r.ruby[0]!.y2).toBeLessThan(56); // above the base row, which starts at y 56
}, 60_000);

// rubyRow is rubyBeside turned: the ink of a small row over a larger one is its ruby; two rows of lettering, or a small row under the larger, are not.
test("a small row of ink over a larger row is its ruby, a row of the same size or a small row below it is not", () => {
  const W = 120, H = 100, draw = (rows: [number, number][]) => {
    const d = new Uint8ClampedArray(W * H * 4).fill(255);
    for (const [y, h] of rows) for (let yy = y; yy < y + h; yy++) for (let x = 10; x < 110; x++) if (((x - 10) >> 3) % 2 === 0) d.fill(0, (yy * W + x) * 4, (yy * W + x) * 4 + 3);
    return { d, w: W, h: H };
  };
  const box = (y: number, h: number): [number, number, number, number] => [8, y - 3, 112, y + h + 3]; // the detector's boxes carry a margin
  const ruby = rubyRow(draw([[18, 10], [40, 36]]), box(18, 10), box(40, 36));
  expect(ruby?.box.y1).toBe(18);
  expect(ruby?.box.y2).toBe(28);
  expect(rubyRow(draw([[10, 36], [56, 36]]), box(10, 36), box(56, 36))).toBeUndefined(); // two lines of the same size
  expect(rubyRow(draw([[10, 36], [52, 10]]), box(10, 36), box(52, 10))).toBeUndefined(); // the small row is below
  expect(rubyRow(draw([[18, 22], [48, 36]]), box(18, 22), box(48, 36))).toBeUndefined(); // 0.6 of the larger row: a second line, not furigana
});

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
