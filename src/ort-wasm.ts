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
