import { afterEach, expect, test, spyOn } from "bun:test";
import { existsSync } from "node:fs";
import * as ort from "onnxruntime-web/wasm";
import { createOcr } from "../src/ocr";
import { runShared, type Config, type Factory } from "../src/ort-loader";
import { configureOrt, exclusive } from "../src/ort-wasm";

// hand-written wasm: an empty module, `f() -> 42`, and one importing env.x
const HEAD = [0, 97, 115, 109, 1, 0, 0, 0];
const EMPTY = Uint8Array.from(HEAD);
const ANSWER = Uint8Array.from([...HEAD, 1, 5, 1, 0x60, 0, 1, 0x7f, 3, 2, 1, 0, 7, 5, 1, 1, 0x66, 0, 0, 10, 6, 1, 4, 0, 0x41, 42, 0x0b]);
const NEEDS_IMPORT = Uint8Array.from([...HEAD, 1, 4, 1, 0x60, 0, 0, 2, 9, 1, 3, 0x65, 0x6e, 0x76, 1, 0x78, 0, 0]);

type Instantiated = { instance: WebAssembly.Instance; module: WebAssembly.Module };
// ORT's Emscripten glue: the hook runs inside a Promise executor and wasm init ends with done(instance, module)
const emscripten = (imports: Parameters<NonNullable<Config["instantiateWasm"]>>[0]): Factory => (config) => new Promise<Instantiated>((resolve) => config.instantiateWasm!(imports, (instance, module) => resolve({ instance, module })));

afterEach(() => { globalThis.translatorOrtModule = undefined; ort.env.wasm.wasmPaths = undefined; });

test("configureOrt points ORT at the loader only when a module is shared, and leaves WebAssembly alone", async () => {
  const module = await WebAssembly.compile(EMPTY), instantiate = WebAssembly.instantiate;
  configureOrt("moz-extension://translator/ort/", module);
  expect(ort.env.wasm.wasmPaths).toEqual({ mjs: "moz-extension://translator/ort-loader.js", wasm: "moz-extension://translator/ort/ort-wasm-simd-threaded.wasm" });
  expect(globalThis.translatorOrtModule).toBe(module);
  expect(WebAssembly.instantiate).toBe(instantiate);
  expect(ort.env.wasm.numThreads).toBe(1);
  configureOrt("/plain/ort/");
  expect(ort.env.wasm.wasmPaths).toBe("/plain/ort/");
});

test("the loader instantiates the shared Module and hands (instance, module) to the Emscripten callback", async () => {
  const module = await WebAssembly.compile(ANSWER);
  const got = await runShared(emscripten({}), {}, module) as Instantiated;
  expect(got.module).toBe(module);
  expect((got.instance.exports.f as () => number)()).toBe(42);
  // two workers' instances of one Module are independent
  const other = await runShared(emscripten({}), {}, module) as Instantiated;
  expect(other.instance).not.toBe(got.instance);
});

test("a missing or non-Module value rejects instead of falling back to compiling the .wasm", async () => {
  let called = false;
  const factory = () => { called = true; return Promise.resolve(); };
  for (const bad of [undefined, null, EMPTY, {}]) await expect(runShared(factory, {}, bad)).rejects.toThrow("compiled WebAssembly.Module");
  expect(called).toBe(false);
});

test("instantiation failures reach the factory's caller", async () => {
  const module = await WebAssembly.compile(NEEDS_IMPORT);
  await expect(runShared(emscripten({}), {}, module)).rejects.toThrow(); // env.x not provided: link error
  const ok = await runShared(emscripten({ env: { x: () => undefined } }), {}, module) as Instantiated;
  expect(ok.module).toBe(module);
  await expect(runShared(() => Promise.reject(new Error("factory failed")), {}, module)).rejects.toThrow("factory failed");
});

test("the packaged ORT 1.30 glue runs on the shared Module", async () => {
  const wasm = await Bun.file("node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm").arrayBuffer();
  // the packaged glue, exactly as ort-loader.js imports it at runtime (it is a copied file, not part of the bundle)
  const { default: ortFactory }: { default: Factory } = await import(new URL("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs", import.meta.url).href);
  const rt = await runShared(ortFactory, { numThreads: 1 }, await WebAssembly.compile(wasm)) as { _malloc(n: number): number; _free(p: number): void; _OrtInit: unknown };
  expect(typeof rt._OrtInit).toBe("function");
  const p = rt._malloc(64);
  expect(p).toBeGreaterThan(0);
  rt._free(p);
}, 30_000);

