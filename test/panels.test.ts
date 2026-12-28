// orderPanels (src/panels.ts): the reading order of the panel net's boxes. Synthetic boxes only.
import { expect, test } from "bun:test";
import { orderPanels } from "../src/panels";
import type { Box } from "../src/pixels";

const box = (x1: number, y1: number, x2: number, y2: number): Box => ({ x1, y1, x2, y2 });
const centre = (b: Box) => [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];

// Rows read top to bottom, a row right to left: the four panels of a two by two page are top right, top left, bottom right, bottom left.
test("the panels of a page are ordered rows first, each row right to left", () => {
  const panels = [box(380, 20, 700, 340), box(20, 20, 340, 340), box(380, 380, 700, 700), box(20, 380, 340, 700)];
  expect(orderPanels(panels).map(centre)).toEqual([[540, 180], [180, 180], [540, 540], [180, 540]]);
});
// A tall panel on the right beside two stacked ones on the left has no full-width split: the tall one, then the stack top to bottom.
test("a tall panel beside two stacked ones is read first, the stack after it", () => {
  const panels = [box(380, 20, 700, 700), box(20, 20, 340, 340), box(20, 380, 340, 700)];
  expect(orderPanels(panels).map(centre)).toEqual([[540, 360], [180, 180], [180, 540]]);
});
// A small panel laid over a bigger one is read right after its host.
test("an inset panel follows the bigger panel it lies in", () => {
  const host = box(20, 20, 700, 700), inset = box(300, 100, 500, 300);
  expect(orderPanels([inset, host])).toEqual([host, inset]);
});
// Slanted panels' upright boxes reach into each other's row a little; they still stand apart along the row.
test("slanted panels that overlap a little in height are still one row, right to left", () => {
  const right = box(370, 20, 700, 360), left = box(20, 50, 380, 330);
  expect(orderPanels([left, right]).map(centre)).toEqual([[535, 190], [200, 190]]);
});
// A page read left to right orders each row left to right (and a tall panel on the left beside a stack comes first).
test("with rtl off panels read left to right", () => {
  const row = [box(380, 20, 700, 340), box(20, 20, 340, 340), box(380, 380, 700, 700), box(20, 380, 340, 700)];
  expect(orderPanels(row, false).map(centre)).toEqual([[180, 180], [540, 180], [180, 540], [540, 540]]);
  const tall = [box(20, 20, 340, 700), box(380, 20, 700, 340), box(380, 380, 700, 700)];
  expect(orderPanels(tall, false).map(centre)).toEqual([[180, 360], [540, 180], [540, 540]]);
});
