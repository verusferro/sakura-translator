import * as ort from "onnxruntime-web/wasm";

declare global { var translatorOrtModule: WebAssembly.Module | undefined; }
/** Each worker owns its heap/sessions, but shares compiled code. The adapter feeds the Module through Emscripten's
 * instantiateWasm hook; ORT exposes custom glue modules through wasmPaths.mjs (no native WebAssembly API patch). */
export function configureOrt(wasmPaths?: string, module?: WebAssembly.Module): void {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  if (module && wasmPaths) {
    globalThis.translatorOrtModule = module;
    ort.env.wasm.wasmPaths = { mjs: new URL("../ort-loader.js", wasmPaths).href, wasm: `${wasmPaths}ort-wasm-simd-threaded.wasm` };
  } else if (wasmPaths) ort.env.wasm.wasmPaths = wasmPaths;
}

/** A queue: each job starts when the one before it has settled. */
export function serial() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const result = last.then(job);
    last = result.catch(() => undefined);
    return result;
  };
}
/** One `session.run` at a time per wasm instance (a worker, or the Bun process). ORT-web's `run` awaits between putting
 * its tensors on the wasm stack and reading the outputs back, so runs interleaved by concurrent callers, even on
 * different sessions, corrupt each other: an output comes back `null` and `run` throws "null is not an object". */
export const exclusive = serial();
