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

// One column of 咕 drawn from rectangles: 口 on the left, 古 (十 over 口) on the right, one blank pixel between the halves, so the x-projection dips to nothing there. The halves are
// narrower than the pitch of the glyphs down the column (49 px over 28), which is how they are told from two columns.
const gu = () => {
  const w = 120, h = 260, t = 8, mark = new Uint8Array(w * h);
  const rect = (x: number, y: number, rw: number, rh: number) => { for (let j = y; j < y + rh; j++) for (let i = x; i < x + rw; i++) mark[j * w + i] = 1; };
  const frame = (x: number, y: number, fw: number, fh: number) => { rect(x, y, fw, t); rect(x, y + fh - t, fw, t); rect(x, y, t, fh); rect(x + fw - t, y, t, fh); };
  for (let i = 0; i < 4; i++) {
    const x = 36, y = 12 + i * 52;
    frame(x, y + 4, 17, 38);
    rect(x + 18, y + 14, 28, t); rect(x + 28, y, t, 26); frame(x + 18, y + 24, 28, 22);
  }
  const s = { d: new Uint8ClampedArray(w * h * 4), w, h };
  for (let p = 0; p < w * h; p++) s.d.set(mark[p] ? [0, 0, 0, 255] : [255, 255, 255, 255], p * 4);
  return s;
};
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-cjk.onnx`))("the halves of a left-right glyph a blank pixel apart are one column, not two", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(gu(), "japanese")).text).toBe("咕咕咕咕");
}, 60_000);

// A bold column among body columns (a shout beside a paragraph, one detector box round both): the crop's glyph pitch is the body's, and the bold glyphs, three times as wide, were cut into thirds and read as junk.
// Each column is read at its own glyph size and pitch. Synthetic 日田王工 again: one column at 3x the size left of two columns of the usual one.
const mixed = () => {
  const w = 330, h = 420, mark = new Uint8Array(w * h);
  const draw = (x: number, y: number, s: number, t: number, shape: number) => {
    const rect = (rx: number, ry: number, rw: number, rh: number) => { for (let j = ry; j < ry + rh; j++) for (let i = rx; i < rx + rw; i++) mark[j * w + i] = 1; };
    const frame = () => { rect(x, y, s, t); rect(x, y + s - t, s, t); rect(x, y, t, s); rect(x + s - t, y, t, s); };
    const mid = () => rect(x, y + ((s - t) >> 1), s, t);
    if (shape === 0) { frame(); mid(); }
    else if (shape === 1) { frame(); mid(); rect(x + ((s - t) >> 1), y, t, s); }
    else if (shape === 2) { rect(x, y, s, t); rect(x + ((s - t) >> 1), y, t, s); mid(); rect(x, y + s - t, s, t); }
    else { rect(x, y, s, t); rect(x + ((s - t) >> 1), y, t, s); rect(x, y + s - t, s, t); }
  };
  for (let i = 0; i < 4; i++) {
    draw(20, 20 + i * 100, 90, 15, i); // the bold column, left
    draw(200, 20 + i * 44, 34, 5, 3 - i); // the body columns, right: 工王田日 on the right
    draw(240, 20 + i * 44, 34, 5, i);
  }
  const s = { d: new Uint8ClampedArray(w * h * 4), w, h };
  for (let p = 0; p < w * h; p++) s.d.set(mark[p] ? [0, 0, 0, 255] : [255, 255, 255, 255], p * 4);
  return s;
};
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-cjk.onnx`))("a column of lettering three times the body's size is read at its own pitch, not the body's", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  expect((await ocr(mixed(), "japanese")).text).toBe("日田王工\n工王田日\n日田王工");
}, 60_000);
