// Persistent background: fetch and translate images, cache results by model, and keep per-series context.
import "./ext";
import type { Msg, OptionsReply, PatchReply, Pixels, TranslateReply } from "./ext";
import { analyzeImage, shifted, type Context, type Env, type Img, type Unit } from "./pipeline";
import { applyEdit, cleanEntries, glossaryKey, HISTORY, isGlossaryKey, mergeGlossary, pinnedFixes, respellUnit, type Glossary, type Rename } from "./glossary";
import { login, logout, models, status } from "./chatgpt";
import { ping, usable } from "./providers";
import { modelTag, normalize, PROVIDERS, siteKey } from "./settings";
import { pageKeys } from "./pagecache";
import { series } from "./series";
import type { Box, Mask } from "./pixels";
import type { OcrResult } from "./ocr";
import { patchPixels } from "./clean";
import { escalator, loadMangaRest, mangaReady, MANGA_FILES, withMangaOcr, type MangaStatus } from "./manga-ocr";
import { cachedModel, hasModel, type ModelFile } from "./models";
import { LAMA_MODEL, SEG_MODEL } from "./inpaint";
import { createEraseStatus, ensureModel, throttled } from "./erase-status";
import { createPool, type PoolHost } from "./pool";
import { queue } from "./queue";

const CACHE_VERSION = 67; // phase 10: English with CJK letters stays as drawn and CJK brackets become quotes, wide edge credits make no ignore column, lettering tied to the outline by a faint line is traced (67); phase 9 fixes: publisher text stays as drawn, logos and margin strips are not read, long crops are read in windows, free text keeps air from art (66); a free reading of few letters one of them hardly read stays as drawn (`unsure`, 65); restructure: line gap 0.17 → 0.37 em (`LINE_GAP`, 64); phase 9 root-cause fixes (OCR readings, erase, layout and lettering change) (63); a short weak reading manga-ocr doubts is scribble (62); the page language votes by confidence (61); one unit per balloon (`Unit.parts`, `rooms` = `{ en, box, src, room }`, `contained`, no `interior.lobes`); cached rows of 58 lack the source of each utterance, those of 57 have the old shape.
// Compile ORT 1.30's 14 MB wasm once; structured-cloned Modules share compiled code, not mutable session heaps.
let ortWasm: Promise<WebAssembly.Module> | undefined;
const compileOrt = () => (ortWasm ??= fetch(browser.runtime.getURL("ort/ort-wasm-simd-threaded.wasm")).then((r) => {
  if (!r.ok) throw new Error(`ORT wasm: HTTP ${r.status}`);
  return r.arrayBuffer();
}).then((b) => WebAssembly.compile(b)).catch((cause) => {
  ortWasm = undefined; // a later translation may retry a failed load
  throw new Error("ORT wasm compilation failed", { cause });
}));
const host: PoolHost = {
  worker: (script) => new Worker(browser.runtime.getURL(script), { type: "module" }),
  packaged: (path) => fetch(browser.runtime.getURL(path)).then((r) => r.arrayBuffer()),
  ort: compileOrt,
};
const pool = (...args: DropFirst<Parameters<typeof createPool>>) => createPool(host, ...args);
type DropFirst<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never;
// Detection and OCR: a page's tiles and bubbles run in parallel (one detector took 2.4–3 s per 2500 px page, one tile at
// a time). A 2500 px page is 5 tiles: 6 workers detect it in one round; 10 workers were no faster on a 6-core CPU.
// Keep six on 8-core Android too: fewer workers sacrifice warm parallelism. Shared code lowers measured Firefox RSS;
// Firefox exposes cores but no deviceMemory, so do not invent a physical-RAM estimate from the core count.
/** Most detector/OCR workers (reasoning above): a 2500 px page is 5 tiles, 6 workers detect it in one round, 10 were no faster on a 6-core (PLAN 2.10, one exploratory run); never measured on a phone. */
const MAX_WORKERS = 6;
const WORKERS = Math.max(1, Math.min(MAX_WORKERS, (navigator.hardwareConcurrency || 2) - 1)); // not tuned: one core is left to the page, and 2 cores are assumed when the browser hides the count
let lastLang: string | undefined; // last value written to storage "lang"
// A detector/OCR run that never settles blocks its worker for good (ORT's one run at a time), and with it the page and the analyses queue.
// ponytail: 60 s is a guess, about 10x the slowest phone run seen (a 2500 px tile, 4-6 s); lower it once hang timings are measured. A restart
// costs a model boot (~1-4 s), so a too-short deadline only slows pages; the first job on a fresh worker waits for that boot inside the deadline.
const DETECTOR_DEADLINE = 60_000;
// the language of the last page read (persisted by translateUrl) says which recognizer each worker loads at boot
const detectors = pool("detector-worker.js", "models/detector.onnx", WORKERS, async () => ({ wasmPaths: browser.runtime.getURL("ort/"), ocrBase: browser.runtime.getURL("ocr/"), warm: (await browser.storage.local.get("lang")).lang as string | undefined }), WORKERS, 0, DETECTOR_DEADLINE);
const detect: Env["detect"] = (chw, w, h) => detectors.run({ chw, w, h }, [chw.buffer]);
const ocr: Env["ocr"] = (img, lang) => detectors.run<OcrResult>({ ocr: img, lang }, [img.data.buffer]).then(({ text, ruby, mass, letters, weak, rows, short, garbled, faint, doubt }) => ({ text, ruby, ...(mass !== undefined ? { mass } : {}), ...(letters !== undefined ? { letters } : {}), ...(weak ? { weak } : {}), ...(rows ? { rows } : {}), ...(short ? { short } : {}), ...(garbled ? { garbled } : {}), ...(faint ? { faint } : {}), ...(doubt !== undefined ? { doubt } : {}) }));
// Models that are not in the XPI (models.ts) download once, never in a page's way: one download per model at a time, and a failed one
// is shown in the options page (`failed`: why) and not retried until the next background start.
const failed = new Map<string, string>(), fetching = new Set<string>();
function prefetch(files: ModelFile[], report: (s: MangaStatus) => void) {
  const id = files[0]!.name;
  if (failed.has(id) || fetching.has(id)) return;
  fetching.add(id);
  ensureModel(files, (s) => {
    if (s.state === "error") { failed.set(id, s.error); console.warn(`[translator] ${id} download failed: ${s.error}`); }
    report(s);
  }).catch(() => undefined).finally(() => fetching.delete(id));
}
// Better Japanese OCR (manga-ocr.ts). The 117 MB model downloads at every background start while it is not stored. Until it is there a weak
// bubble keeps PP-OCR's reading. Its sessions live in a dedicated worker (a one-worker pool) that the first weakly read bubble boots and that is terminated
// after a minute without a read, or when a read gets no answer for 30 s. The first read of a new worker also builds the two sessions (117 MB, the encoder
// moved to the worker, the decoder and vocab with it): it gets 60 s more, unmeasured on a phone, as the read deadline alone would kill a slow build every time.
/** manga-ocr worker: ended after MANGA_IDLE ms without a read, restarted after MANGA_DEADLINE ms without an answer; its first read gets MANGA_BOOT ms more (sessions build). Guesses, unmeasured on a phone (above). */
const MANGA_IDLE = 60_000, MANGA_DEADLINE = 30_000, MANGA_BOOT = 60_000;
const mangaStatus = throttled((s) => void browser.storage.local.set({ jocr: s }));
const mangaWorkers = pool("manga-ocr-worker.js", async () => {
  if (!(await mangaReady())) { prefetch(MANGA_FILES, mangaStatus); throw new Error("the model is not downloaded yet"); }
  return modelBytes(MANGA_FILES[0]!);
}, 1, async () => ({ wasmPaths: browser.runtime.getURL("ort/"), ...(await loadMangaRest()) }), 0, MANGA_IDLE, MANGA_DEADLINE, MANGA_BOOT);
const readManga = escalator(mangaWorkers, (m) => console.log(`[translator] ${m}`));
prefetch(MANGA_FILES, mangaStatus);
// Inpainting (text over art): a session is ~330–490 MB, so at most two workers on desktop and one, with smaller crops, on
// a phone. One is started when a site is enabled, or once an image is analysed (it loads while the translator answers,
// not while the detectors boot); the second only while both would be busy.
const android = /Android/i.test(navigator.userAgent);
/** AOT inpaint workers at most (~400 MB each, see above) and the longest side (px) of a crop sent to the AOT and LaMa models (sharpness of the erased art against memory); a phone gets less of both. Unmeasured memory bounds. */
const INPAINT_WORKERS = android ? 1 : 2, INPAINT_SIDE = android ? 384 : 512;
const inpainters = pool("inpaint-worker.js", "inpaint/aot.onnx", INPAINT_WORKERS, async () => ({ wasmPaths: browser.runtime.getURL("ort/") }), 0);
const inpaint: Env["inpaint"] = { maxSide: INPAINT_SIDE, run: (job) => inpainters.run<{ out: Uint8Array }>({ job }, [job.rgb.buffer, job.mask.buffer]).then((r) => r.out) };
// "Better erase over art" (inpaint.ts): LaMa repaints the lettering over art that AOT smears, comic-text-detector's glyph mask
// narrows see-through captions. Both models download once (models.ts), never in a page's way: LaMa at background start, the
// glyph model on the first see-through caption; until a model is there its units use AOT / the pixel mask. Each runs in its own
// worker (one, as the AOT session is already ~400 MB), terminated after a minute (glyphs: 20 s) without a job, and restarted when a job gets no
// answer for 120 s (glyphs: 30 s). A call that fails or takes too long falls back (inpaint.ts), so a broken model changes nothing for a page.
const modelBytes = async (f: ModelFile) => { const b = await cachedModel(f); return (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : b.slice()).buffer as ArrayBuffer; };
const ort = async () => ({ wasmPaths: browser.runtime.getURL("ort/") });
/** LaMa worker: ended after LAMA_IDLE ms without a job, restarted after LAMA_DEADLINE ms silent; glyph-segmentation worker: SEG_IDLE / SEG_DEADLINE (comment above). Guesses, unmeasured. */
const LAMA_IDLE = 60_000, LAMA_DEADLINE = 120_000, SEG_IDLE = 20_000, SEG_DEADLINE = 30_000;
const lamaWorkers = pool("inpaint-worker.js", () => modelBytes(LAMA_MODEL), 1, async () => ({ ...(await ort()), kind: "lama" }), 0, LAMA_IDLE, LAMA_DEADLINE);
const segWorkers = pool("inpaint-worker.js", () => modelBytes(SEG_MODEL), 1, async () => ({ ...(await ort()), kind: "seg" }), 0, SEG_IDLE, SEG_DEADLINE);
// what the options page shows for the erase models (erase-status.ts)
const eraseStatus = createEraseStatus((v) => void browser.storage.local.set({ erase: v }));
const fetchModel = (f: ModelFile) => prefetch([f], f === LAMA_MODEL ? eraseStatus.lama : eraseStatus.text);
/** Resolves when `f` is stored; else starts its download and rejects (with why, once it failed): its units use AOT / the pixel mask meanwhile. */
async function present(f: ModelFile) {
  if (await hasModel(f)) return;
  const why = failed.get(f.name);
  if (why) throw new Error(why);
  fetchModel(f);
  throw new Error(`${f.name} model is not downloaded yet`);
}
// Android: at most one big inpaint model (AOT, LaMa or glyph segmentation, 340-400 MB each) is resident. A job of one kind waits for
// the others' jobs, stops their workers (they boot again on demand) and runs; the glyph model is released right after its last job.
const active = { aot: 0, lama: 0, seg: 0 }, waiting: (() => void)[] = [];
type Model = keyof typeof active;
const stops: Record<Model, () => void> = { aot: inpainters.stop, lama: lamaWorkers.stop, seg: segWorkers.stop };
async function resident<T>(kind: Model, job: () => Promise<T>): Promise<T> {
  if (!android) return job();
  const others = (Object.keys(active) as Model[]).filter((k) => k !== kind);
  while (others.some((k) => active[k] > 0)) { const gate = Promise.withResolvers<void>(); waiting.push(gate.resolve); await gate.promise; }
  for (const k of others) stops[k]();
  active[kind]++;
  try { return await job(); }
  finally {
    active[kind]--;
    if (kind === "seg" && !active.seg) stops.seg();
    for (const wake of waiting.splice(0)) wake();
  }
}
/** The AOT worker boots ahead of need, except on Android while LaMa or glyph segmentation holds the memory. */
const warmInpainter = () => { if (!(android && (active.lama || active.seg))) void inpainters.start(1, true).catch(() => undefined); };
const betterInpaint: Env["inpaint"] = {
  maxSide: inpaint.maxSide,
  run: (job) => resident("aot", () => inpaint.run(job)),
  lama: {
    maxSide: INPAINT_SIDE,
    run: async (job) => { await present(LAMA_MODEL); return resident("lama", () => lamaWorkers.run<{ out: Uint8Array }>({ job }, [job.rgb.buffer, job.mask.buffer]).then((r) => r.out)); },
    seg: async (job) => { await present(SEG_MODEL); return resident("seg", () => segWorkers.run<{ out: Uint8Array }>({ job }, [job.rgb.buffer]).then((r) => r.out)); },
  },
};
// LaMa downloads at every background start while it is not stored; the glyph model only when the first see-through caption needs it
fetchModel(LAMA_MODEL);
void hasModel(SEG_MODEL).then((has) => { if (has) eraseStatus.text({ state: "ready" }); }).catch(() => undefined);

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
  const a = Number(v4[1]), b = Number(v4[2]); // not tuned: the return below lists the standard private and reserved IPv4 ranges
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
}

