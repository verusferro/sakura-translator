// Persistent background: fetch and translate images, cache results by model, and keep per-series context.
import "./ext";
import type { Msg, OptionsReply, PatchReply, TranslateReply } from "./ext";
import { analyzeImage, type Context, type Env, type Img, type Unit } from "./pipeline";
import { login, logout, models, status } from "./chatgpt";
import { ping, usable } from "./providers";
import { modelTag, normalize, PROVIDERS, siteKey } from "./settings";
import { series } from "./series";
import type { Box, Mask } from "./pixels";
import type { OcrResult } from "./ocr";
import { patchPixels } from "./clean";
import { queue } from "./queue";

const CACHE_VERSION = 45; // OCR results (hearts, ruby, retries), erase and unit shape changed: older cached pages are stale.
// Worker pools. Each worker has its own copy of the model and jobs go to the least busy one. Single-thread WASM each (no
// SharedArrayBuffer in Firefox extensions), so jobs run on separate cores and the page's own thread stays free. A pool
// starts `eager` workers up front and grows to `size` only while every worker is busy.
type Slot = { worker: Worker; busy: number; pending: Map<number, { resolve(r: never): void; reject(e: Error): void }> };
// Compile ORT 1.30's 14 MB wasm once; structured-cloned Modules share compiled code, not mutable session heaps.
let ortWasm: Promise<WebAssembly.Module> | undefined;
const compileOrt = () => (ortWasm ??= fetch(browser.runtime.getURL("ort/ort-wasm-simd-threaded.wasm")).then((r) => {
  if (!r.ok) throw new Error(`ORT wasm: HTTP ${r.status}`);
  return r.arrayBuffer();
}).then((b) => WebAssembly.compile(b)).catch((cause) => {
  ortWasm = undefined; // a later translation may retry a failed load
  throw new Error("ORT wasm compilation failed", { cause });
}));
type Boot = [model: ArrayBuffer, wasm: WebAssembly.Module, init: object];
/** `init`: what every worker is told at boot besides its model and the ORT module. */
function pool(script: string, modelFile: string, size: number, init: () => Promise<object>, eager = size) {
  let boot: Promise<Boot> | null = null, nextId = 0;
  const slots: Slot[] = [];
  const load = () => (boot ??= Promise.all([fetch(browser.runtime.getURL(modelFile)).then((r) => r.arrayBuffer()), compileOrt(), init()]).catch((e) => { boot = null; throw e; }));
  const spawn = ([bytes, wasm, extra]: Boot): Slot => {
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
    try { slot.worker.postMessage({ model: new Uint8Array(copy), wasm, ...extra }, [copy]); }
    catch (cause) { slot.worker.terminate(); throw new Error(`${script}: cannot share ORT WebAssembly.Module`, { cause }); }
    slots.push(slot);
    return slot;
  };
  const start = async (n = eager) => {
    const loaded = await load();
    while (slots.length < Math.max(1, n)) spawn(loaded);
  };
  const run = async <T>(msg: object, transfer: Transferable[]): Promise<T> => {
    await start();
    let slot = slots.reduce((a, b) => (b.busy < a.busy ? b : a));
    if (slot.busy > 0 && slots.length < size) {
      const loaded = await load();
      if (slots.length < size) slot = spawn(loaded);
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
// Keep six on 8-core Android too: fewer workers sacrifice warm parallelism. Shared code lowers measured Firefox RSS;
// Firefox exposes cores but no deviceMemory, so do not invent a physical-RAM estimate from the core count.
const WORKERS = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1));
let lastLang: string | undefined; // last value written to storage "lang"
// the language of the last page read (persisted by translateUrl) says which recognizer each worker loads at boot
const detectors = pool("detector-worker.js", "models/detector.onnx", WORKERS, async () => ({ wasmPaths: browser.runtime.getURL("ort/"), ocrBase: browser.runtime.getURL("ocr/"), warm: (await browser.storage.local.get("lang")).lang as string | undefined }));
const detect: Env["detect"] = (chw, w, h) => detectors.run({ chw, w, h }, [chw.buffer]);
const ocr: Env["ocr"] = (img, lang) => detectors.run<OcrResult>({ ocr: img, lang }, [img.data.buffer]).then(({ text, ruby }) => ({ text, ruby }));
// Inpainting (text over art): a session is ~330–490 MB, so at most two workers on desktop and one, with smaller crops, on
// a phone. One is started when a site is enabled, or once an image is analysed (it loads while the translator answers,
// not while the detectors boot); the second only while both would be busy.
const android = /Android/i.test(navigator.userAgent);
const inpainters = pool("inpaint-worker.js", "inpaint/aot.onnx", android ? 1 : 2, async () => ({ wasmPaths: browser.runtime.getURL("ort/") }), 0);
const inpaint: Env["inpaint"] = { maxSide: android ? 384 : 512, run: (job) => inpainters.run<{ out: Uint8Array }>({ job }, [job.rgb.buffer, job.mask.buffer]).then((r) => r.out) };

/**
 * Image URLs come from the page and are fetched with extension privileges, so only public web addresses: no localhost, private/link-local/reserved
 * IPv4, any IPv6 literal, `.local`, or a dotless name (all LAN/loopback). A public name that resolves to a private address can't be seen from here.
 * ponytail: every IPv6 literal is refused (no image host is one); parse the ranges if one ever is.
 */
function publicUrl(src: string): boolean {
  let u: URL;
  try { u = new URL(src); } catch { return false; }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!/^https?:$/.test(u.protocol) || host.startsWith("[") || !host.includes(".") || /\.local(?:host)?$/.test(host)) return false;
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host); // the URL parser has already turned 2130706433, 0x7f.1, … into dotted decimal
  if (!v4) return true;
  const a = Number(v4[1]), b = Number(v4[2]);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
}

