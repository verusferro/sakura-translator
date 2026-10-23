// Persistent background: fetch and translate images, cache results by model, and keep per-series context.
import "./ext";
import type { Msg, OptionsReply, PatchReply, TranslateMsg, TranslateRequest } from "./ext";
import { analyzeImage, type Context, type Env, type Img, type Progress, type Unit } from "./pipeline";
import { login, logout, models, status } from "./chatgpt";
import { ping, usable } from "./providers";
import { modelTag, normalize, PROVIDERS, siteKey } from "./settings";
import { series } from "./series";
import type { Box } from "./pixels";

const CACHE_VERSION = 41; // CJK OCR input fix and streamed unit IDs; invalidate page results and rolling context.
// Worker pools. Each worker has its own copy of the model and jobs go to the least busy one. Single-thread WASM each (no
// SharedArrayBuffer in Firefox extensions), so jobs run on separate cores and the page's own thread stays free. A pool
// starts `eager` workers up front and grows to `size` only while every worker is busy.
type Slot = { worker: Worker; busy: number; pending: Map<number, { resolve(r: never): void; reject(e: Error): void }> };
function pool(script: string, modelFile: string, size: number, init: object, eager = size) {
  let model: Promise<ArrayBuffer> | null = null, nextId = 0;
  const slots: Slot[] = [];
  const load = () => (model ??= fetch(browser.runtime.getURL(modelFile)).then((r) => r.arrayBuffer()));
  const spawn = (bytes: ArrayBuffer): Slot => {
    const slot: Slot = { worker: new Worker(browser.runtime.getURL(script), { type: "module" }), busy: 0, pending: new Map() };
    slot.worker.onmessage = (e: MessageEvent<{ id: number; error?: string }>) => {
      const p = slot.pending.get(e.data.id);
      slot.pending.delete(e.data.id);
      slot.busy--;
      if (e.data.error) p?.reject(new Error(e.data.error)); else p?.resolve(e.data as never);
    };
    // a worker that fails to load would leave every request waiting forever
    slot.worker.onerror = (e) => { for (const p of slot.pending.values()) p.reject(new Error(`${script}: ${e.message}`)); slot.pending.clear(); };
    const copy = bytes.slice(0);
    slot.worker.postMessage({ model: new Uint8Array(copy), ...init }, [copy]);
    slots.push(slot);
    return slot;
  };
  const start = async (n = eager) => {
    const bytes = await load();
    while (slots.length < Math.max(1, n)) spawn(bytes);
  };
  const run = async <T>(msg: object, transfer: Transferable[]): Promise<T> => {
    await start();
    let slot = slots.reduce((a, b) => (b.busy < a.busy ? b : a));
    if (slot.busy > 0 && slots.length < size) {
      const bytes = await load();
      if (slots.length < size) slot = spawn(bytes);
    }
    slot.busy++;
    const id = nextId++, { promise, resolve, reject } = Promise.withResolvers<T>();
    slot.pending.set(id, { resolve, reject });
    slot.worker.postMessage({ id, ...msg }, transfer);
    return promise;
  };
  return { start, run };
}
// Detection and OCR: a page's tiles and bubbles run in parallel (one detector took 2.4–3 s per 2500 px page, one tile at
// a time). A 2500 px page is 5 tiles: 6 workers detect it in one round; 10 workers were no faster on a 6-core CPU.
const WORKERS = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1));
const detectors = pool("detector-worker.js", "models/detector.onnx", WORKERS, { wasmPaths: browser.runtime.getURL("ort/"), ocrBase: browser.runtime.getURL("ocr/") });
const detect: Env["detect"] = (chw, w, h) => detectors.run({ chw, w, h }, [chw.buffer]);
const ocr: Env["ocr"] = (img, lang) => detectors.run<{ text: string }>({ ocr: img, lang }, [img.data.buffer]).then((r) => r.text);
// Inpainting (text over art): a session is ~330–490 MB, so at most two workers on desktop and one, with smaller crops, on
// a phone. One is started when a site is enabled, or once an image is analysed (it loads while the translator answers,
// not while the detectors boot); the second only while both would be busy.
const android = /Android/i.test(navigator.userAgent);
const inpainters = pool("inpaint-worker.js", "inpaint/aot.onnx", android ? 1 : 2, { wasmPaths: browser.runtime.getURL("ort/") }, 0);
const inpaint: Env["inpaint"] = { maxSide: android ? 384 : 512, run: (job) => inpainters.run<{ out: Uint8Array }>({ job }, [job.rgb.buffer, job.mask.buffer]).then((r) => r.out) };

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
 * parallel instead of waiting for the previous page's English. `emit` gets the units of every window in whole-image
 * coordinates while they stream in (see TranslateMsg); the result is the final list.
 */
