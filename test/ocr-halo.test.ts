import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cleanWins, createOcr, enclosedFaces } from "../src/ocr";

// Synthetic 日口田王工 column (no copyrighted art or font): black glyphs in a thick white halo on a dark gradient, the glyph less than INK from the surface
// on most of the gradient, so the polarity test cannot tell the glyph from the surface and the halo reads as the lettering.
const W = 130, H = 280, T = 7, S = 36, RING = 6;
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
shapes.forEach((draw, i) => draw(45, 20 + i * (S + 14)));
const halo = new Uint8Array(W * H);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  for (let dy = -RING; dy <= RING && !halo[y * W + x]; dy++) for (let dx = -RING; dx <= RING; dx++) {
    const xx = x + dx, yy = y + dy;
    if (xx >= 0 && yy >= 0 && xx < W && yy < H && glyph[yy * W + xx] && dx * dx + dy * dy <= RING * RING) { halo[y * W + x] = 1; break; }
  }
}
const img = { d: new Uint8ClampedArray(W * H * 4), w: W, h: H };
for (let p = 0; p < W * H; p++) {
  const v = glyph[p] ? 0 : halo[p] ? 255 : 20 + 50 * (((p / W) | 0) / H); // the surface runs from 20 at the top to 70 at the bottom
  img.d.set([v, v, v, 255], p * 4);
}

// The same lettering in two tight columns (日田王工 / 工王田日, set 14 px apart): the halo of one column touches the other's, so the crop reads as nothing until the halo's faces are read.
const cols = { d: new Uint8ClampedArray(W * H * 4), w: W, h: H };
{
  const g = new Uint8Array(W * H);
  const box = (x: number, y: number, w: number, h: number) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) g[j * W + i] = 1; };
  const gframe = (x: number, y: number) => { box(x, y, S, T); box(x, y + S - T, S, T); box(x, y, T, S); box(x + S - T, y, T, S); };
  const gmid = (x: number, y: number) => box(x, y + ((S - T) >> 1), S, T);
  const gshapes = [
    (x: number, y: number) => { gframe(x, y); gmid(x, y); },
    (x: number, y: number) => { gframe(x, y); gmid(x, y); box(x + ((S - T) >> 1), y, T, S); },
    (x: number, y: number) => { box(x, y, S, T); box(x + ((S - T) >> 1), y, T, S); gmid(x, y); box(x, y + S - T, S, T); },
    (x: number, y: number) => { box(x, y, S, T); box(x + ((S - T) >> 1), y, T, S); box(x, y + S - T, S, T); },
  ];
  gshapes.forEach((draw, i) => draw(25, 20 + i * (S + 12)));
  [...gshapes].reverse().forEach((draw, i) => draw(25 + S + 14, 20 + i * (S + 12)));
  for (let p = 0; p < W * H; p++) {
    const y = (p / W) | 0, x = p % W;
    let near = false;
    for (let dy = -RING; dy <= RING && !near; dy++) for (let dx = -RING; dx <= RING; dx++) if (g[(y + dy) * W + x + dx] && dx * dx + dy * dy <= RING * RING && y + dy >= 0 && y + dy < H && x + dx >= 0 && x + dx < W) { near = true; break; }
    const v = g[p] ? 0 : near ? 255 : 25 + 55 * (y / H);
    cols.d.set([v, v, v, 255], p * 4);
  }
}

const models = "models/ocr/";
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-cjk.onnx`))("black glyphs in a thick white halo on a dark gradient read as the glyphs", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(img, "japanese")).text).toBe("日口田王工");
}, 60_000);

test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-cjk.onnx`))("two columns of black glyphs in a white halo on a dark gradient read right column first", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(cols, "japanese")).text).toBe("工王田日\n日田王工");
}, 60_000);

test("a faces reading of digits or Latin letters alone never replaces the kept reading, however much mass it holds", () => {
  const sure = { sum: 3.9, n: 4 };
  expect(cleanWins(sure, "0000", 0)).toBe(false);
  expect(cleanWins(sure, "NK", 0)).toBe(false);
  expect(cleanWins(sure, "日口田王", 0)).toBe(true);
  expect(cleanWins(sure, "!!", 0)).toBe(true); // marks are no junk: an exclamation is lettering
  expect(cleanWins(sure, "日口田王", 3.9)).toBe(false); // more mass than the kept reading's
  expect(cleanWins({ sum: 1.2, n: 2 }, "日口", 0)).toBe(true);
  expect(cleanWins({ sum: 1.0, n: 2 }, "日口", 0)).toBe(false); // under CLEAN_FLOOR on average
});

test("a faces reading sure of every glyph replaces a held one with an unsure glyph, however much mass the held one holds", () => {
  // zh-b1 p119's 但是 over a column of dots: the outlined faces read 伯旨正……· (6 cells, weakest glyph 0.65, mass 4.8), the halo faces 但是 / … (weakest 0.94, mass 2.9), the kept reading held 2.4
  const garbage = { stat: { sum: 4.8, n: 6, min: 0.65 }, floor: 2.4 }, sure = { sum: 2.9, n: 3, min: 0.94 };
  expect(cleanWins(sure, "但是\n…", 4.8)).toBe(false); // by mass alone it loses
  expect(cleanWins(sure, "但是\n…", 4.8, garbage)).toBe(true);
  expect(cleanWins(sure, "但是\n…", 4.8, { ...garbage, floor: 3.1 })).toBe(false); // it still has to beat the kept reading
  expect(cleanWins(sure, "但是\n…", 4.8, { stat: { sum: 4.8, n: 6, min: 0.9 }, floor: 2.4 })).toBe(false); // the held one is sure too: mass decides
  expect(cleanWins({ sum: 2.9, n: 3, min: 0.7 }, "但是\n…", 4.8, garbage)).toBe(false); // an unsure replacement
  expect(cleanWins({ sum: 0.94, n: 1, min: 0.94 }, "三", 1.86, { stat: { sum: 1.86, n: 3, min: 0.32 }, floor: 0 })).toBe(false); // one glyph is a fragment, not a reading
});

test("the paper inside a frame is no face: what a halo encloses must be a small part of the crop, as glyphs are", () => {
  // a 100 x 100 sign: a thick dark frame on pale paper, the pale inside the frame most of the crop
  const sign = { d: new Uint8ClampedArray(100 * 100 * 4), w: 100, h: 100 };
  for (let y = 0; y < 100; y++) for (let x = 0; x < 100; x++) {
    const frame = Math.min(x, y, 99 - x, 99 - y) >= 8 && Math.min(x, y, 99 - x, 99 - y) < 14;
    const v = frame ? 20 : 230;
    sign.d.set([v, v, v, 255], (y * 100 + x) * 4);
  }
  expect(enclosedFaces(sign)).toBeUndefined();
  expect(enclosedFaces(img)).toBeDefined(); // the halo's glyphs are a few percent of the crop
});