/**
 * fetch with exponential backoff + jitter on network errors, 5xx and 408 (the manhwa site's Cloudflare 520s). A 429 gets one retry after its
 * Retry-After (at most 10 s). Any other 4xx (hotlink 403, expired 404…) and a redirect to a non-public address fail at once.
 */
async function get(url: string, tries = 6): Promise<Response> {
  let limited = false;
  for (let i = 0; ; i++) {
    let wait = 1000 * 2 ** i * (0.75 + Math.random() / 2), failure: unknown, final = false;
    try {
      const r = await fetch(url);
      if (r.ok && publicUrl(r.url || url)) return r;
      failure = new Error(r.ok ? "The image redirected to a non-public address" : `HTTP ${r.status}`);
      if (r.status === 429 && !limited) { limited = true; wait = Math.min(10_000, Number(r.headers.get("Retry-After")) * 1000 || wait); }
      else final = r.ok || (r.status < 500 && r.status !== 408);
    } catch (e) { failure = e; }
    if (final || i >= tries - 1) throw failure;
    await new Promise((res) => setTimeout(res, wait));
  }
}

// Desktop canvases take far taller images than Android's 4096 px; one window per image means one detection pass with
// every chunk in parallel and one translate call (a 9000 px page as three 4096 px windows took 6.6–9.8 s, in series)
const WINDOW = 16384, OVERLAP = 512;
const analyses = queue(1), network = queue(4), upcomingDownloads = queue(1, true);
let foregroundPreparing = 0;
/**
 * Fetch, decode, analyse every window, and translate each window as soon as it is analysed. The context a window gets
 * is the original text of everything analysed before it (analyses finish in request order), so translations run in
 * parallel instead of waiting for the previous page's English.
 */
