// Which pixels an erase of lettering over art must take: our own small U-Net (MobileNetV3-small, trained on mayocream/manga-layout: licenses/ERASE-MODELS-NOTICE.txt), packaged as
// inpaint/glyph.onnx. The net takes one 256×256 RGB picture and gives each pixel three logits: the letters' fill, the lettering with its outline, halo or glow (used here), and its outline. The first and last are not used: they tell the colours of plain thin lettering worse than style.ts.
import * as ort from "onnxruntime-web/wasm";
import { configureOrt, exclusive } from "./ort-wasm";
import { cut, resample, triangle } from "./resample";

/** The glyph mask (1 = lettering) of an RGB region of any size. */
export type SegFn = (job: { rgb: Uint8Array; width: number; height: number }) => Promise<Uint8Array>;
/** The net itself: a `SIDE`² picture (three planes of 0..1) to the logit of each of its pixels being lettering, outline and glow included. */
export type GlyphNet = (planes: Float32Array) => Promise<Float32Array>;

/** Side of the net's square input and output (a net contract). */
const SIDE = 256;
/**
 * A region is read in square windows, each scaled to `SIDE`: `share` 1.6 times the region's shorter side, so a column or a line keeps its letters large enough to be seen,
 * at least `min` 200 px (a smaller window blows the art up until strokes of it look like letters), each `step` 0.75 of a window after the last. Sizes, not pass/fail.
 */
const WINDOW = { share: 1.6, min: 200, step: 0.75 };
/** A pixel is lettering from this logit: probability 0.5, the net's own midpoint. */
const LETTER = 0;

/** Where the windows of `side` start along a length of `n`: at 0, evenly on, the last one flush with the end. */
function starts(n: number, side: number): number[] {
  const gaps = Math.max(0, Math.ceil((n - side) / (side * WINDOW.step)));
  return Array.from({ length: gaps + 1 }, (_, i) => gaps && Math.round(((n - side) * i) / gaps));
}

/** `SegFn` over `net`: a pixel is lettering when any window that holds it says so. */
export const segmenter = (net: GlyphNet): SegFn => async ({ rgb, width: W, height: H }) => {
  const d = new Uint8Array(W * H * 4), mask = new Uint8Array(W * H), side = Math.max(WINDOW.min, Math.round(WINDOW.share * Math.min(W, H))), w = Math.min(side, W), h = Math.min(side, H);
  for (let p = 0; p < W * H; p++) for (let c = 0; c < 3; c++) d[p * 4 + c] = rgb[p * 3 + c]!;
  // the longer side of the window fills the picture; what is left of the other stays black
  const k = SIDE / Math.max(w, h), nw = Math.max(1, Math.round(w * k)), nh = Math.max(1, Math.round(h * k)), kx = nw / w, ky = nh / h;
  for (const oy of starts(H, side)) for (const ox of starts(W, side)) {
    const small = resample(cut({ d, w: W, h: H }, ox, oy, ox + w, oy + h), nw, nh, triangle), planes = new Float32Array(3 * SIDE * SIDE);
    for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) for (let c = 0; c < 3; c++) planes[(c * SIDE + y) * SIDE + x] = small.d[(y * nw + x) * 4 + c]! / 255;
    const p = await net(planes);
    for (let y = 0; y < h; y++) {
      const fy = Math.min(nh - 1, Math.max(0, (y + 0.5) * ky - 0.5)), y0 = Math.floor(fy), y1 = Math.min(nh - 1, y0 + 1), ay = fy - y0;
      for (let x = 0; x < w; x++) {
        const fx = Math.min(nw - 1, Math.max(0, (x + 0.5) * kx - 0.5)), x0 = Math.floor(fx), x1 = Math.min(nw - 1, x0 + 1), ax = fx - x0;
        const row = (r: number) => p[r * SIDE + x0]! * (1 - ax) + p[r * SIDE + x1]! * ax;
        if (row(y0) * (1 - ay) + row(y1) * ay >= LETTER) mask[(oy + y) * W + ox + x] = 1;
      }
    }
  }
  return mask;
};

export async function createSeg(model: Uint8Array, wasmPaths?: string, module?: WebAssembly.Module): Promise<SegFn> {
  configureOrt(wasmPaths, module);
  const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
  return segmenter(async (planes) => ((await exclusive(() => session.run({ image: new ort.Tensor("float32", planes, [1, 3, SIDE, SIDE]) }))).logits!.data as Float32Array).subarray(SIDE * SIDE, 2 * SIDE * SIDE));
}
