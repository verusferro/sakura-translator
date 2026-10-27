// Owns the two manga-ocr sessions (~0.5 GB of wasm heap together) and nothing else: terminating this worker gives it all back.
import * as ort from "onnxruntime-web/wasm";
import { configureOrt, exclusive } from "./ort-wasm";
import { greedy, pixels, SIZE } from "./manga-ocr";
import type { Img } from "./pipeline";

type Boot = { model: Uint8Array; decoder: Uint8Array; vocab: string; wasmPaths: string; wasm: WebAssembly.Module };
let read: Promise<(img: Img) => Promise<{ text: string; minP: number }>> | undefined;

async function init(m: Boot) {
  configureOrt(m.wasmPaths, m.wasm);
  // one after the other: building both at once raised the peak by the decoder's size
  const enc = await ort.InferenceSession.create(m.model, { executionProviders: ["wasm"] });
  const dec = await ort.InferenceSession.create(m.decoder, { executionProviders: ["wasm"] });
  const vocab = m.vocab.split("\n");
  return async (img: Img) => {
    const hidden = (await exclusive(() => enc.run({ pixel_values: new ort.Tensor("float32", pixels(img), [1, 3, SIZE, SIZE]) }))).last_hidden_state!;
    return greedy(async (ids) => {
      const r = await exclusive(() => dec.run({ input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]), encoder_hidden_states: hidden }));
      const lg = r.logits!, V = lg.dims[2]!;
      return (lg.data as Float32Array).subarray((ids.length - 1) * V, ids.length * V);
    }, vocab);
  };
}

self.onmessage = async (e: MessageEvent<Partial<Boot> & { id?: number; img?: Img }>) => {
  const m = e.data;
  if (m.model) { read = init(m as Boot); read.catch(() => undefined); return; } // the pool's boot message; a failed boot answers every job with its error
  try {
    postMessage({ id: m.id, ...(await (await read!)(m.img!)) });
  } catch (err) {
    postMessage({ id: m.id, error: String(err instanceof Error ? err.message : err) });
  }
};
