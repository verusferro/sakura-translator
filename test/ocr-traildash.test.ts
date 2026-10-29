import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createOcr } from "../src/ocr";

// Synthetic 日田王工 columns (no copyrighted art or font) with a thin line ― the detector leaves out of every box, as a sentence that
// goes on in the next balloon ends: as a column of its own one column spacing past the last column (columns set a pixel apart), or hanging under a column.
const W = 200, H = 280, T = 5, S = 34, STEP = S + 10, TOP = 20;
const shapes = [
  (rect: Rect, x: number, y: number) => { rect(x, y, S, T); rect(x, y + S - T, S, T); rect(x, y, T, S); rect(x + S - T, y, T, S); rect(x, y + ((S - T) >> 1), S, T); },
  (rect: Rect, x: number, y: number) => { rect(x, y, S, T); rect(x, y + S - T, S, T); rect(x, y, T, S); rect(x + S - T, y, T, S); rect(x, y + ((S - T) >> 1), S, T); rect(x + ((S - T) >> 1), y, T, S); },
  (rect: Rect, x: number, y: number) => { rect(x, y, S, T); rect(x + ((S - T) >> 1), y, T, S); rect(x, y + ((S - T) >> 1), S, T); rect(x, y + S - T, S, T); },
  (rect: Rect, x: number, y: number) => { rect(x, y, S, T); rect(x + ((S - T) >> 1), y, T, S); rect(x, y + S - T, S, T); },
];
type Rect = (x: number, y: number, w: number, h: number) => void;
const LEFT = 100, RIGHT = LEFT + S + 1, SPACING = S + 1;
/** Two columns, plus the given bars (x, y, length, thickness: 4 px unless given). */
function page(bars: [number, number, number, number?][]) {
  const ink = new Uint8Array(W * H);
  const rect: Rect = (x, y, w, h) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) ink[j * W + i] = 1; };
  shapes.forEach((draw, i) => draw(rect, LEFT, TOP + i * STEP));
  [...shapes].reverse().forEach((draw, i) => draw(rect, RIGHT, TOP + i * STEP));
  for (const [x, y, l, t] of bars) rect(x, y, t ?? 4, l);
  const d = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p++) d.set(ink[p] ? [0, 0, 0, 255] : [255, 255, 255, 255], p * 4);
  return { d, w: W, h: H };
}

const models = "models/ocr/";
const have = existsSync(`${models}det.onnx`) && existsSync(`${models}rec-cjk.onnx`);
const ocr = have ? createOcr(new URL(`../${models}`, import.meta.url).href) : undefined;
const read = async (bars: [number, number, number, number?][]) => (await ocr!(page(bars), "japanese")).text;
const END = TOP + 3 * STEP + S; // the last glyph's bottom edge
const BEYOND = LEFT - SPACING + S / 2 - 2; // x of a dash column one spacing past the last column

test.skipIf(!have)("a dash beyond the last column, one column spacing off and level with the text, ends it", async () => {
  expect(await read([])).toBe("工王田日\n日田王工");
  expect(await read([[BEYOND, TOP + 5, 90]])).toBe("工王田日\n日田王工―");
}, 60_000);
test.skipIf(!have)("a dash hanging under the last glyph of a column ends it", async () => {
  expect(await read([[LEFT + S / 2 - 2, END + 14, 60]])).toBe("工王田日\n日田王工―");
}, 60_000);
test.skipIf(!have)("a line that is not clearly part of the text is left out: off the column spacing, two candidates, too short or long, a hairline", async () => {
  expect(await read([[BEYOND + 1, TOP + 5, 90, 1]])).toBe("工王田日\n日田王工");
  expect(await read([[BEYOND - 22, TOP + 5, 90]])).toBe("工王田日\n日田王工");
  expect(await read([[BEYOND, TOP + 5, 90], [LEFT + S / 2 - 2, END + 14, 60]])).toBe("工王田日\n日田王工");
  expect(await read([[BEYOND, TOP + 5, 30]])).toBe("工王田日\n日田王工");
  expect(await read([[BEYOND, TOP + 5, 140]])).toBe("工王田日\n日田王工");
}, 60_000);