/** `patches`: once the units are returned, the inpainted patch of each `pending` unit by its id (null = it failed). */
async function translateUrl(url: string, env: Env, context: Promise<Context>, emit: (m: TranslateMsg) => void): Promise<{ units: Unit[]; patches: Promise<Record<number, string | null>> }> {
  const bmp = await createImageBitmap(await (await get(url)).blob());
  const H = bmp.height; // read after close() below would be 0
  // ponytail: all windows' pixels live at once (a 15k px strip ≈ 4 × 12 MB); window-at-a-time if phones run out of memory
  const windows: { top: number; height: number; units: Promise<Unit[]>; patches: () => Promise<Record<number, string | null>> }[] = [];
  // A unit belongs to the window whose middle part (not the overlap with its neighbours) holds its centre. Ids are
  // unique across the image: the window's number × 100000 + the window's own.
  const place = (w: number, top: number, height: number, u: Unit): Unit | undefined => {
    const from = top ? OVERLAP / 2 : 0, to = top + height < H ? height - OVERLAP / 2 : height, mid = (u.box.y1 + u.box.y2) / 2;
    if (mid < from || mid >= to) return undefined;
    return { ...u, id: w * 100_000 + (u.id ?? 0), box: { ...u.box, y1: u.box.y1 + top, y2: u.box.y2 + top }, area: { ...u.area, y1: u.area.y1 + top, y2: u.area.y2 + top }, interior: u.interior && { ...u.interior, y0: u.interior.y0 + top } };
  };
  const stream = (w: number, top: number, height: number): Progress => {
    const send = (type: "plan" | "units") => (us: Unit[]) => {
      const units = us.flatMap((u) => place(w, top, height, u) ?? []);
      if (units.length) emit({ type, units });
    };
    return { plan: send("plan"), units: send("units") };
  };
  try {
    for (let top = 0; ; top += WINDOW - OVERLAP) {
      const height = Math.min(WINDOW, bmp.height - top), w = windows.length;
      const cv = new OffscreenCanvas(bmp.width, height);
      const cx = cv.getContext("2d")!;
      cx.drawImage(bmp, 0, top, bmp.width, height, 0, 0, bmp.width, height);
      const data = cx.getImageData(0, 0, bmp.width, height);
      cv.width = cv.height = 1;
      const analysis = detecting.then(async () => {
        const ctx = await context;
        const a = await analyzeImage({ ...env, lang: ctx.lang }, data);
        void inpainters.start(1).catch(() => undefined);
        ctx.lang = a.lang;
        const previous = ctx.previous.slice(-40);
        ctx.previous = [...ctx.previous, ...a.sources].slice(-40);
        return { translate: () => a.translate({ previous, glossary: ctx.glossary }, stream(w, top, height)), patches: () => a.patches() };
      });
      detecting = analysis.catch(() => undefined);
      windows.push({ top, height, units: analysis.then((a) => a.translate()), patches: () => analysis.then((a) => a.patches()) });
      if (top + height >= bmp.height) break;
    }
  } finally { bmp.close(); }
  const units: Unit[] = [], owners: [number, number][] = []; // owners: window index and index in its own units
  for (const [w, { top, height, units: local }] of windows.entries()) {
    for (const [i, u] of (await local).entries()) {
      const placed = place(w, top, height, u);
      if (!placed) continue;
      units.push(placed);
      owners.push([w, i]);
    }
  }
  const patches = Promise.all(windows.map((w) => w.patches())).then((byWindow) => {
    const out: Record<number, string | null> = {};
    for (const [c, [w, i]] of owners.entries()) if (units[c]!.pending) out[units[c]!.id!] = byWindow[w]![i] ?? null;
    return out;
  });
  return { units, patches };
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

// per-series context, loaded once and shared, so glossary entries from parallel translations land in one object
const contexts = new Map<string, Promise<Context>>();
const contextOf = (key: string) => {
  let c = contexts.get(key);
  if (!c) contexts.set(key, (c = browser.storage.local.get(key).then((r) => (r[key] as Context | undefined) ?? { previous: [], glossary: {} })));
  return c;
};

const loadSettings = async () => normalize((await browser.storage.local.get("settings")).settings);

const patchJobs = new Map<string, Promise<Record<number, string | null>>>(); // images whose pending patches are still being inpainted
async function translate(src: string, page: string, emit: (m: TranslateMsg) => void): Promise<void> {
  const settings = await loadSettings();
  const key = `tl${CACHE_VERSION}:${modelTag(settings)}:${src}`, ctxKey = `ctx${CACHE_VERSION}:${modelTag(settings)}:${series(page)}`;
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
    emit({ type: "done", units: hit as Unit[] });
    return;
  }
  if (!(await usable(settings)).length) {
    emit({ type: "error", error: settings.provider === "chatgpt" ? "Not signed in to ChatGPT: open the extension's options" : `No ${PROVIDERS[settings.provider].label} key: open the extension's options` });
    return;
  }
  const env: Env = { detect, ocr, jpeg, inpaint, settings, log: (m) => console.log(`[translator] ${m}`) };
  void detectors.start().catch(() => undefined); // model load (~1 s) overlaps the image download instead of following it
  try {
    const { units, patches } = await translateUrl(src, env, contextOf(ctxKey), emit);
    await browser.storage.local.set({ [ctxKey]: await contextOf(ctxKey) });
    if (units.some((u) => u.pending)) {
      // units go out now; the inpainted patches follow (`patches` message), and the cache gets the finished units
      patchJobs.set(src, patches);
      void patches.then(async (done) => {
        await browser.storage.local.set({ [key]: units.map((u) => { const { pending, ...rest } = u; return pending ? { ...rest, patch: done[u.id!] ?? undefined } : u; }) });
      }).finally(() => patchJobs.delete(src));
    } else await browser.storage.local.set({ [key]: units });
    emit({ type: "done", units });
  } catch (e) {
    emit({ type: "error", error: String(e instanceof Error ? e.message : e) });
  }
}

