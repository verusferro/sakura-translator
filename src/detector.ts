// On-device text/bubble detector (ogkalu/comic-text-and-bubble-detector, RT-DETR v4-s int8, 11 MB).
// Single-thread WASM: Firefox Android extensions have no WebGPU and no SharedArrayBuffer.
import * as ort from "onnxruntime-web/wasm";
import type { DetectFn } from "./pipeline";

/** `wasmPaths`: where ort-wasm-simd-threaded.{mjs,wasm} live (the extension's ort/ dir). */
export async function createDetector(model: Uint8Array, wasmPaths?: string): Promise<DetectFn> {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  if (wasmPaths) ort.env.wasm.wasmPaths = wasmPaths;
  const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
  return async (chw, w, h) => {
    // WASM runs on this thread and back-to-back tiles resume as microtasks, starving network callbacks and crop
    // encoding: an image's reads waited 16 s (and hit the 12 s read timeout) while later windows were detected
    await new Promise((res) => setTimeout(res, 0));
    const o = await session.run({
      images: new ort.Tensor("float32", chw, [1, 3, 640, 640]),
      orig_target_sizes: new ort.Tensor("int64", BigInt64Array.from([BigInt(w), BigInt(h)]), [1, 2]),
    });
    return { labels: o.labels!.data as BigInt64Array, boxes: o.boxes!.data as Float32Array, scores: o.scores!.data as Float32Array };
  };
}
