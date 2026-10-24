// Loaded through ORT's supported env.wasm.wasmPaths.mjs override (ort-wasm.ts sets it). The packaged Emscripten runtime
// stays intact; only its instantiateWasm hook is supplied, so each worker instantiates the Module that the background
// page compiled once. Written against onnxruntime-web 1.30's glue: it calls config.instantiateWasm(imports, done) inside
// a Promise executor and finishes wasm init with done(instance, module). A version that renames the hook fails wasm init
// (ORT's session creation rejects); nothing here works around that.
type Imports = ConstructorParameters<typeof WebAssembly.Instance>[1];
export type Config = { numThreads?: number; instantiateWasm?: (imports: Imports, done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) => unknown };
export type Factory = (config: Config) => Promise<unknown>;
declare global { var translatorOrtModule: WebAssembly.Module | undefined; }

/** Run `factory` (ORT's Emscripten factory) with `module` as its code. A missing or non-Module value, an instantiation
 * failure (bad imports) and a failing factory all reject: there is no silent fallback to compiling the .wasm again. */
export function runShared(factory: Factory, config: Config, module: unknown): Promise<unknown> {
  if (!(module instanceof WebAssembly.Module)) return Promise.reject(new Error("ORT loader: the worker was not given a compiled WebAssembly.Module"));
  config.instantiateWasm = (imports, done) => {
    const instance = new WebAssembly.Instance(module, imports);
    done(instance, module);
    return instance.exports;
  };
  return factory(config);
}

export default async function load(config: Config): Promise<unknown> {
  // build.ts copies the packaged runtime to ort/ beside this bundle; it is a runtime-known file, not bundled
  const url = new URL("ort/ort-wasm-simd-threaded.mjs", import.meta.url).href;
  const factory = (await import(url)).default as Factory;
  return runShared(factory, config, globalThis.translatorOrtModule);
}
