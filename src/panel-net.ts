// The panel net: finds a comic page's panel boxes, our own small U-Net trained on 595 hand-checked comic pages (licenses/PANEL-NET-NOTICE.txt), packaged as
// models/panel-net.onnx and run in the detector workers, once per page that uses panels. Input (resample.ts `panelInput`, shared without onnxruntime): the page
// letterboxed at the top-left of a 640 × 480 sheet padded with 255, as training's `fit`. Output: a core-logit grid and four left/top/right/bottom distances.
import * as ort from "onnxruntime-web/wasm";
import { configureOrt, exclusive } from "./ort-wasm";
import { panelInput, PANEL_INPUT } from "./resample";
import type { Box } from "./pixels";
export { panelInput, PANEL_INPUT };
/** A core cell's logit is above this (probability above 0.5); the training `decode` cut. THIN: a continuum of logits around 0. */
const CORE_LOGIT = 0;
/** A connected core of fewer cells than this is noise; the training `decode` floor. */
const MIN_CELLS = 8;
/** Boxes of two cores at or above this IoU are pieces of one panel (cut apart by an inset) and join; the training `decode` cut. */
const JOIN_IOU = 0.7;

/** The panel net's input sheet and the page it was cut from (px). */
export type PanelJob = { input: Float32Array; w: number; h: number };
/** The net itself: its 1×1×640×480 input to the 1×5×160×120 output, channel 0 core logit, 1..4 left/top/right/bottom distances in units of 640. */
export type PanelNet = (input: Float32Array) => Promise<Float32Array>;
/** Decodes panel boxes in page px, clamped to the page. */
export type PanelFinder = (job: PanelJob) => Promise<Box[]>;

const median = (a: number[]) => {
  a.sort((x, y) => x - y);
  const n = a.length, m = n >> 1;
  return n & 1 ? a[m]! : (a[m - 1]! + a[m]!) / 2;
};

/**
 * The panels of a page from one output of the net: every connected core is a panel, its box the median of the boxes its cells give, in 640 × 480 sheet px;
 * pieces of one panel cut apart by a small panel laid over it decode to the same box (IoU at least `JOIN_IOU`) and join. Mapped back to `w` × `h` page px
 * (the inverse of `fit`) and clamped to the page.
 */
export function decodePanels(o: Float32Array, w: number, h: number): Box[] {
  const H = PANEL_INPUT.h / PANEL_INPUT.stride, W = PANEL_INPUT.w / PANEL_INPUT.stride, cells = H * W;
  const core = new Uint8Array(cells);
  for (let p = 0; p < cells; p++) core[p] = +(o[p]! > CORE_LOGIT);
  const seen = new Uint8Array(cells), stack: number[] = [], comps: number[][] = [];
  for (let p = 0; p < cells; p++) {
    if (!core[p] || seen[p]) continue;
    seen[p] = 1; stack.push(p);
    const comp: number[] = [];
    while (stack.length) {
      const q = stack.pop()!, x = q % W, y = (q / W) | 0;
      comp.push(q);
      for (const n of [x > 0 ? q - 1 : -1, x + 1 < W ? q + 1 : -1, y > 0 ? q - W : -1, y + 1 < H ? q + W : -1]) if (n >= 0 && core[n] && !seen[n]) { seen[n] = 1; stack.push(n); }
    }
    comps.push(comp);
  }
  const sheet = PANEL_INPUT.h;
  const found: Box[] = [];
  comps.sort((a, b) => b.length - a.length);
  for (const comp of comps) {
    if (comp.length < MIN_CELLS) continue;
    const l: number[] = [], t: number[] = [], r: number[] = [], b: number[] = [];
    for (const p of comp) {
      const cx = ((p % W) + 0.5) * PANEL_INPUT.stride, cy = (((p / W) | 0) + 0.5) * PANEL_INPUT.stride;
      l.push(cx - o[cells + p]! * sheet); t.push(cy - o[2 * cells + p]! * sheet);
      r.push(cx + o[3 * cells + p]! * sheet); b.push(cy + o[4 * cells + p]! * sheet);
    }
    const box: Box = { x1: median(l), y1: median(t), x2: median(r), y2: median(b) };
    if (found.every((q) => {
      const i = Math.max(0, Math.min(box.x2, q.x2) - Math.max(box.x1, q.x1)) * Math.max(0, Math.min(box.y2, q.y2) - Math.max(box.y1, q.y1));
      return i / ((box.x2 - box.x1) * (box.y2 - box.y1) + (q.x2 - q.x1) * (q.y2 - q.y1) - i + 1e-9) < JOIN_IOU;
    })) found.push(box);
  }
  const s = Math.min(PANEL_INPUT.h / h, PANEL_INPUT.w / w), clamp = (v: number, max: number) => Math.min(max, Math.max(0, v));
  return found.map((b) => ({ x1: clamp(b.x1 / s, w), y1: clamp(b.y1 / s, h), x2: clamp(b.x2 / s, w), y2: clamp(b.y2 / s, h) }));
}

export const finder = (net: PanelNet): PanelFinder => async ({ input, w, h }) => decodePanels(await net(input), w, h);

export async function createPanelNet(model: Uint8Array, wasmPaths?: string, module?: WebAssembly.Module): Promise<PanelFinder> {
  configureOrt(wasmPaths, module);
  const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
  return finder(async (input) => (await exclusive(() => session.run({ page: new ort.Tensor("float32", input, [1, 1, PANEL_INPUT.h, PANEL_INPUT.w]) })))["out"]!.data as Float32Array);
}
