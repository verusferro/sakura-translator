import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { columnsWin, createOcr } from "../src/ocr";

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
