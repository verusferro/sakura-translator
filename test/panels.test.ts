// panelFrames (src/panels.ts): the panels of a page from its gutters, in vertical-manga reading order. Synthetic pages only.
import { expect, test } from "bun:test";
import { panelFrames } from "../src/panels";

type Paint = [number, number, number, number, number][]; // x1, y1, x2, y2, grey level
const page = (paint: Paint, background = 255, width = 720, height = 720, rtl = true) => {
  const data = new Uint8ClampedArray(width * height * 4).fill(background);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  for (const [x1, y1, x2, y2, v] of paint) for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.fill(v, (y * width + x) * 4, (y * width + x) * 4 + 3);
  return panelFrames(data, width, height, rtl);
};
/** A panel: a block of ink with a lighter hole, so that its inside is not one flat colour. */
const panel = (x1: number, y1: number, x2: number, y2: number, v = 0): Paint => [[x1, y1, x2, y2, v], [x1 + 20, y1 + 20, x2 - 20, y2 - 20, 128]];
const centre = (b: { x1: number; y1: number; x2: number; y2: number }) => [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];

// Rows read top to bottom, a row right to left: the four panels of a two by two page are top right, top left, bottom right, bottom left.
test("the panels of a page are ordered rows first, each row right to left", () => {
  const frames = page([...panel(380, 20, 700, 340), ...panel(20, 20, 340, 340), ...panel(380, 380, 700, 700), ...panel(20, 380, 340, 700)]);
  expect(frames.map(centre)).toEqual([[540, 180], [180, 180], [540, 540], [180, 540]]);
});
// A page read left to right (the site's reading direction): the same rows, each row left to right, nested layouts by the same rule.
test("with rtl off the panels of a row are read left to right, rows still top to bottom", () => {
  const two = [...panel(380, 20, 700, 340), ...panel(20, 20, 340, 340), ...panel(380, 380, 700, 700), ...panel(20, 380, 340, 700)];
  expect(page(two, 255, 720, 720, false).map(centre)).toEqual([[180, 180], [540, 180], [180, 540], [540, 540]]);
  const tall = [...panel(380, 20, 700, 700), ...panel(20, 20, 340, 340), ...panel(20, 380, 340, 700)];
  expect(page(tall, 255, 720, 720, false).map(centre)).toEqual([[180, 180], [180, 540], [540, 360]]);
});
// A tall panel on the right beside two stacked ones on the left has no full-width gutter, so the page is cut into columns first: the tall one, then the stack top to bottom.
test("a tall panel beside two stacked ones is read first, the stack after it", () => {
  const frames = page([...panel(380, 20, 700, 700), ...panel(20, 20, 340, 340), ...panel(20, 380, 340, 700)]);
  expect(frames.map(centre)).toEqual([[540, 360], [180, 180], [180, 540]]);
});
// GUTTER_CELLS (2): a gutter one pixel wide on this page is a line, two are a gutter.
test("a gutter of two cells separates panels, one cell does not", () => {
  const two = (gap: number) => page([...panel(20, 20, 360 - gap, 700), ...panel(360, 20, 700, 700)]);
  expect(two(2)).toHaveLength(2);
  expect(two(1)).toHaveLength(0);
});
// MIN_PANEL (1.5% of the page): two bars of lettering side by side with white between them are not two panels.
test("white between two text columns is no gutter", () => {
  expect(page([[300, 100, 320, 220, 0], [340, 100, 360, 220, 0]])).toHaveLength(0);
  expect(page([[300, 100, 380, 400, 0], [420, 100, 500, 400, 0]])).toHaveLength(2); // two 80 x 300 blocks: 4.6% of the page each
});
test("a page whose gutters are black is cut too, and a page with no gutter has no panels", () => {
  expect(page([...panel(380, 20, 700, 700, 255), ...panel(20, 20, 340, 700, 255)], 0)).toHaveLength(2);
  expect(page([[0, 0, 720, 720, 128]])).toHaveLength(0);
});
