// One inpainting session per worker, AOT (a few of these at most: ~330–490 MB each) or, when the boot message says `kind`,
// the sessions of "Better erase over art": "lama" (LaMa, ~380 MB more) or "seg" (glyph segmentation, ~340 MB), each in its own
// worker that background.ts terminates after a while idle. Jobs: see InpaintJob (a seg job has no mask and returns glyph probabilities).
import { createInpainter, type InpaintFn, type InpaintJob } from "./aot";
import { createLama } from "./lama";
import { createSeg, type SegFn } from "./seg";

let run: Promise<InpaintFn | SegFn> | undefined;
self.onmessage = async (e: MessageEvent<{ model?: Uint8Array; kind?: "lama" | "seg"; wasm?: WebAssembly.Module; wasmPaths?: string; id?: number; job?: InpaintJob }>) => {
  const m = e.data;
  if (m.model) {
    const start = performance.now();
    run = (m.kind === "seg" ? createSeg : m.kind === "lama" ? createLama : createInpainter)(m.model, m.wasmPaths, m.wasm);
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