/** Tries to download an image (network error, 5xx, 408) and the first wait between them (IMAGE_BACKOFF x 2^i, 75-125% jitter: 1 s, 2 s, 4 s, 8 s, 16 s). Chosen for the manhwa site's Cloudflare 520s, otherwise unmeasured. Test: reader-flow.test.ts "an image that always answers 5xx is tried 6 times, 1, 2, 4, 8 and 16 s apart". */
const IMAGE_TRIES = 6, IMAGE_BACKOFF = 1000;
/** Longest wait a 429's Retry-After is obeyed (one retry): a guess, no host's value was measured. Test: reader-flow.test.ts "a 429 waits Retry-After, at most 10 s". */
const RETRY_AFTER_CAP = 10_000;
/**
 * fetch with exponential backoff + jitter on network errors, 5xx and 408 (the manhwa site's Cloudflare 520s). A 429 gets one retry after its
 * Retry-After (at most 10 s). Any other 4xx (hotlink 403, expired 404…) and a redirect to a non-public address fail at once.
 */
async function get(url: string, tries = IMAGE_TRIES): Promise<Response> {
  let limited = false;
  for (let i = 0; ; i++) {
    let wait = IMAGE_BACKOFF * 2 ** i * (0.75 + Math.random() / 2), failure: unknown, final = false;
    try {
      const r = await fetch(url);
      if (r.ok && publicUrl(r.url || url)) return r;
      failure = new Error(r.ok ? "The image redirected to a non-public address" : `HTTP ${r.status}`);
      if (r.status === 429 && !limited) { limited = true; wait = Math.min(RETRY_AFTER_CAP, Number(r.headers.get("Retry-After")) * 1000 || wait); } // not tuned: HTTP status 429
      else final = r.ok || (r.status < 500 && r.status !== 408); // not tuned: HTTP status (a 4xx fails at once, 5xx and 408 are retried)
    } catch (e) { failure = e; }
    if (final || i >= tries - 1) throw failure;
    await new Promise((res) => setTimeout(res, wait));
  }
}