/** Everything the options page asks of the background: ChatGPT sign-in (needs webRequest and the tokens) and the Test button. */
async function options(msg: Msg & { type: "chatgpt" | "test" }): Promise<OptionsReply> {
  try {
    if (msg.type === "test") return await ping(await loadSettings(), msg.provider);
    if (msg.op === "login") await login();
    else if (msg.op === "logout") await logout();
    else if (msg.op === "models") return { models: await models() };
    return await status();
  } catch (e) {
    return { error: String(e instanceof Error ? e.message : e) };
  }
}

/** The inpainted patches of an image's pending units: waits for the running job, else reads the finished units from the cache. */
async function patchesOf(src: string): Promise<PatchReply> {
  const job = patchJobs.get(src);
  if (job) return { patches: await job };
  const settings = await loadSettings(), key = `tl${CACHE_VERSION}:${modelTag(settings)}:${src}`;
  const units = ((await browser.storage.local.get(key))[key] ?? []) as Unit[];
  return { patches: Object.fromEntries(units.map((u, i) => [u.id ?? i, u.patch ?? null])) };
}

// the first inpainter loads when a site is enabled (~0.5 s, ~400 MB), so the first page that needs it doesn't wait for it
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && Object.entries(changes).some(([k, c]) => k.startsWith("site:") && c.newValue === true)) void inpainters.start(1).catch(() => undefined);
});
// the detector workers boot (~1 s wasm instantiate each, 4 s on slow cores) while an enabled site's tab is still loading,
// not when its first image is picked up a second later
browser.tabs.onUpdated.addListener((_id, info, tab) => {
  const url = info.url ?? tab.url;
  if (info.status !== "loading" || !url || !/^https?:/.test(url)) return;
  const key = siteKey(url);
  void browser.storage.local.get(key).then((s) => { if (s[key] === true) void detectors.start().catch(() => undefined); });
});

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== "translate") return;
  port.onMessage.addListener((msg) => {
    const { src, page } = msg as TranslateRequest;
    // a tab that went away stops listening; the translation still finishes into the cache
    const emit = (m: TranslateMsg) => { try { port.postMessage(m); } catch { /* disconnected */ } };
    void translate(src, page, emit).catch((e) => emit({ type: "error", error: String(e instanceof Error ? e.message : e) }));
  });
});
browser.runtime.onMessage.addListener((msg: Msg) => {
  if (msg.type === "patches") return patchesOf(msg.src);
  if (msg.type === "chatgpt" || msg.type === "test") return options(msg);
  return undefined;
});
