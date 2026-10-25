// On-device text/bubble detector (ogkalu/comic-text-and-bubble-detector, RT-DETR v4-s int8, 11 MB).
// Single-thread WASM (Firefox extensions have no SharedArrayBuffer); runs inside detector-worker.ts.
import * as ort from "onnxruntime-web/wasm";
import type { DetectFn } from "./pipeline";
import { configureOrt, exclusive } from "./ort-wasm";

/** `wasmPaths`: where ort-wasm-simd-threaded.{mjs,wasm} live (the extension's ort/ dir). */
export async function createDetector(model: Uint8Array, wasmPaths?: string, module?: WebAssembly.Module): Promise<DetectFn> {
  configureOrt(wasmPaths, module);
  const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
  return async (chw, w, h) => {
    const o = await exclusive(() => session.run({
      images: new ort.Tensor("float32", chw, [1, 3, 640, 640]),
      orig_target_sizes: new ort.Tensor("int64", BigInt64Array.from([BigInt(w), BigInt(h)]), [1, 2]),
    }));
    return { labels: o.labels!.data as BigInt64Array, boxes: o.boxes!.data as Float32Array, scores: o.scores!.data as Float32Array };
  };
}