/**
 * WINDOW: tallest slice (px) of an image analysed and translated in one call (a taller strip is cut into windows); OVERLAP: what consecutive windows share (a unit belongs to the
 * window holding its centre, half the overlap each side). Desktop canvases take far taller images than Android's 4096 px; one window per image means one detection pass with
 * every chunk in parallel and one translate call (a 9000 px page as three 4096 px windows took 6.6–9.8 s, in series). 16384 and 512 themselves were never measured.
 * Test: reader-flow.test.ts "a strip taller than one window is cut in overlapping windows and each unit is kept once".
 */
const WINDOW = 16384, OVERLAP = 512;
/** Provider (translate) calls at once, one per analysed window; unmeasured. The analyses and speculative-download queues are serial by design (`queue(1)`: local analyses one at a time, foreground first). Test: reader-flow.test.ts "a strip's windows are translated four at a time". */
const NETWORK_CALLS = 4;
const analyses = queue(1), network = queue(NETWORK_CALLS), upcomingDownloads = queue(1, true);
let foregroundPreparing = 0;
/**
 * Fetch, decode, analyse every window, and translate each window as soon as it is analysed. The context a window gets
 * is the original text of everything analysed before it (analyses finish in request order), so translations run in
 * parallel instead of waiting for the previous page's English.
 */