const models = "models/ocr/";
test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-latin.onnx`))("a failed OCR warm-up is not cached: the next warm-up rebuilds the sessions", async () => {
  const real = globalThis.fetch;
  let broken = true;
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (broken) throw new Error("offline");
    return new Response(Bun.file(`${models}${String(url).replace("http://ocr/", "")}`));
  }) as typeof fetch;
  try {
    const ocr = createOcr("http://ocr/");
    await expect(ocr.warm("latin")).rejects.toThrow("offline");
    broken = false;
    await ocr.warm("latin");
    // the retry is complete: ORT sessions for both models exist, so a third warm-up builds nothing (no fetch needed)
    broken = true;
    await ocr.warm("latin");
  } finally { globalThis.fetch = real; }
}, 30_000);

const sheet = (w: number, h: number, mark = 0) => {
  const d = new Uint8ClampedArray(w * h * 4).fill(255);
  d.fill(0, mark * 4, mark * 4 + 3);
  return { d, w, h };
};
/** "HELLE" in block letters, black on white. */
const word = (() => {
  const img = sheet(300, 90), T = 6, S = 40, bar = (x: number, y: number, w: number, h: number) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) img.d.fill(0, (j * 300 + i) * 4, (j * 300 + i) * 4 + 3); };
  for (const [k, c] of [..."HELLE"].entries()) {
    const x = 16 + k * 56;
    bar(x, 25, T, S);
    if (c === "H") { bar(x + S - T, 25, T, S); bar(x, 42, S, T); }
    if (c === "E") { bar(x, 25, S, T); bar(x, 42, S - 6, T); }
    if (c !== "H") bar(x, 25 + S - T, S, T);
  }
  return img;
})();

test.skipIf(!existsSync(`${models}spotter.onnx`) || !existsSync(`${models}rec-cjk.onnx`))("a Korean reader that failed to load is loaded again, and meanwhile the others still name a crop's language", async () => {
  const real = globalThis.fetch, warn = spyOn(console, "warn").mockImplementation(() => {});
  let broken = true;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const file = String(url).replace("http://ocr/", "");
    if (broken && file === "spotter.onnx") throw new Error("offline");
    return new Response(Bun.file(`${models}${file}`));
  }) as typeof fetch;
  try {
    const ocr = createOcr("http://ocr/");
    await expect(ocr(sheet(64, 32), "korean")).rejects.toThrow("offline");
    // nothing else names a blank crop: an error, not a blank reading; a Latin word is still named
    await expect(ocr(sheet(64, 32), "auto")).rejects.toThrow("offline");
    expect((await ocr(word, "auto")).text).toStartWith("latin\n");
    broken = false;
    expect((await ocr(sheet(64, 32), "korean")).text).toBe("");
  } finally { globalThis.fetch = real; warn.mockRestore(); }
}, 30_000);

test.skipIf(!existsSync(`${models}det.onnx`) || !existsSync(`${models}rec-latin.onnx`))("crops waiting for their turn hold no input tensor", async () => {
  const ocr = createOcr(new URL(`../${models}`, import.meta.url).href);
  await ocr.warm("latin");
  const crops = Array.from({ length: 12 }, (_, i) => sheet(960, 320, i)), gate = Promise.withResolvers<void>(), held = exclusive(() => gate.promise);
  const before = process.memoryUsage().arrayBuffers, reads = crops.map((c) => ocr(c, "latin"));
  await Bun.sleep(200);
  const grew = process.memoryUsage().arrayBuffers - before;
  gate.resolve();
  await Promise.all([held, ...reads]);
  expect(grew).toBeLessThan(22e6); // 12 detector inputs are 44 MB
}, 60_000);

test("exclusive starts a job only after the previous one settles, and a rejected job does not block the next", async () => {
  const log: string[] = [], gates = [1, 2, 3].map(() => Promise.withResolvers<void>());
  const flush = async () => { for (let i = 0; i < 8; i++) await null; };
  const job = (n: number) => exclusive(async () => {
    log.push(`start ${n}`);
    await gates[n - 1]!.promise;
    log.push(`end ${n}`);
    if (n === 1) throw new Error("job 1");
    return n;
  });
  const settled = Promise.allSettled([job(1), job(2), job(3)]);
  await flush();
  expect(log).toEqual(["start 1"]);
  gates[0]!.resolve();
  await flush();
  expect(log).toEqual(["start 1", "end 1", "start 2"]);
  gates[1]!.resolve(); gates[2]!.resolve();
  const results = await settled;
  expect(log).toEqual(["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
  expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
});
