// On-device AOT-GAN inpainting (manga-trained, zyddnys; weights stored as fp16, 11.7 MB). Single-thread WASM inside
// inpaint-worker.ts; one session is ~330–490 MB, so only a couple of dedicated workers load it.
import * as ort from "onnxruntime-web/wasm";
import { configureOrt, exclusive } from "./ort-wasm";

/** A crop to repaint: RGB bytes (3 per pixel) and a mask (1 = repaint). Sides are multiples of 8 and at least 72
 * (the net's reflection padding fails below that; inpaint.ts plans crops of 128+). */
export type InpaintJob = { rgb: Uint8Array; mask: Uint8Array; width: number; height: number };
export type InpaintFn = (job: InpaintJob) => Promise<Uint8Array>;

/** `wasmPaths`: where ort-wasm-simd-threaded.{mjs,wasm} live (the extension's ort/ dir). */
export async function createInpainter(model: Uint8Array, wasmPaths?: string, module?: WebAssembly.Module): Promise<InpaintFn> {
  configureOrt(wasmPaths, module);
  const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
  return async ({ rgb, mask, width: w, height: h }) => {
    const n = w * h, image = new Float32Array(3 * n);
    // the net takes [-1, 1] pixels with the hole zeroed, and the 0/1 mask
    for (let i = 0; i < n; i++) {
      const keep = mask[i] ? 0 : 1;
      for (let c = 0; c < 3; c++) image[c * n + i] = (rgb[i * 3 + c]! / 127.5 - 1) * keep;
    }
    const out = (await exclusive(() => session.run({
      image: new ort.Tensor("float32", image, [1, 3, h, w]),
      mask: new ort.Tensor("float32", Float32Array.from(mask), [1, 1, h, w]),
    }))).inpainted!.data as Float32Array;
    const res = new Uint8Array(3 * n);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) res[i * 3 + c] = Math.max(0, Math.min(255, Math.round((out[c * n + i]! + 1) * 127.5)));
    return res;
  };
}
