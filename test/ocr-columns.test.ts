import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createOcr } from "../src/ocr";

// Synthetic 日田王工 columns (no copyrighted art or font). The columns are set one blank pixel apart, as tightly
// leaded lettering is: the x-projection only dips between them and used to merge them into one 2-glyphs-per-cell strip.
const W = 130, H = 280, T = 5, S = 34;
const ink = new Uint8Array(W * H);
const rect = (x: number, y: number, w: number, h: number) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) ink[j * W + i] = 1; };
const frame = (x: number, y: number) => { rect(x, y, S, T); rect(x, y + S - T, S, T); rect(x, y, T, S); rect(x + S - T, y, T, S); };
const mid = (x: number, y: number) => rect(x, y + ((S - T) >> 1), S, T);
const shapes = [
  (x: number, y: number) => { frame(x, y); mid(x, y); },
  (x: number, y: number) => { frame(x, y); mid(x, y); rect(x + ((S - T) >> 1), y, T, S); },
  (x: number, y: number) => { rect(x, y, S, T); rect(x + ((S - T) >> 1), y, T, S); mid(x, y); rect(x, y + S - T, S, T); },
  (x: number, y: number) => { rect(x, y, S, T); rect(x + ((S - T) >> 1), y, T, S); rect(x, y + S - T, S, T); },
];
const LEFT = 30, RIGHT = LEFT + S + 1;
shapes.forEach((draw, i) => draw(LEFT, 20 + i * (S + 10)));
[...shapes].reverse().forEach((draw, i) => draw(RIGHT, 20 + i * (S + 10)));
const img = { d: new Uint8ClampedArray(W * H * 4), w: W, h: H };
for (let p = 0; p < W * H; p++) img.d.set(ink[p] ? [0, 0, 0, 255] : [255, 255, 255, 255], p * 4);
// the same page turned by `a` radians about its centre (nearest neighbour): columns that lean, as in a narration box set at an angle
const turned = (a: number) => {
  const c = Math.cos(a), s = Math.sin(a), out = { d: new Uint8ClampedArray(W * H * 4).fill(255), w: W, h: H };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const sx = Math.round(W / 2 + (x - W / 2) * c - (y - H / 2) * s), sy = Math.round(H / 2 + (x - W / 2) * s + (y - H / 2) * c);
    if (sx >= 0 && sx < W && sy >= 0 && sy < H && ink[sy * W + sx]) out.d.set([0, 0, 0, 255], (y * W + x) * 4);
  }
  return out;
};

const models = "models/ocr/";
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-cjk.onnx`))("columns one blank pixel apart are two columns, right one first", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(img, "japanese")).text).toBe("工王田日\n日田王工");
}, 60_000);
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-cjk.onnx`))("columns leaning 12° are read as the upright columns", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  for (const a of [0.2, -0.2]) expect((await ocr(turned(a), "japanese")).text, `${a} rad`).toBe("工王田日\n日田王工");
}, 60_000);
