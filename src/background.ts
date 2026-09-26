// Background event page: fetch + decode images, run the pipeline, cache results, keep per-series context (last
// lines + glossary) so names and tone carry across chapters. Detection (CPU) and reading (network) run ahead for the
// next window/image while translation, which needs the story so far, runs strictly in order.
import "./ext";
import type { Msg, TranslateReply } from "./ext";
import { analyzeImage, type Context, type Env, type Img, type Settings, type Unit } from "./pipeline";
import { DEFAULTS } from "./settings";
import type { Box } from "./pixels";

const CACHE_VERSION = 33; // bump when the pipeline output changes
// Worker pool for detection and OCR: a page's tiles and bubbles run in parallel (one detector took 2.4–3 s per
// 2500 px page, one tile at a time). A 2500 px page is 5 tiles: 6 workers detect it in one round; 10 workers were no
// faster on a 6-core CPU.
const WORKERS = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1));
type Slot = { worker: Worker; busy: number };
const pending = new Map<number, [(r: any) => void, (e: Error) => void]>();
let pool: Promise<Slot[]> | null = null, nextId = 0;
const workers = () =>
  (pool ??= fetch(browser.runtime.getURL("models/detector.onnx")).then((r) => r.arrayBuffer()).then((model) =>
    Array.from({ length: WORKERS }, () => {
      const slot: Slot = { worker: new Worker(browser.runtime.getURL("detector-worker.js"), { type: "module" }), busy: 0 };
      slot.worker.onmessage = (e) => {
        const p = pending.get(e.data.id);
        pending.delete(e.data.id);
        slot.busy--;
        if (e.data.error) p?.[1](new Error(e.data.error)); else p?.[0](e.data);
      };
      // a worker that fails to load would leave every request waiting forever
      slot.worker.onerror = (e) => { for (const [, [, reject]] of pending) reject(new Error(`detector worker: ${e.message}`)); pending.clear(); };
      const copy = model.slice(0);
      slot.worker.postMessage({ model: new Uint8Array(copy), wasmPaths: browser.runtime.getURL("ort/"), ocrBase: browser.runtime.getURL("ocr/") }, [copy]);
      return slot;
    })));
async function run<T>(msg: object, transfer: Transferable[]): Promise<T> {
  const slot = (await workers()).reduce((a, b) => (b.busy < a.busy ? b : a));
  slot.busy++;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, [resolve, reject]);
    slot.worker.postMessage({ id, ...msg }, transfer);
  });
}
const detect: Env["detect"] = (chw, w, h) => run({ chw, w, h }, [chw.buffer]);
const ocr: Env["ocr"] = (img, lang) => run<{ text: string }>({ ocr: img, lang }, [img.data.buffer]).then((r) => r.text);

/** fetch with exponential backoff + jitter on network errors and 5xx (the manhwa site's Cloudflare 520s) */
async function get(url: string, tries = 6): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return r;
      if (i >= tries - 1 || r.status < 500) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      if (i >= tries - 1) throw e;
    }
    await new Promise((res) => setTimeout(res, 1000 * 2 ** i * (0.75 + Math.random() / 2)));
  }
}

// Desktop canvases take far taller images than Android's 4096 px; one window per image means one detection pass with
// every chunk in parallel and one translate call (a 9000 px page as three 4096 px windows took 6.6–9.8 s, in series)
const WINDOW = 16384, OVERLAP = 512;
let detecting: Promise<unknown> = Promise.resolve(); // analyses queue up so one image's tiles fill the worker pool
/**
 * Fetch, decode, analyse every window, and translate each window as soon as it is analysed. The context a window gets
 * is the original text of everything analysed before it (analyses finish in request order), so translations run in
 * parallel instead of waiting for the previous page's English.
 */
