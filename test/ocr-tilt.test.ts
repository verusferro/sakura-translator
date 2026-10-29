import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createOcr } from "../src/ocr";

// Synthetic block letters (no copyrighted art or font), three tightly leaded lines turned by 0.2 rad (11°) about the page centre, as a stream chat or a tilted caption is:
// read upright, the boxes of a line overlap the lines above and below and the rows run together; levelled first, each line is read.
const W = 520, H = 420, T = 6, S = 40;
const ink = new Uint8Array(W * H);
const rect = (x: number, y: number, w: number, h: number) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) ink[j * W + i] = 1; };
const letters: Record<string, (x: number, y: number) => void> = {
  H: (x, y) => { rect(x, y, T, S); rect(x + S - T, y, T, S); rect(x, y + ((S - T) >> 1), S, T); },
  E: (x, y) => { rect(x, y, T, S); rect(x, y, S, T); rect(x, y + ((S - T) >> 1), S - 6, T); rect(x, y + S - T, S, T); },
  L: (x, y) => { rect(x, y, T, S); rect(x, y + S - T, S, T); },
};
["HELLE", "LEHEL", "HELLE"].forEach((line, row) => [...line].forEach((ch, i) => letters[ch]!(60 + i * (S + 12), 80 + row * (S + 10))));
const turned = (a: number) => {
  const c = Math.cos(a), s = Math.sin(a), d = new Uint8ClampedArray(W * H * 4).fill(255);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const sx = Math.round(W / 2 + (x - W / 2) * c + (y - H / 2) * s), sy = Math.round(H / 2 - (x - W / 2) * s + (y - H / 2) * c);
    if (sx >= 0 && sx < W && sy >= 0 && sy < H && ink[sy * W + sx]) d.set([10, 10, 10, 255], (y * W + x) * 4);
  }
  return { d, w: W, h: H };
};

const models = "models/ocr/";
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-latin.onnx`))("lines turned by 0.2 rad are levelled and read line by line", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(turned(0.2), "latin")).text).toBe("HELLE\nLEHEL\nHELLE");
}, 60_000);