/** `patches`: once the units are returned, the inpainted patch of each `pending` unit by index (null = it failed). */
async function translateUrl(url: string, env: Env, context: () => Promise<Context>, job: Translation): Promise<{ units: Unit[]; patches: Promise<Record<number, string | null>> }> {
  // A page's logo, spinner or ad may be an SVG or broken image: that failure belongs to the image, not the whole page.
  const download = () => get(url).then((r) => r.blob()).then((b) => createImageBitmap(b))
    .catch((e: unknown) => { throw Object.assign(new Error(e instanceof Error ? e.message : String(e)), { image: true }); });
  const bmp = job.foreground ? await download() : await upcomingDownloads(download, () => !job.foreground, () => job.cancelled, () => job.foreground || !foregroundPreparing);
  const H = bmp.height; // read after close() below would be 0
  // ponytail: all windows' pixels live at once (a 15k px strip ≈ 4 × 12 MB); window-at-a-time if phones run out of memory
  const windows: { top: number; height: number; units: Promise<Unit[]>; sources: Promise<string[]>; patches: () => Promise<Record<number, string | null>> }[] = [];
  try {
    for (let top = 0; ; top += WINDOW - OVERLAP) {
      const height = Math.min(WINDOW, bmp.height - top);
      const cv = new OffscreenCanvas(bmp.width, height);
      const cx = cv.getContext("2d")!;
      cx.drawImage(bmp, 0, top, bmp.width, height, 0, 0, bmp.width, height);
      const data = cx.getImageData(0, 0, bmp.width, height);
      cv.width = cv.height = 1;
      const analysis = analyses(async () => {
        job.started = true;
        const ctx = await context();
        const a = await analyzeImage({ ...env, lang: ctx.lang }, data);
        void inpainters.start(1).catch(() => undefined);
        ctx.lang = a.lang;
        job.story.lang = a.lang;
        if (a.lang !== lastLang) void browser.storage.local.set({ lang: (lastLang = a.lang) });
        const previous = ctx.previous.slice(-40);
        ctx.previous = [...ctx.previous, ...a.sources].slice(-40);
        // Record only this page's provider writes, never the whole speculative context (which later pages also edit).
        const glossary = new Proxy(ctx.glossary, { set(target, name, value: string) {
          if (typeof name === "string") job.story.glossary[name] = value;
          return Reflect.set(target, name, value);
        } });
        return { sources: a.sources, translate: () => a.translate({ previous, glossary }), patches: () => a.patches() };
      }, () => !job.foreground, () => job.cancelled, () => job.foreground || !foregroundPreparing);
      windows.push({ top, height, sources: analysis.then((a) => a.sources), units: analysis.then((a) => network(a.translate, () => !job.foreground)), patches: () => analysis.then((a) => a.patches()) });
      if (top + height >= bmp.height) break;
    }
  } finally { bmp.close(); }
  void Promise.all(windows.map((w) => w.sources)).then((sources) => job.sourceReady(sources.flat()), () => job.sourceReady([]));
  const units: Unit[] = [], owners: [number, number][] = []; // owners: window index and index in its own units
  for (const [w, { top, height, units: local }] of windows.entries()) {
    // A unit belongs to the window whose middle part (not the overlap with its neighbours) holds its centre.
    const from = top ? OVERLAP / 2 : 0, to = top + height < H ? height - OVERLAP / 2 : height;
    for (const [i, u] of (await local).entries())
      if ((u.box.y1 + u.box.y2) / 2 >= from && (u.box.y1 + u.box.y2) / 2 < to) {
        units.push({ ...u, box: { ...u.box, y1: u.box.y1 + top, y2: u.box.y2 + top }, area: { ...u.area, y1: u.area.y1 + top, y2: u.area.y2 + top }, interior: u.interior && { ...u.interior, y0: u.interior.y0 + top } });
        owners.push([w, i]);
      }
  }
  const patches = Promise.all(windows.map((w) => w.patches())).then((byWindow) => {
    const out: Record<number, string | null> = {};
    for (const [c, [w, i]] of owners.entries()) if (units[c]!.pending) out[c] = byWindow[w]![i] ?? null;
    return out;
  });
  return { units, patches };
}