async function translateUrl(url: string, env: Env, context: Promise<Context>): Promise<Unit[]> {
  const bmp = await createImageBitmap(await (await get(url)).blob());
  const H = bmp.height; // read after close() below would be 0
  // ponytail: all windows' pixels live at once (a 15k px strip ≈ 4 × 12 MB); window-at-a-time if phones run out of memory
  const windows: { top: number; height: number; units: Promise<Unit[]> }[] = [];
  try {
    for (let top = 0; ; top += WINDOW - OVERLAP) {
      const height = Math.min(WINDOW, bmp.height - top);
      const cv = new OffscreenCanvas(bmp.width, height);
      const cx = cv.getContext("2d")!;
      cx.drawImage(bmp, 0, top, bmp.width, height, 0, 0, bmp.width, height);
      const data = cx.getImageData(0, 0, bmp.width, height);
      cv.width = cv.height = 1;
      const analysis = detecting.then(async () => {
        const [a, ctx] = await Promise.all([analyzeImage(env, data), context]);
        const previous = ctx.previous.slice(-40);
        ctx.previous = [...ctx.previous, ...a.sources].slice(-40);
        return () => a.translate({ previous, glossary: ctx.glossary });
      });
      detecting = analysis.catch(() => undefined);
      windows.push({ top, height, units: analysis.then((translate) => translate()) });
      if (top + height >= bmp.height) break;
    }
  } finally { bmp.close(); }
  const units: Unit[] = [];
  for (const { top, height, units: local } of windows) {
    const from = top ? OVERLAP / 2 : 0, to = top + height < H ? height - OVERLAP / 2 : height;
    for (const u of await local)
      if ((u.box.y1 + u.box.y2) / 2 >= from && (u.box.y1 + u.box.y2) / 2 < to)
        units.push({ ...u, box: { ...u.box, y1: u.box.y1 + top, y2: u.box.y2 + top }, area: { ...u.area, y1: u.area.y1 + top, y2: u.area.y2 + top } });
  }
  return units;
}

async function jpeg(img: Img, b: Box): Promise<string> {
  const x1 = Math.max(0, b.x1), y1 = Math.max(0, b.y1), x2 = Math.min(img.width, b.x2), y2 = Math.min(img.height, b.y2);
  const cv = new OffscreenCanvas(Math.max(1, x2 - x1), Math.max(1, y2 - y1));
  const cx = cv.getContext("2d")!;
  // pipeline images are window-sized ImageData from translateDecoded(); copy only the requested region
  cx.putImageData(img as ImageData, -x1, -y1, x1, y1, x2 - x1, y2 - y1);
  const bytes = new Uint8Array(await (await cv.convertToBlob({ type: "image/jpeg", quality: 0.85 })).arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Series key: the page URL without its last path segment (…/webtoon/<slug>/chapter-12 → …/webtoon/<slug>). */
const series = (page: string) => { const u = new URL(page); return u.origin + u.pathname.replace(/\/[^/]*\/?$/, ""); };
// per-series context, loaded once and shared, so glossary entries from parallel translations land in one object
const contexts = new Map<string, Promise<Context>>();
const contextOf = (key: string) => {
  let c = contexts.get(key);
  if (!c) contexts.set(key, (c = browser.storage.local.get(key).then((r) => (r[key] as Context | undefined) ?? { previous: [], glossary: {} })));
  return c;
};

async function translate(src: string, page: string): Promise<TranslateReply> {
  const key = `tl${CACHE_VERSION}:${src}`, ctxKey = `ctx${CACHE_VERSION}:${series(page)}`;
  const hit = (await browser.storage.local.get(key))[key];
  if (hit) {
    // cached pages still belong to the story: their lines must reach the context of the pages translated after them
    // (a name introduced after cached dialogue was mistranslated without it)
    const ctx = await contextOf(ctxKey);
    const fresh = (hit as Unit[]).map((u) => u.src).filter((s) => !ctx.previous.includes(s));
    if (fresh.length) {
      ctx.previous = [...ctx.previous, ...fresh].slice(-40);
      await browser.storage.local.set({ [ctxKey]: ctx });
    }
    return { units: hit as Unit[] };
  }
  const stored = (await browser.storage.local.get("settings")).settings as Partial<Settings> | undefined;
  const settings = { ...DEFAULTS, ...stored };
  const cline = settings.translator.startsWith("cline-pass/");
  if (!(cline ? settings.clineKey : settings.orKey)) return { error: `No ${cline ? "Cline" : "OpenRouter"} key: open the extension's options` };
  const env: Env = { detect, ocr, jpeg, settings, log: (m) => console.log(`[translator] ${m}`) };
  void workers().catch(() => undefined); // model load (~1 s) overlaps the image download instead of following it
  try {
    const units = await translateUrl(src, env, contextOf(ctxKey));
    await browser.storage.local.set({ [key]: units, [ctxKey]: await contextOf(ctxKey) });
    return { units };
  } catch (e) {
    return { error: String(e instanceof Error ? e.message : e) };
  }
}

browser.runtime.onMessage.addListener((msg: Msg) => (msg.type === "translate" ? translate(msg.src, msg.page) : undefined));
