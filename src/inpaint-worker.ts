// One AOT inpainting session per worker (a few of these at most: ~330–490 MB each). Jobs: see InpaintJob.
import { createInpainter, type InpaintFn, type InpaintJob } from "./aot";

let run: Promise<InpaintFn> | undefined;
self.onmessage = async (e: MessageEvent<{ model?: Uint8Array; wasm?: WebAssembly.Module; wasmPaths?: string; id?: number; job?: InpaintJob }>) => {
  const m = e.data;
  if (m.model) {
    const start = performance.now();
    run = createInpainter(m.model, m.wasmPaths, m.wasm);
    void run.then(() => performance.measure("translator:inpaint boot", { start })).catch(() => undefined);
    return;
  }
  const start = performance.now();
  try {
    const out = await (await run!)(m.job!);
    postMessage({ id: m.id, out }, [out.buffer as ArrayBuffer]); // createInpainter allocates a plain ArrayBuffer
  } catch (err) {
    postMessage({ id: m.id, error: String(err instanceof Error ? err.message : err) });
  } finally {
    performance.measure("translator:inpaint", { start });
  }
};
