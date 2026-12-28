// One detector + OCR session set per worker: the background page runs several so a page's tiles and bubbles are
// processed in parallel on separate cores (single-thread WASM each, so no SharedArrayBuffer is needed), and the
// page's own thread stays free. The balloon shape net (bubble-net.ts) and the panel net (panel-net.ts) run here too,
// their sessions built at first use.
import { createBubbleNet, type ShapeFn, type ShapeJob } from "./bubble-net";
import { createPanelNet, type PanelFinder, type PanelJob } from "./panel-net";
import { createDetector } from "./detector";
import { createOcr, type Lang } from "./ocr";

let detect: ReturnType<typeof createDetector> | undefined;
let ocr: ReturnType<typeof createOcr> | undefined;
let shape: Promise<ShapeFn> | undefined, net: () => Promise<ShapeFn>;
let panel: Promise<PanelFinder> | undefined, panelNet: () => Promise<PanelFinder>;
self.onmessage = async (e: MessageEvent) => {
  const m = e.data;
  if (m.model) {
    const start = performance.now();
    detect = createDetector(m.model, m.wasmPaths, m.wasm);
    ocr = createOcr(m.ocrBase);
    net = async () => createBubbleNet(new Uint8Array(await (await fetch(new URL("models/bubble-net.onnx", self.location.href))).arrayBuffer()), m.wasmPaths, m.wasm);
    panelNet = async () => createPanelNet(new Uint8Array(await (await fetch(new URL("models/panel-net.onnx", self.location.href))).arrayBuffer()), m.wasmPaths, m.wasm);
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
    const result = m.balloon ? { out: await (await (shape ??= net().catch((e) => { shape = undefined; throw e; })))(m.balloon as ShapeJob) } // a failed load is tried again at the next balloon
      : m.panel ? { boxes: await (await (panel ??= panelNet().catch((e) => { panel = undefined; throw e; })))(m.panel as PanelJob) } // a failed load is tried again at the next page
      : m.ocr ? await ocr!({ d: m.ocr.data, w: m.ocr.width, h: m.ocr.height }, m.lang) : await (await detect!)(m.chw, m.w, m.h);
    postMessage({ id: m.id, ...result });
  } catch (err) {
    postMessage({ id: m.id, error: String(err instanceof Error ? err.message : err) });
  } finally {
    performance.measure(`translator:${m.balloon ? "balloon" : m.panel ? "panel" : m.ocr ? "ocr:" + m.lang : "detect"}`, { start });
  }
};