/** `patches`: once the units are returned, the inpainted patch of each `pending` unit by index (null = it failed). */
async function translateUrl(url: string, env: Env, context: () => Promise<Context>, job: Translation, pixels?: Pixels): Promise<{ units: Unit[]; patches: Promise<Record<number, string | null>> }> {
  // A page's logo, spinner or ad may be an SVG or broken image: that failure belongs to the image, not the whole page.
  const download = () => (pixels ? createImageBitmap(new Blob([pixels.png])) : get(url).then((r) => r.blob()).then((b) => createImageBitmap(b)))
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
        warmInpainter();
        if (a.lang) { // a page that read nothing and knew no language says nothing of the series'
          ctx.lang = a.lang;
          job.story.lang = a.lang;
          if (a.lang !== lastLang) void browser.storage.local.set({ lang: (lastLang = a.lang) });
        }
        // translated again: this page's own lines are already in the story (they are not history for themselves, and not added twice)
        const previous = (job.again ? ctx.previous.filter((s) => !a.sources.includes(s)) : ctx.previous).slice(-HISTORY);
        if (!job.again) ctx.previous = [...ctx.previous, ...a.sources].slice(-HISTORY);
        // Record only this page's provider writes, never the whole speculative context (which later pages also edit).
        const glossary = new Proxy(ctx.glossary, { set(target, name, value: string) {
          if (typeof name === "string") job.story.glossary[name] = value;
          return Reflect.set(target, name, value);
        } });
        return { sources: a.sources, translate: () => a.translate({ previous, glossary, pinned: ctx.pinned }), patches: () => a.patches() };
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
    for (const [i, u] of (await local).entries()) // not tuned: a box's centre is the midpoint of its y range
      if ((u.box.y1 + u.box.y2) / 2 >= from && (u.box.y1 + u.box.y2) / 2 < to) {
        units.push(shifted(u, top));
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
  cv.getContext("2d")!.putImageData(new ImageData(pixels.data as Uint8ClampedArray<ArrayBuffer>, pixels.width, pixels.height), 0, 0);
  const bytes = new Uint8Array(await (await cv.convertToBlob({ type: "image/png" })).arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); // not tuned: 32768 bytes per call keeps the argument list under the engine's limit
  return btoa(s);
}

// Per series: the story so far (`ctx<version>:<model tag>:<series>`, original-language lines and language: versioned, per model) and the glossary
// (`gloss:<series>`: never versioned, never per model; see glossary.ts). Both are loaded once and shared, so entries from parallel translations land in
// one object. The Context handed out holds the series' one glossary object: every model tag and every running job sees the same entries and pins.
const contexts = new Map<string, Promise<Context>>();
const glossaries = new Map<string, Promise<Glossary>>();
// getKeys() (Firefox 143+) reads no values; before it, `get(null)` loads every row once.
const allKeys = async () => (browser.storage.local.getKeys ? browser.storage.local.getKeys() : Object.keys(await browser.storage.local.get(null)));
const glossaryOf = (key: string) => {
  let g = glossaries.get(key);
  if (!g) glossaries.set(key, (g = browser.storage.local.get(key).then((r): Glossary => {
    const saved = r[key] as Partial<Glossary> | undefined;
    return { glossary: { ...saved?.glossary }, pinned: { ...saved?.pinned } };
  })));
  return g;
};
const contextOf = (key: string, glossKey: string) => {
  let c = contexts.get(key);
  if (!c) contexts.set(key, (c = Promise.all([browser.storage.local.get(key), glossaryOf(glossKey)]).then(([r, g]): Context => {
    const row = r[key] as Partial<Context> | undefined;
    return { previous: row?.previous ?? [], lang: row?.lang, glossary: g.glossary, pinned: g.pinned };
  })));
  return c;
};
/** Both rows of a series' context: the story (without the glossary) and the glossary. */
const saveContext = (key: string, glossKey: string, ctx: Context) => browser.storage.local.set({ [key]: { previous: ctx.previous, lang: ctx.lang }, [glossKey]: { glossary: ctx.glossary, pinned: ctx.pinned ?? {} } });
type PrefetchOwner = { cancelled: boolean; contexts: Map<string, Promise<Context>> };
const prefetchOwners = new Map<string, PrefetchOwner>();

const loadSettings = async () => normalize((await browser.storage.local.get("settings")).settings);

// The model tag `ready` queries answer for: read once, dropped when the settings change (the pill asks every second while pages are still translating).
let readyTag: Promise<string> | undefined;
browser.storage.onChanged.addListener((changes, area) => { if (area === "local" && changes.settings) readyTag = undefined; });
const patchJobs = new Map<string, Promise<Record<number, string | null>>>();
type PageStory = { glossary: Record<string, string>; lang?: Context["lang"] };
/** Keys of images whose translation returned units (a page still inpainting counts): what the pill reports as pretranslated. */
const replied = new Set<string>(); // ponytail: grows by one short key per page read until the background restarts
type Translation = { src: string; waiters: number; promise: Promise<TranslateReply>; sources: Promise<string[]>; sourceReady(lines: string[]): void; story: PageStory; foreground: boolean; started: boolean; cancelled: boolean; owner?: PrefetchOwner; /** asked again by the user: reply not taken from the cache, higher temperature */ again: boolean };
/** Sampling temperature of a "translate again" request: first translations stay at 0 so a reload shows the same English, this one asks for another wording. 0.7 is unmeasured (no run compared other values). Test: reader-flow.test.ts "translate again skips the cached reply, asks with temperature 0.7 ...". */
const RETRANSLATE_TEMPERATURE = 0.7;
const translations = new Map<string, Translation>();
/** Speculative pre-translations running at once; a further `prefetch` is refused and the page asks again on its next tick. "Three speculative pipelines overlap network waits" (comment at the use), unmeasured. Test: reader-flow.test.ts "three future pages overlap providers ..." (a fourth is refused). */
const PREFETCH_CAP = 3;
let prefetching = 0;
/** Images with a translate() call still running (any caller): what the pill's `ready` query calls pending; no reply and not in flight means failed. */
type ReadyState = "ready" | "pending" | "failed";
const inFlight = new Map<string, number>();
async function translate(src: string, page: string, owner?: PrefetchOwner, pixels?: Pixels, again = false): Promise<TranslateReply> {
  if (pixels ? !/^px:/.test(src) || !pixels.png.byteLength : !publicUrl(src)) return { error: "Refused: the image is not at a public web address", image: true };
  const ahead = owner !== undefined;
  let preparing = !ahead;
  if (preparing) foregroundPreparing++;
  inFlight.set(src, (inFlight.get(src) ?? 0) + 1);
  try {
    const settings = await loadSettings();
    if (owner?.cancelled) return { error: "Prefetch cancelled" };
    const tag = modelTag(settings);
    const key = `tl${CACHE_VERSION}:${tag}:${src}`, ctxKey = `ctx${CACHE_VERSION}:${tag}:${series(page)}`, storyKey = `story${CACHE_VERSION}:${tag}:${src}`, gKey = glossaryKey(series(page));
    if (again) await patchJobs.get(key)?.catch(() => undefined); // an earlier job still writing its inpainted row must not land after the new one
    let job = translations.get(key);
    if (again || !job || job.cancelled) { // "translate again" never joins a running or finished job
      const sources = Promise.withResolvers<string[]>();
      const entry: Translation = { src, waiters: 0, promise: undefined as unknown as Promise<TranslateReply>, sources: sources.promise, sourceReady: sources.resolve, story: { glossary: {} }, foreground: !ahead, started: false, cancelled: false, owner, again };
      job = entry;
      entry.promise = run(entry).catch((e: unknown) => ({ error: String(e instanceof Error ? e.message : e) })).then((r) => { if ("units" in r) replied.add(key); return r; }).finally(() => entry.sourceReady([]));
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
        const ctx = previous ? await previous : structuredClone(await contextOf(ctxKey, gKey));
        ctx.previous = [...ctx.previous, ...lines.filter((s) => !ctx.previous.includes(s))].slice(-HISTORY);
        if (joined.story.lang) ctx.lang = joined.story.lang;
        return ctx;
      }));
      void joined.promise.then(async () => {
        if (owner.cancelled) return;
        const ctx = await owner.contexts.get(ctxKey)!;
        mergeGlossary(ctx, joined.story.glossary);
      }).catch(() => undefined);
    }
    if (!ahead) {
      job.waiters++; // released by `abandon` (nothing awaits between joining the job here and this line)
      // Navigation adopts already-read OCR immediately, without waiting for its provider or importing future pages.
      const lines = await job.sources;
      const ctx = await contextOf(ctxKey, gKey), fresh = lines.filter((s) => !ctx.previous.includes(s));
      if (fresh.length || (job.story.lang && ctx.lang !== job.story.lang)) {
        ctx.previous = [...ctx.previous, ...fresh].slice(-HISTORY);
        if (job.story.lang) ctx.lang = job.story.lang;
        await saveContext(ctxKey, gKey, ctx);
      }
      foregroundPreparing--; preparing = false;
      analyses.wake(); upcomingDownloads.wake();
    }
    const reply = await job.promise;
    if (!ahead && "units" in reply) {
      const ctx = await contextOf(ctxKey, gKey);
      mergeGlossary(ctx, job.story.glossary);
      await saveContext(ctxKey, gKey, ctx);
    }
    if (!("units" in reply)) return reply;
    const fixes = pinnedFixes((await glossaryOf(gKey)).pinned); // the user's pinned spellings also correct the English; cached rows and `reply` stay as they are
    return fixes.length ? { ...reply, units: reply.units.map((u) => respellUnit(u, fixes)) } : reply;
    async function run(entry: Translation): Promise<TranslateReply> {
      const context = () => {
        const current = contextOf(ctxKey, gKey);
        if (!owner) return current;
        if (!owner.contexts.has(ctxKey)) owner.contexts.set(ctxKey, current.then((ctx) => structuredClone(ctx)));
        return owner.contexts.get(ctxKey)!;
      };
      const saved = await browser.storage.local.get([key, storyKey]), hit = saved[key];
      if (hit && !again) { // "translate again" skips the cached reply
        if (saved[storyKey]) Object.assign(entry.story, saved[storyKey] as PageStory);
        entry.sourceReady((hit as Unit[]).map((u) => u.src));
        if (owner) await analyses(async () => {
          const ctx = await context(), fresh = (hit as Unit[]).map((u) => u.src).filter((s) => !ctx.previous.includes(s));
          ctx.previous = [...ctx.previous, ...fresh].slice(-HISTORY);
          mergeGlossary(ctx, entry.story.glossary);
          if (entry.story.lang) ctx.lang = entry.story.lang;
        }, () => !entry.foreground, () => entry.cancelled);
        return { units: hit as Unit[], key };
      }
      if (!(await usable(settings)).length)
        return { error: settings.provider === "chatgpt" ? (await status()).signedIn
          ? "Signed in to ChatGPT, but plan usage isn't enabled: enable it in options or choose another provider"
          : "Not signed in to ChatGPT: open the extension's options" : `No ${PROVIDERS[settings.provider].label} key: open the extension's options` };
      const env: Env = { detect, ocr: withMangaOcr(ocr, readManga), patch, inpaint: betterInpaint, settings, temperature: again ? RETRANSLATE_TEMPERATURE : undefined, log: (m) => console.log(`[translator] ${m}`) };
      void detectors.start().catch(() => undefined); // model load overlaps the image download
      try {
        const { units, patches } = await translateUrl(src, env, context, entry, pixels);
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
    const left = inFlight.get(src)! - 1;
    if (left) inFlight.set(src, left); else inFlight.delete(src);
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

/** The glossary of the page the sender tab shows. The series comes from the tab's own URL, never from what the page script says; the edit switch must be on. */
async function senderGlossary(sender: { tab?: { url?: string } }): Promise<{ series: string; key: string; g: Glossary } | { error: string }> {
  const url = sender.tab?.url;
  if (!url || !/^https?:/.test(url)) return { error: "No web page to edit the glossary of" };
  if (!(await loadSettings()).editGlossary) return { error: "Glossary editing is off in the options" };
  try {
    const name = series(url), key = glossaryKey(name);
    return { series: name, key, g: await glossaryOf(key) };
  } catch { return { error: "Not a page address" }; }
}
async function getGlossary(sender: { tab?: { url?: string } }): Promise<{ entries: [string, string][] } | { error: string }> {
  const at = await senderGlossary(sender);
  return "error" in at ? at : { entries: Object.entries(at.g.glossary) };
}
const replace = <T extends object>(into: T, from: T) => { for (const k of Object.keys(into)) delete (into as Record<string, unknown>)[k]; Object.assign(into, from); };
/** The page's edited list becomes the series glossary (pinned, see glossary.ts); `renames` are the spelling changes for text already on screen. Prefetches running for this series take it too. */
async function saveGlossary(sender: { tab?: { url?: string } }, raw: unknown): Promise<{ renames: Rename[] } | { error: string }> {
  const clean = cleanEntries(raw);
  if ("error" in clean) return clean;
  const at = await senderGlossary(sender);
  if ("error" in at) return at;
  const renames = applyEdit(at.g, clean.entries);
  await browser.storage.local.set({ [at.key]: at.g });
  for (const owner of prefetchOwners.values()) for (const [ctxKey, copy] of owner.contexts) if (ctxKey.endsWith(`:${at.series}`)) { const c = await copy; replace(c.glossary, at.g.glossary); replace(c.pinned ??= {}, at.g.pinned); }
  return { renames };
}
/** Rows per `remove()` call (the reason is in the comment below). A round number far under the 4,044-row case, never tuned. Test: reader-flow.test.ts "clearing rows removes at most 100 at a time". */
const REMOVE_BATCH = 100;
/** Removes rows in batches of 100: one `remove` of thousands of page rows reads every old value for its `onChanged` payload (4,044 rows, 437 MB: a 4.4 GB memory peak and a 2 s freeze of every extension page in Firefox 155). */
async function removeRows(keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += REMOVE_BATCH) await browser.storage.local.remove(keys.slice(i, i + REMOVE_BATCH));
}
/** "Clear glossaries": every `gloss:` row, and the shared in-memory glossaries emptied in place (running translations hold them). */
async function clearGlossaries(): Promise<void> {
  const keys = await allKeys();
  await removeRows(keys.filter(isGlossaryKey));
  for (const loaded of glossaries.values()) { const g = await loaded; replace(g.glossary, {}); replace(g.pinned, {}); }
}

/** "Clear translated pages": every cached page and its patches, all versions, and the in-memory copies (the pill's replies, finished jobs); settings and `ctx` rows stay. Jobs still running finish and cache normally. */
async function clearPages(): Promise<void> {
  const keys = await allKeys();
  await removeRows(pageKeys(keys));
  replied.clear();
  for (const [key, job] of translations) if (!inFlight.has(job.src)) translations.delete(key);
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
  if (area === "local" && Object.entries(changes).some(([k, c]) => k.startsWith("site:") && c.newValue === true)) warmInpainter();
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
void (async () => {
  const keys = await allKeys();
  const old = keys.filter((k) => { const m = /^(?:tl|ctx|story)(\d*):/.exec(k); return m ? m[1] !== String(CACHE_VERSION) : k.startsWith("error:"); });
  await removeRows(old);
})().catch((e) => console.warn("[translator] cache cleanup failed:", e));

browser.runtime.onMessage.addListener((msg: Msg, sender) => {
  if (msg.type === "translate") return translate(msg.src, msg.page, undefined, msg.pixels, msg.again === true);
  if (msg.type === "patches") return patchesOf(msg.key);
  if (msg.type === "clear-pages") return clearPages();
  if (msg.type === "glossary-get") return getGlossary(sender);
  if (msg.type === "glossary-save") return saveGlossary(sender, msg.entries);
  if (msg.type === "clear-glossaries") return clearGlossaries();
  if (msg.type === "ready") return (readyTag ??= loadSettings().then(modelTag)).then((tag) => msg.srcs.map((src): ReadyState => replied.has(`tl${CACHE_VERSION}:${tag}:${src}`) ? "ready" : inFlight.has(src) ? "pending" : "failed"));
  if (msg.type === "prefetch") {
    // Three speculative pipelines overlap network waits; local analyses remain serial and foreground-first.
    if (prefetching >= PREFETCH_CAP) return Promise.resolve(false);
    prefetching++;
    let owner = prefetchOwners.get(msg.owner);
    if (!owner) prefetchOwners.set(msg.owner, (owner = { cancelled: false, contexts: new Map() }));
    void translate(msg.src, msg.page, owner, msg.pixels).finally(() => { prefetching--; });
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
