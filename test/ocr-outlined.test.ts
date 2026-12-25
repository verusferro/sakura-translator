import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createOcr } from "../src/ocr";

// Synthetic 工王十三 column (no copyrighted art or font): white faces in a thick black outline over busy art (diagonal
// stripes of black and white that binarize into strokes as thick as the lettering's), as in a caption over stage art.
const W = 150, H = 300, T = 5, S = 27, RING = 4;
const glyph = new Uint8Array(W * H);
const rect = (x: number, y: number, w: number, h: number) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) glyph[j * W + i] = 1; };
const frame = (x: number, y: number) => { rect(x, y, S, T); rect(x, y + S - T, S, T); rect(x, y, T, S); rect(x + S - T, y, T, S); };
const mid = (x: number, y: number) => rect(x, y + ((S - T) >> 1), S, T);
const bar = (x: number, y: number, k: number) => rect(x, y + (k * (S - T)) / 2, S, T);
const stem = (x: number, y: number) => rect(x + ((S - T) >> 1), y, T, S);
// glyphs without enclosed counters: art showing through a counter would be as much "face" as the letters themselves
const shapes = [
  (x: number, y: number) => { bar(x, y, 0); stem(x, y); bar(x, y, 2); }, // 工
  (x: number, y: number) => { bar(x, y, 0); bar(x, y, 1); bar(x, y, 2); stem(x, y); }, // 王
  (x: number, y: number) => { bar(x, y, 1); stem(x, y); }, // 十
  (x: number, y: number) => { bar(x, y, 0); bar(x, y, 1); bar(x, y, 2); }, // 三
];
shapes.forEach((draw, i) => draw(60, 20 + i * (S + 14)));
const img = { d: new Uint8ClampedArray(W * H * 4), w: W, h: H };
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  let v = (((x + y) / 6) | 0) & 1 ? 235 : 20;
  for (let dy = -RING; dy <= RING && v !== 0 && v !== 255; dy++) for (let dx = -RING; dx <= RING; dx++) {
    const xx = x + dx, yy = y + dy;
    if (xx >= 0 && yy >= 0 && xx < W && yy < H && glyph[yy * W + xx] && dx * dx + dy * dy <= RING * RING) { v = 0; break; }
  }
  if (glyph[y * W + x]) v = 255;
  img.d.set([v, v, v, 255], (y * W + x) * 4);
}

const models = "models/ocr/";
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-cjk.onnx`))("white lettering in a thick black outline over busy art reads as its faces (工 王 十 三: the first and third read)", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(img, "japanese")).text).toMatch(/^工.\s?[十+]/); // PP-OCRv6 reads the plainly drawn cross as "+"
}, 60_000);
