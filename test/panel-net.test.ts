// The panel net's decode (src/panel-net.ts) on synthetic outputs: connected cores, median boxes, joining pieces of one panel, page scaling and clamping.
import { expect, test } from "bun:test";
import { decodePanels, PANEL_INPUT } from "../src/panel-net";
import type { Box } from "../src/pixels";

const H = PANEL_INPUT.h / PANEL_INPUT.stride, W = PANEL_INPUT.w / PANEL_INPUT.stride, N = H * W;
const output = () => new Float32Array(5 * N).fill(-10);

/** Paints a core rectangle of cells, each saying it belongs to `box` (sheet px). */
const core = (out: Float32Array, x1: number, y1: number, x2: number, y2: number, box: Box) => {
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) {
    const p = y * W + x, cx = (x + 0.5) * PANEL_INPUT.stride, cy = (y + 0.5) * PANEL_INPUT.stride;
    out[p] = 4;
    out[N + p] = (cx - box.x1) / 640; out[2 * N + p] = (cy - box.y1) / 640;
    out[3 * N + p] = (box.x2 - cx) / 640; out[4 * N + p] = (box.y2 - cy) / 640;
  }
};
const sorted = (boxes: Box[]) => [...boxes].sort((a, b) => a.x1 - b.x1 || a.y1 - b.y1);

test("decode makes a box per connected core from the median of its cells", () => {
  const out = output(), a = { x1: 40, y1: 40, x2: 160, y2: 160 }, b = { x1: 240, y1: 40, x2: 400, y2: 160 };
  core(out, 10, 10, 30, 30, a); core(out, 60, 10, 90, 30, b);
  expect(sorted(decodePanels(out, 480, 640))).toEqual(sorted([a, b]));
});

test("a small panel laid over a big one decodes as two boxes, the small one inside the big one", () => {
  const out = output(), big = { x1: 20, y1: 10, x2: 460, y2: 630 }, small = { x1: 160, y1: 180, x2: 340, y2: 460 };
  core(out, 5, 5, 115, 155, big); // the big panel's core, cut around the small one
  for (let y = 48; y < 112; y++) out.fill(-10, y * W + 39, y * W + 82);
  core(out, 41, 50, 79, 110, small);
  expect(sorted(decodePanels(out, 480, 640))).toEqual(sorted([big, small]));
});

test("two pieces of one panel cut apart by a small one join into its single box", () => {
  const out = output(), panel = { x1: 20, y1: 20, x2: 460, y2: 620 };
  core(out, 10, 10, 30, 80, panel); core(out, 90, 90, 110, 150, panel);
  expect(decodePanels(out, 480, 640)).toEqual([panel]);
});

test("boxes map from the 640 x 480 sheet back to page px, clamped to the page", () => {
  const out = output(), sheet = { x1: 40, y1: 60, x2: 560, y2: 300 };
  core(out, 20, 20, 100, 60, sheet);
  expect(decodePanels(out, 240, 320)).toEqual([{ x1: 20, y1: 30, x2: 240, y2: 150 }]); // scale 2, x2 280 clamped to 240
});
