// Run `bun tools/check-ocr-halo.ts` after build.ts has downloaded models/ocr.
// Synthetic 日口田王工 column: no copyrighted image or font. Normal unit tests remain model-free.
import { strict as assert } from "node:assert";
import { createOcr } from "../src/ocr";
const W = 130, H = 280, G = 44, T = 5, HALO = 5;
const glyph = new Uint8Array(W * H);
const rect = (x: number, y: number, w: number, h: number) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) glyph[j * W + i] = 1; };
const cx = 45, top0 = 20;
const shapes: ((x: number, y: number, s: number) => void)[] = [
  (x, y, s) => { rect(x, y, s, T); rect(x, y + s - T, s, T); rect(x, y, T, s); rect(x + s - T, y, T, s); rect(x, y + (s - T) / 2 | 0, s, T); }, // 日
  (x, y, s) => { rect(x, y, s, T); rect(x, y + s - T, s, T); rect(x, y, T, s); rect(x + s - T, y, T, s); }, // 口
  (x, y, s) => { rect(x, y, s, T); rect(x, y + s - T, s, T); rect(x, y, T, s); rect(x + s - T, y, T, s); rect(x + (s - T) / 2 | 0, y, T, s); rect(x, y + (s - T) / 2 | 0, s, T); }, // 田
  (x, y, s) => { rect(x, y, s, T); rect(x + (s - T) / 2 | 0, y, T, s); rect(x, y + (s - T) / 2 | 0, s, T); rect(x, y + s - T, s, T); }, // 王
  (x, y, s) => { rect(x, y, s, T); rect(x + (s - T) / 2 | 0, y, T, s); rect(x, y + s - T, s, T); }, // 工
];
const S = 34;
shapes.forEach((f, i) => f(cx, top0 + i * (S + 10), S));
const px = new Uint8ClampedArray(W * H * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  let v = 157;
  let halo = false;
  for (let dy = -HALO; dy <= HALO && !halo; dy++) for (let dx = -HALO; dx <= HALO; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < W && yy < H && glyph[yy * W + xx] && dx * dx + dy * dy <= HALO * HALO) { halo = true; break; } }
  if (halo) v = 255;
  if (glyph[y * W + x]) v = 15;
  const i = (y * W + x) * 4; px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
}
const ocr = createOcr(new URL("../models/ocr/", import.meta.url).href);
assert.equal((await ocr({ d: px, w: W, h: H }, "japanese")).text, "日口田王工");
console.log("Haloed vertical OCR: 日口田王工");
