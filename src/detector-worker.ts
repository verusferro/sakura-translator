// One detector + OCR session set per worker: the background page runs several so a page's tiles and bubbles are
// processed in parallel on separate cores (single-thread WASM each, so no SharedArrayBuffer is needed), and the
// page's own thread stays free.
import { createDetector } from "./detector";
import { createOcr, type Lang } from "./ocr";

let detect: ReturnType<typeof createDetector> | undefined;
let ocr: ReturnType<typeof createOcr> | undefined;
self.onmessage = async (e: MessageEvent) => {
  const m = e.data;
  if (m.model) {
    const start = performance.now();
    detect = createDetector(m.model, m.wasmPaths, m.wasm);
    ocr = createOcr(m.ocrBase);
    // Build OCR sessions while the page loads, before its first crop needs them.
    void detect.then(() => {
      performance.measure("translator:boot", { start });
      const warm = performance.now();
      return ocr!.warm(m.warm as Lang | undefined).finally(() => performance.measure("translator:warm", { start: warm }));
    }).catch(() => undefined); // a real job reports any session failure through the existing error reply
    return;
  }
  const start = performance.now();
  try {
    const result = m.ocr ? { text: await ocr!({ d: m.ocr.data, w: m.ocr.width, h: m.ocr.height }, m.lang) } : await (await detect!)(m.chw, m.w, m.h);
    postMessage({ id: m.id, ...result });
  } catch (err) {
    postMessage({ id: m.id, error: String(err instanceof Error ? err.message : err) });
  } finally {
    performance.measure(`translator:${m.ocr ? "ocr:" + m.lang : "detect"}`, { start });
  }
};
