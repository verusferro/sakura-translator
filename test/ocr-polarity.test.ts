import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createOcr } from "../src/ocr";

// Synthetic 日口田王工 column (no copyrighted art or font), drawn with a halo ring around the strokes.
const W = 130, H = 280, T = 5, S = 34, RING = 5;
const glyph = new Uint8Array(W * H);
const rect = (x: number, y: number, w: number, h: number) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) glyph[j * W + i] = 1; };
const frame = (x: number, y: number) => { rect(x, y, S, T); rect(x, y + S - T, S, T); rect(x, y, T, S); rect(x + S - T, y, T, S); };
const mid = (x: number, y: number) => rect(x, y + ((S - T) >> 1), S, T);
const shapes = [
  (x: number, y: number) => { frame(x, y); mid(x, y); },
  (x: number, y: number) => frame(x, y),
  (x: number, y: number) => { frame(x, y); mid(x, y); rect(x + ((S - T) >> 1), y, T, S); },
  (x: number, y: number) => { rect(x, y, S, T); rect(x + ((S - T) >> 1), y, T, S); mid(x, y); rect(x, y + S - T, S, T); },
  (x: number, y: number) => { rect(x, y, S, T); rect(x + ((S - T) >> 1), y, T, S); rect(x, y + S - T, S, T); },
];
shapes.forEach((draw, i) => draw(45, 20 + i * (S + 10)));
const ring = new Uint8Array(W * H);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  for (let dy = -RING; dy <= RING && !ring[y * W + x]; dy++) for (let dx = -RING; dx <= RING; dx++) {
    const xx = x + dx, yy = y + dy;
    if (xx >= 0 && yy >= 0 && xx < W && yy < H && glyph[yy * W + xx] && dx * dx + dy * dy <= RING * RING) { ring[y * W + x] = 1; break; }
  }
}
/** `face` on `halo` ring on `surface`; the ring's whole bounding disc is painted, the strokes on top. */
const render = (surface: number, halo: number, face: number) => {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p++) { const v = glyph[p] ? face : ring[p] ? halo : surface; d.set([v, v, v, 255], p * 4); }
  return { d, w: W, h: H };
};

const models = "models/ocr/";
const cases: [string, number, number, number][] = [
  ["white text, dark outline, mid-gray art (the outline is the stronger side)", 157, 15, 250],
  ["black text, white halo, dark-gray art (the halo is the stronger side)", 90, 255, 15],
  ["black text, white halo, mid-gray art", 157, 255, 15],
  ["white text on a black balloon (outline invisible)", 0, 0, 255],
];
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-cjk.onnx`))("outlined lettering reads as its face, whichever side of the surface the outline is stronger on", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  for (const [name, surface, halo, face] of cases) expect((await ocr(render(surface, halo, face), "japanese")).text, name).toBe("日口田王工");
}, 60_000);