async function patch(img: Img, b: Box, masks: Mask[]): Promise<string> {
  const pixels = patchPixels(img, b, masks);
  const cv = new OffscreenCanvas(pixels.width, pixels.height);
  cv.getContext("2d")!.putImageData(new ImageData(pixels.data, pixels.width, pixels.height), 0, 0);
  const bytes = new Uint8Array(await (await cv.convertToBlob({ type: "image/png" })).arrayBuffer());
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
type PrefetchOwner = { cancelled: boolean; contexts: Map<string, Promise<Context>> };
const prefetchOwners = new Map<string, PrefetchOwner>();

const loadSettings = async () => normalize((await browser.storage.local.get("settings")).settings);

const patchJobs = new Map<string, Promise<Record<number, string | null>>>();
type PageStory = { glossary: Record<string, string>; lang?: Context["lang"] };
type Translation = { src: string; waiters: number; promise: Promise<TranslateReply>; sources: Promise<string[]>; sourceReady(lines: string[]): void; story: PageStory; foreground: boolean; started: boolean; cancelled: boolean; owner?: PrefetchOwner };
const translations = new Map<string, Translation>();
let prefetching = 0;
async function translate(src: string, page: string, owner?: PrefetchOwner): Promise<TranslateReply> {
  if (!publicUrl(src)) return { error: "Refused: the image is not at a public web address", image: true };
  const ahead = owner !== undefined;
  let preparing = !ahead;
  if (preparing) foregroundPreparing++;
  try {
    const settings = await loadSettings();
    if (owner?.cancelled) return { error: "Prefetch cancelled" };
    const tag = modelTag(settings);
    const key = `tl${CACHE_VERSION}:${tag}:${src}`, ctxKey = `ctx${CACHE_VERSION}:${tag}:${series(page)}`, storyKey = `story${CACHE_VERSION}:${tag}:${src}`;
    let job = translations.get(key);
    if (!job || job.cancelled) {
      const sources = Promise.withResolvers<string[]>();
      const entry: Translation = { src, waiters: 0, promise: undefined as unknown as Promise<TranslateReply>, sources: sources.promise, sourceReady: sources.resolve, story: { glossary: {} }, foreground: !ahead, started: false, cancelled: false, owner };
      job = entry;
      entry.promise = run(entry).catch((e: unknown) => ({ error: String(e instanceof Error ? e.message : e) })).finally(() => entry.sourceReady([]));
      translations.set(key, entry);
      void entry.promise.then(async () => { await patchJobs.get(key); }).catch(() => undefined).finally(() => {
        if (translations.get(key) === entry) translations.delete(key);
      });
    } else if (!ahead) {
      job.foreground = true;
      analyses.wake(); upcomingDownloads.wake();
    }
    else if (owner && job.owner !== owner) {
      // Replenishing after navigation may join pages analysed under the previous document's owner.
      const previous = owner.contexts.get(ctxKey), joined = job;
      owner.contexts.set(ctxKey, job.sources.then(async (lines) => {
        const ctx = previous ? await previous : structuredClone(await contextOf(ctxKey));
        ctx.previous = [...ctx.previous, ...lines.filter((s) => !ctx.previous.includes(s))].slice(-40);
        if (joined.story.lang) ctx.lang = joined.story.lang;
        return ctx;
      }));
      void joined.promise.then(async () => {
        if (owner.cancelled) return;
        const ctx = await owner.contexts.get(ctxKey)!;
        Object.assign(ctx.glossary, joined.story.glossary);
      }).catch(() => undefined);
    }
    if (!ahead) {
      job.waiters++; // released by `abandon` (nothing awaits between joining the job here and this line)
      // Navigation adopts already-read OCR immediately, without waiting for its provider or importing future pages.
      const lines = await job.sources;
      const ctx = await contextOf(ctxKey), fresh = lines.filter((s) => !ctx.previous.includes(s));
      if (fresh.length || (job.story.lang && ctx.lang !== job.story.lang)) {
        ctx.previous = [...ctx.previous, ...fresh].slice(-40);
        if (job.story.lang) ctx.lang = job.story.lang;
        await browser.storage.local.set({ [ctxKey]: ctx });
      }
      foregroundPreparing--; preparing = false;
      analyses.wake(); upcomingDownloads.wake();
    }
    const reply = await job.promise;
    if (!ahead && "units" in reply) {
      const ctx = await contextOf(ctxKey);
      Object.assign(ctx.glossary, job.story.glossary);
      await browser.storage.local.set({ [ctxKey]: ctx });
    }
    return reply;
    async function run(entry: Translation): Promise<TranslateReply> {
      const context = () => {
        const current = contextOf(ctxKey);
        if (!owner) return current;
        if (!owner.contexts.has(ctxKey)) owner.contexts.set(ctxKey, current.then((ctx) => structuredClone(ctx)));
        return owner.contexts.get(ctxKey)!;
      };
      const saved = await browser.storage.local.get([key, storyKey]), hit = saved[key];
      if (hit) {
        if (saved[storyKey]) Object.assign(entry.story, saved[storyKey] as PageStory);
        entry.sourceReady((hit as Unit[]).map((u) => u.src));
        if (owner) await analyses(async () => {
          const ctx = await context(), fresh = (hit as Unit[]).map((u) => u.src).filter((s) => !ctx.previous.includes(s));
          ctx.previous = [...ctx.previous, ...fresh].slice(-40);
          Object.assign(ctx.glossary, entry.story.glossary);
          if (entry.story.lang) ctx.lang = entry.story.lang;
        }, () => !entry.foreground, () => entry.cancelled);
        return { units: hit as Unit[], key };
      }
      if (!(await usable(settings)).length)
        return { error: settings.provider === "chatgpt" ? (await status()).signedIn
          ? "Signed in to ChatGPT, but plan usage isn't enabled: enable it in options or choose another provider"
          : "Not signed in to ChatGPT: open the extension's options" : `No ${PROVIDERS[settings.provider].label} key: open the extension's options` };
      const env: Env = { detect, ocr, patch, inpaint, settings, log: (m) => console.log(`[translator] ${m}`) };
      void detectors.start().catch(() => undefined); // model load overlaps the image download
      try {
        const { units, patches } = await translateUrl(src, env, context, entry);
        if (units.some((u) => u.pending)) {
          // Keep both single-flight and patches alive through the final cache write, not just through inpainting.
          const finished = patches.then(async (done) => {
            if (units.some((u, i) => u.pending && !done[i])) {
              console.warn("[translator] Inpainting failed; incomplete translation was not cached");
              return done;
            }
            await browser.storage.local.set({ [key]: units.map((u, i) => { const { pending, ...rest } = u; return pending ? { ...rest, patch: done[i] ?? undefined } : u; }), [storyKey]: entry.story });
            return done;
          });
          patchJobs.set(key, finished);
          void finished.catch(() => undefined).finally(() => patchJobs.delete(key));
        } else await browser.storage.local.set({ [key]: units, [storyKey]: entry.story });
        return { units, key };
      } catch (e) {
        return { error: String(e instanceof Error ? e.message : e), ...(e instanceof Error && "image" in e ? { image: true as const } : {}) };
      }
    }
  } catch (e) { return { error: String(e instanceof Error ? e.message : e) }; }
  finally {
    if (preparing) { foregroundPreparing--; analyses.wake(); upcomingDownloads.wake(); }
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
async function patchesOf(key: string): Promise<PatchReply> {
  if (!key.startsWith(`tl${CACHE_VERSION}:`)) return { patches: {} };
  const job = patchJobs.get(key);
  if (job) return { patches: await job };
  const units = ((await browser.storage.local.get(key))[key] ?? []) as Unit[];
  return { patches: Object.fromEntries(units.map((u, i) => [i, u.patch ?? null])) };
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

// Rows of an older CACHE_VERSION are never read again (each holds base64 patches) and `error:` rows describe pages long gone: drop both at start.
// ponytail: current-version rows are kept forever (no size-based eviction); evict least-recently-read rows if storage use ever matters.
// getKeys() (Firefox 143+) reads no values; before it, `get(null)` loads every row once.
void (async () => {
  const keys = browser.storage.local.getKeys ? await browser.storage.local.getKeys() : Object.keys(await browser.storage.local.get(null));
  const old = keys.filter((k) => { const m = /^(?:tl|ctx|story)(\d*):/.exec(k); return m ? m[1] !== String(CACHE_VERSION) : k.startsWith("error:"); });
  if (old.length) await browser.storage.local.remove(old);
})().catch((e) => console.warn("[translator] cache cleanup failed:", e));
// The content script reads only the lettering font (own key `font`), never `settings` with its provider keys: settings saved before that carry it.
void browser.storage.local.get(["settings", "font"]).then(({ settings, font }) => (font === undefined && settings ? browser.storage.local.set({ font: normalize(settings).font }) : undefined))
  .catch((e) => console.warn("[translator] font migration failed:", e));

browser.runtime.onMessage.addListener((msg: Msg) => {
  if (msg.type === "translate") return translate(msg.src, msg.page);
  if (msg.type === "patches") return patchesOf(msg.key);
  if (msg.type === "prefetch") {
    // Three speculative pipelines overlap network waits; local analyses remain serial and foreground-first.
    if (prefetching >= 3) return Promise.resolve(false);
    prefetching++;
    let owner = prefetchOwners.get(msg.owner);
    if (!owner) prefetchOwners.set(msg.owner, (owner = { cancelled: false, contexts: new Map() }));
    void translate(msg.src, msg.page, owner).finally(() => { prefetching--; });
    return Promise.resolve(true);
  }
  if (msg.type === "cancel-prefetch") {
    const owner = prefetchOwners.get(msg.owner);
    if (owner) owner.cancelled = true;
    for (const job of translations.values()) if (job.owner === owner && !job.started && !job.foreground) job.cancelled = true;
    prefetchOwners.delete(msg.owner);
    analyses.wake(); upcomingDownloads.wake();
    return Promise.resolve();
  }
  if (msg.type === "abandon") {
    // The reader moved past this image. Work not yet started is dropped (a started provider call may finish); a job another page still waits for stays.
    // ponytail: only a job already registered is reached (a few ms after `translate` arrives); a whole strip with a started first window keeps its later windows queued.
    for (const job of translations.values()) if (job.src === msg.src && job.foreground && !job.started && --job.waiters <= 0) job.cancelled = true;
    analyses.wake(); upcomingDownloads.wake();
    return Promise.resolve();
  }
  if (msg.type === "chatgpt" || msg.type === "test") return options(msg);
  return undefined;
});
