// The on-device eraser: LaMa-manga pruned for this extension (18 to 9 blocks, 512 to 384 channels; weights stored as fp16, 31 MB: licenses/ERASE-MODELS-NOTICE.txt),
// packaged. Single-thread WASM inside inpaint-worker.ts; one session is ~400 MB, so only a couple of dedicated workers load it.
import * as ort from "onnxruntime-web/wasm";
import { configureOrt, exclusive } from "./ort-wasm";

/** A crop to repaint: RGB bytes (3 per pixel) and a mask (1 = repaint). Sides are multiples of 16 (inpaint.ts `ALIGN`). */
export type InpaintJob = { rgb: Uint8Array; mask: Uint8Array; width: number; height: number };
export type InpaintFn = (job: InpaintJob) => Promise<Uint8Array>;

/** `wasmPaths`: where ort-wasm-simd-threaded.{mjs,wasm} live (the extension's ort/ dir). */
export async function createEraser(model: Uint8Array, wasmPaths?: string, module?: WebAssembly.Module): Promise<InpaintFn> {
  configureOrt(wasmPaths, module);
  const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
  return async ({ rgb, mask, width: w, height: h }) => {
    const n = w * h, image = new Float32Array(3 * n);
    // RGB 0-1 and the 0/1 mask; the graph empties the hole itself
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) image[c * n + i] = rgb[i * 3 + c]! / 255;
    const out = (await exclusive(() => session.run({
      image: new ort.Tensor("float32", image, [1, 3, h, w]),
      mask: new ort.Tensor("float32", Float32Array.from(mask), [1, 1, h, w]),
    }))).output!.data as Float32Array;
    const res = new Uint8Array(3 * n);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) res[i * 3 + c] = Math.max(0, Math.min(255, Math.round(out[c * n + i]! * 255)));
    return res;
  };
}
