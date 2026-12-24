// The balloon shape net: which pixels of a detected balloon are its inside, lettering included, outline and tail tip excluded. Our own small U-Net (MobileNetV3-small,
// trained on mayocream/manga-layout: licenses/BUBBLE-NET-NOTICE.txt), packaged as models/bubble-net.onnx and run in the detector workers, once per balloon.
import * as ort from "onnxruntime-web/wasm";
import { configureOrt, exclusive } from "./ort-wasm";
import { resize, type Rgba } from "./resample";
import { SHAPE_SIDE as SIDE, type Box } from "./pixels";

/** A crop of the page round a balloon, the balloon's detector box and its lettering boxes, all in crop px. */
export type ShapeJob = { crop: Rgba; box: Box; texts: Box[] };
/** The mask of a `ShapeJob`'s crop (1 = inside the balloon), row by row. */
export type ShapeFn = (job: ShapeJob) => Promise<Uint8Array>;
/** The net itself: its 1×5×`SIDE`×`SIDE` input to the logits of the interior channel (channel 0). */
export type ShapeNet = (input: Float32Array) => Promise<Float32Array>;

/** A pixel is inside from this logit: probability 0.5 (docs/cutoffs.md, "The balloon net"). */
const INSIDE = 0;

/** The net's input: the crop stretched to `SIDE`² (bilinear, not antialiased, as it was trained and judged) as RGB in 0..1, a channel of the balloon box and one of the lettering boxes. */
export function shapeInput({ crop, box, texts }: ShapeJob): Float32Array {
  const small = resize(crop, SIDE, SIDE).d, n = SIDE * SIDE, out = new Float32Array(5 * n);
  for (let p = 0; p < n; p++) for (let c = 0; c < 3; c++) out[c * n + p] = small[p * 4 + c]! / 255;
  const at = (v: number, side: number) => Math.round(Math.min(1, Math.max(0, v / side)) * SIDE);
  [[box], texts].forEach((boxes, k) => {
    for (const b of boxes) {
      const x1 = at(b.x1, crop.w), x2 = at(b.x2, crop.w);
      for (let y = at(b.y1, crop.h); y < at(b.y2, crop.h); y++) out.fill(1, (3 + k) * n + y * SIDE + x1, (3 + k) * n + y * SIDE + Math.max(x1, x2));
    }
  });
  return out;
}

/** `ShapeFn` over `net`: the logits are stretched back over the crop (bilinear, pixel centres) and cut at `INSIDE`. */
export const shaper = (net: ShapeNet): ShapeFn => async (job) => {
  const z = await net(shapeInput(job)), { w, h } = job.crop, mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(SIDE - 1, Math.max(0, ((y + 0.5) * SIDE) / h - 0.5)), y0 = Math.floor(fy), y1 = Math.min(SIDE - 1, y0 + 1), ay = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(SIDE - 1, Math.max(0, ((x + 0.5) * SIDE) / w - 0.5)), x0 = Math.floor(fx), x1 = Math.min(SIDE - 1, x0 + 1), ax = fx - x0;
      const top = z[y0 * SIDE + x0]! * (1 - ax) + z[y0 * SIDE + x1]! * ax, bottom = z[y1 * SIDE + x0]! * (1 - ax) + z[y1 * SIDE + x1]! * ax;
      if (top * (1 - ay) + bottom * ay >= INSIDE) mask[y * w + x] = 1;
    }
  }
  return mask;
};

export async function createBubbleNet(model: Uint8Array, wasmPaths?: string, module?: WebAssembly.Module): Promise<ShapeFn> {
  configureOrt(wasmPaths, module);
  const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
  return shaper(async (input) => (await exclusive(() => session.run({ input: new ort.Tensor("float32", input, [1, 5, SIDE, SIDE]) })))["logits"]!.data as Float32Array);
}
