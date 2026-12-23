// Persistent background: fetch and translate images, cache results, and keep per-series context.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import "./ext";
import type { Msg, MoreReply, OptionsReply, PatchReply, Pixels, Side, TranslateReply } from "./ext";
import { analyzeImage, PROMPT_ID, shifted, STRIP, type Context, type Env, type Img, type Reply, type Unit } from "./pipeline";
import { flatRow } from "./strip";
import { applyEdit, cleanEntries, glossaryKey, HISTORY, isGlossaryKey, mergeGlossary, pinnedFixes, respellUnit, type Glossary, type Rename } from "./glossary";
import { ping } from "./providers";
import { dirKey, dirOf, normalize, PROVIDERS, siteKey, tryOrder, type Dir } from "./settings";
import { pageKeys } from "./pagecache";
import { dropPages, getPage, putPage, type PageStory } from "./pagestore";
import { series } from "./series";
import type { Box, Mask } from "./pixels";
import type { OcrResult } from "./ocr";
import { patchPixels } from "./clean";
import { CHARSPOT_FILES, reader, withCharspot } from "./charspot";
import { cachedModel, dropOtherModels, hasModel, type ModelFile, type ModelStatus } from "./models";
import { LAMA_MODEL, SEG_MODEL } from "./inpaint";
import { ensureModel, throttled } from "./erase-status";
import { createPool, type PoolHost } from "./pool";
import { queue } from "./queue";

const CACHE_VERSION = 76; // Bump when a stored page changes (its units, story or erase): older pages are dropped at start and rendered again from their stored replies. What each version changed: docs/cutoffs.md.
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
const ocr: Env["ocr"] = (img, lang) => detectors.run<OcrResult>({ ocr: img, lang }, [img.data.buffer]).then(({ text, ruby, mass, letters, weak, garbled, faint, doubt }) => ({ text, ruby, ...(mass !== undefined ? { mass } : {}), ...(letters !== undefined ? { letters } : {}), ...(weak ? { weak } : {}), ...(garbled ? { garbled } : {}), ...(faint ? { faint } : {}), ...(doubt !== undefined ? { doubt } : {}) }));
// Models that are not in the XPI (models.ts) download once, never in a page's way: one download per model at a time, and a failed one
// is shown in the options page (`failed`: why) and not retried until the next background start.
const failed = new Map<string, string>(), fetching = new Set<string>();
function prefetch(files: ModelFile[], report: (s: ModelStatus) => void) {
  const id = files[0]!.name;
  if (failed.has(id) || fetching.has(id)) return;
  fetching.add(id);
  ensureModel(files, (s) => {
    if (s.state === "error") { failed.set(id, s.error); console.warn(`[translator] ${id} download failed: ${s.error}`); }
    report(s);
  }).catch(() => undefined).finally(() => fetching.delete(id));
}
// Japanese OCR (charspot.ts). The 13 MB model downloads at every background start while it is not stored; until it is there Japanese keeps PP-OCR's reading.
// Its sessions live in their own workers, which the first Japanese crops boot and which are terminated after a minute without a read, or when
// a read gets no answer for 30 s. The first read of a new worker also builds the session.
/** CharSpot workers (about 200 MB each while they live), started one by one while every other is busy; ended after CHARSPOT_IDLE ms without a read, restarted after CHARSPOT_DEADLINE ms without an answer; its first read gets CHARSPOT_BOOT ms more (session build). Guesses, unmeasured on a phone (above). */
const CHARSPOT_WORKERS = Math.min(WORKERS, /Android/i.test(navigator.userAgent) ? 2 : 4), CHARSPOT_IDLE = 60_000, CHARSPOT_DEADLINE = 30_000, CHARSPOT_BOOT = 60_000;
const charspotStatus = throttled((s) => void browser.storage.local.set({ jocr: s }));
const charspotWorkers = pool("charspot-worker.js", async () => {
  if (!(await Promise.all(CHARSPOT_FILES.map((f) => hasModel(f)))).every(Boolean)) { prefetch(CHARSPOT_FILES, charspotStatus); throw new Error("the model is not downloaded yet"); }
  return modelBytes(CHARSPOT_FILES[0]);
}, CHARSPOT_WORKERS, async () => ({ wasmPaths: browser.runtime.getURL("ort/"), vocab: await vocabText() }), 0, CHARSPOT_IDLE, CHARSPOT_DEADLINE, CHARSPOT_BOOT);
/** The vocabulary, "" while it is not stored: loading never starts a download, and the model's own check above names the reason. */
const vocabText = async () => ((await hasModel(CHARSPOT_FILES[1])) ? new TextDecoder().decode(await cachedModel(CHARSPOT_FILES[1])) : "");
const readChars = reader(charspotWorkers, (m) => console.log(`[translator] ${m}`));
prefetch(CHARSPOT_FILES, charspotStatus);
// Inpainting (text over art): a session is ~330–490 MB, so at most two workers on desktop and one, with smaller crops, on
// a phone. One is started when a site is enabled, or once an image is analysed (it loads while the translator answers,
// not while the detectors boot); the second only while both would be busy.
const android = /Android/i.test(navigator.userAgent);
/** AOT, and LaMa, inpaint workers at most (~400 MB each, see above) and the longest side (px) of a crop sent to the AOT and LaMa models (sharpness of the erased art against memory); a phone gets less of both. Unmeasured memory bounds. */
const INPAINT_WORKERS = android ? 1 : 2, INPAINT_SIDE = android ? 384 : 512;
/** An AOT worker that answers no job for this long (ms) is restarted: its page falls back, and on Android the other erase models wait for it. The LaMa worker's limit; a guess. */
const INPAINT_DEADLINE = 120_000;
const inpainters = pool("inpaint-worker.js", "inpaint/aot.onnx", INPAINT_WORKERS, async () => ({ wasmPaths: browser.runtime.getURL("ort/") }), 0, 0, INPAINT_DEADLINE);
const inpaint: Env["inpaint"] = { maxSide: INPAINT_SIDE, run: (job) => inpainters.run<{ out: Uint8Array }>({ job }, [job.rgb.buffer, job.mask.buffer]).then((r) => r.out) };
// "Better erase over art" (inpaint.ts, clean.ts): the glyph net says which pixels of a unit over art are lettering, LaMa repaints the large ones, which AOT smears.
// Both models download once (models.ts) at background start, never in a page's way; until they are there such units use the traced mask and AOT. Each runs in its own
// worker (one, as the AOT session is already ~400 MB), terminated after a minute (glyphs: 20 s) without a job, and restarted when a job gets no
// answer for 120 s. A call that fails or takes too long falls back, so a broken model changes nothing for a page.
const modelBytes = async (f: ModelFile) => { const b = await cachedModel(f); return (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : b.slice()).buffer as ArrayBuffer; };
const ort = async () => ({ wasmPaths: browser.runtime.getURL("ort/") });
/** LaMa worker: ended after LAMA_IDLE ms without a job, restarted after LAMA_DEADLINE ms silent; glyph-segmentation worker: SEG_IDLE / SEG_DEADLINE (comment above). Guesses, unmeasured. */
const LAMA_IDLE = 60_000, LAMA_DEADLINE = 120_000, SEG_IDLE = 20_000, SEG_DEADLINE = 120_000;
const lamaWorkers = pool("inpaint-worker.js", () => modelBytes(LAMA_MODEL), INPAINT_WORKERS, async () => ({ ...(await ort()), kind: "lama" }), 0, LAMA_IDLE, LAMA_DEADLINE);
const segWorkers = pool("inpaint-worker.js", () => modelBytes(SEG_MODEL), 1, async () => ({ ...(await ort()), kind: "seg" }), 0, SEG_IDLE, SEG_DEADLINE);
// what the options page shows for the erase models (erase-status.ts)
const eraseStatus = throttled((s) => void browser.storage.local.set({ erase: s })), ERASE_MODELS = [LAMA_MODEL, SEG_MODEL];
const fetchEraseModels = () => prefetch(ERASE_MODELS, eraseStatus);
/** Resolves when `f` is stored; else starts its download and rejects (with why, once it failed): its units use AOT / the traced mask meanwhile. */
async function present(f: ModelFile) {
  if (await hasModel(f)) return;
  const why = failed.get(ERASE_MODELS[0]!.name);
  if (why) throw new Error(why);
  fetchEraseModels();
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
/** The AOT worker boots ahead of need, except on Android while LaMa or glyph segmentation holds the memory. A page with text outside balloons (`overArt`) also boots those two while the translator answers (LaMa takes 4 s to load); a phone keeps one big model at a time. */
const warmInpainter = (overArt = false) => {
  if (!(android && (active.lama || active.seg))) void inpainters.start(1, true).catch(() => undefined);
  if (overArt && !android) for (const [f, workers] of [[SEG_MODEL, segWorkers], [LAMA_MODEL, lamaWorkers]] as const) void hasModel(f).then((stored) => (stored ? workers.start(1, true) : undefined)).catch(() => undefined);
};
const betterInpaint: Env["inpaint"] = {
  maxSide: inpaint.maxSide,
  run: (job) => resident("aot", () => inpaint.run(job)),
  lama: {
    maxSide: INPAINT_SIDE,
    run: async (job) => { await present(LAMA_MODEL); return resident("lama", () => lamaWorkers.run<{ out: Uint8Array }>({ job }, [job.rgb.buffer, job.mask.buffer]).then((r) => r.out)); },
    seg: async (job) => { await present(SEG_MODEL); return resident("seg", () => segWorkers.run<{ out: Uint8Array }>({ job }, [job.rgb.buffer]).then((r) => r.out)); },
  },
};
fetchEraseModels(); // at every background start, while one is not stored
void dropOtherModels([...CHARSPOT_FILES, ...ERASE_MODELS]).catch((e: unknown) => console.warn("[translator] dropping old models failed:", e));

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

/**
 * Tries to download an image (network error, 5xx, 408) and the first wait between them (IMAGE_BACKOFF x 2^i, 75-125% jitter: 1 s, 2 s, 4 s, 8 s, 16 s). Chosen for
 * the manhwa site's Cloudflare 520s, otherwise unmeasured.
 */
const IMAGE_TRIES = 6, IMAGE_BACKOFF = 1000;
/** Longest wait a 429's Retry-After is obeyed (one retry): a guess, no host's value was measured. Test: reader-flow.test.ts "a 429 waits Retry-After, at most 10 s". */
const RETRY_AFTER_CAP = 10_000;
/**
 * Longest one image download (response headers and body together) may take before it is aborted and tried again like a network error. A hung fetch otherwise holds
 * a foreground slot or the serial speculative-download queue forever. A guess, never measured.
 */
const IMAGE_TIMEOUT = 30_000;
/** The same for a neighbour image (one try): the page waits for it, and it is optional. A guess: it is on screen beside the page, so normally in the HTTP cache. */
const NEIGHBOUR_TIMEOUT = 5000;
/**
 * Downloads an image (the body read inside the attempt, so a stall there is retried too): fetch with exponential backoff + jitter on network errors, timeouts, 5xx and 408 (the manhwa site's Cloudflare 520s). A 429 gets one retry after its
 * Retry-After (at most 10 s). Any other 4xx (hotlink 403, expired 404…) and a redirect to a non-public address fail at once.
 * `redirect` "error": not even the request to the redirect's target is made (a followed one is only checked once it was).
 */
async function get(url: string, tries = IMAGE_TRIES, timeout = IMAGE_TIMEOUT, redirect: "follow" | "error" = "follow"): Promise<Blob> {
  let limited = false;
  for (let i = 0; ; i++) {
    let wait = IMAGE_BACKOFF * 2 ** i * (0.75 + Math.random() / 2), failure: unknown, final = false;
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), timeout);
    try {
      const r = await fetch(url, { signal: abort.signal, redirect });
      if (r.ok && publicUrl(r.url || url)) return await r.blob();
      failure = new Error(r.ok ? "The image redirected to a non-public address" : `HTTP ${r.status}`);
      if (r.status === 429 && !limited) { limited = true; wait = Math.min(RETRY_AFTER_CAP, Number(r.headers.get("Retry-After")) * 1000 || wait); } // not tuned: HTTP status 429
      else final = r.ok || (r.status < 500 && r.status !== 408); // not tuned: HTTP status (a 4xx fails at once, 5xx and 408 are retried)
    } catch (e) { failure = abort.signal.aborted ? new Error(`The image took longer than ${timeout / 1000} s to download`) : e; } finally { clearTimeout(timer); }
    if (final || i >= tries - 1) throw failure;
    await new Promise((res) => setTimeout(res, wait));
  }
}

/**
 * WINDOW: tallest slice (px) of an image analysed and translated in one call (a taller strip is cut into windows, top first, and its parts reach the page one by
 * one); OVERLAP: what consecutive windows share (a unit belongs to the window holding its centre, half the overlap each side). A webtoon page is one 14000 px
 * strip (about ten phone screens): as one window nothing was lettered until the whole strip was read and translated (17 s on a desktop, far longer on a phone); as
 * four, its top is up after about a quarter of that. Only a strip (taller than `STRIP` widths) is cut: any other image is one window whatever its size. Windows
 * overlap by at least a page width, so a balloon one window cuts is whole in the next. An image no taller than one window is one analysis and one translate call.
 * 4096 is a guess (the size a 9000 px page was once cut into: 6.6–9.8 s for three, in series); 512 was never measured.
 */
const WINDOW = 4096, OVERLAP = 512;
/** Rows of the image above or below that may be read with a page where the art runs through their join (content.ts `neighbour`; pipeline.ts `JOIN_EDGE`): this many page widths, at most the neighbour's height. A balloon reaching further past the join is cut; the farthest measured reaches 0.3. */
const JOIN_MARGIN = 0.5;
/**
 * Provider (translate) calls at once, one per analysed window; unmeasured. The analyses and speculative-download queues are serial by design (`queue(1)`: local
 * analyses one at a time, foreground first).
 */
const NETWORK_CALLS = 4;
const analyses = queue(1), network = queue(NETWORK_CALLS), upcomingDownloads = queue(1, true);
let foregroundPreparing = 0;
/**
 * One window's worth of a page's units: `units` in page order, `from` the index of its first unit in the whole page's unit list (earlier parts' units come first, so an index never changes
 * once a part has been delivered), and `patches()`: the inpainted patch of each `pending` unit of this part by index in the page (null = it failed).
 */
type Part = { from: number; units: Unit[]; open: Side[]; patches: () => Promise<Record<number, string | null>> };
/** How long (ms) the parts of a tall page that was not cached are kept for a reader still asking for them. A guess, a memory bound. */
const STRIP_KEEP = 5 * 60_000;
/** The images drawn directly above and below the one being translated (content.ts), when it is a slice of a longer strip. */
type Beside = { above?: string; below?: string };
/**
 * Fetch, decode, analyse every window, and translate each window as soon as it is analysed. The context a window gets
 * is the original text of everything analysed before it (analyses finish in request order), so translations run in
 * parallel instead of waiting for the previous page's English.
 * Returns once the windows are queued: one promise per window, top first, resolving when that window and every one before it is translated (a failed window fails its own part and the later ones). An image no taller than one window is one part.
 */
async function translateUrl(url: string, env: Env, context: () => Promise<Context>, job: Translation, pixels?: Pixels, beside: Beside = {}): Promise<Promise<Part>[]> {
  // A page's logo, spinner or ad may be an SVG or broken image: that failure belongs to the image, not the whole page.
  const page = () => (pixels ? createImageBitmap(new Blob([pixels.png])) : get(url).then((b) => createImageBitmap(b)))
    .catch((e: unknown) => { throw Object.assign(new Error(e instanceof Error ? e.message : String(e)), { image: true }); });
  // A neighbour that can't be read is left out, never the page's error; the page is then not cached, so a later visit reads the join. One try: it is on screen beside the page, so it is normally in the HTTP cache.
  const neighbour = (src?: string) => src === undefined ? undefined : get(src, 1, NEIGHBOUR_TIMEOUT, "error").then((b) => createImageBitmap(b)).catch((e: unknown) => { env.log(`neighbour image not read: ${e}`); env.partial?.(); return undefined; });
  const flat = (b: ImageBitmap, y: number) => {
    const cx = new OffscreenCanvas(b.width, 1).getContext("2d")!;
    cx.drawImage(b, 0, y, b.width, 1, 0, 0, b.width, 1);
    return flatRow(cx.getImageData(0, 0, b.width, 1).data, b.width, 0);
  };
  // The page's own edge rows are looked at first: nothing crosses a flat one, and the neighbour past it is not even fetched.
  const download = async () => {
    const bmp = await page(), flatTop = flat(bmp, 0), flatBottom = flat(bmp, bmp.height - 1);
    const [above, below] = await Promise.all([flatTop ? undefined : neighbour(beside.above), flatBottom ? undefined : neighbour(beside.below)]);
    return { bmp, above, below, flatTop, flatBottom };
  };
  const { bmp, above, below, flatTop, flatBottom } = job.foreground ? await download() : await upcomingDownloads(download, () => !job.foreground, () => job.cancelled, () => job.foreground || !foregroundPreparing);
  const W = bmp.width, H = bmp.height; // read after close() below would be 0
  // ponytail: all windows' pixels live at once (a 15k px strip ≈ 5 × 12 MB); window-at-a-time if phones run out of memory
  const windows: { top: number; units: Promise<Unit[]>; sources: Promise<string[]>; open: () => Promise<Side[]>; patches: () => Promise<Record<number, string | null>> }[] = [];
  try {
    // Rows of a neighbour that may be read with this image, where the art runs through the join. A join with a flat row on either side is blank: nothing crosses it.
    const margin = (n: ImageBitmap, y: number) => n.width === W && !flat(n, y) ? Math.min(Math.round(JOIN_MARGIN * W), n.height) : 0;
    const top = above ? margin(above, above.height - 1) : 0, bottom = below ? margin(below, 0) : 0;
    const overlap = Math.max(OVERLAP, W), size = H > STRIP * W ? Math.max(WINDOW, 2 * overlap) : H;
    for (let y0 = 0; ; y0 += size - overlap) {
      const end = Math.min(y0 + size, H), last = end === H;
      const from = y0 || -top, to = last ? H + bottom : end; // the window's rows, in this image's coordinates: the neighbours' rows are before 0 and from H on
      const cv = new OffscreenCanvas(W, to - from);
      const cx = cv.getContext("2d")!;
      if (from < 0) cx.drawImage(above!, 0, above!.height - top, W, top, 0, 0, W, top);
      cx.drawImage(bmp, 0, y0, W, end - y0, 0, y0 - from, W, end - y0);
      if (to > H) cx.drawImage(below!, 0, 0, W, bottom, 0, H - from, W, bottom);
      const data = cx.getImageData(0, 0, W, to - from);
      cv.width = cv.height = 1;
      // `page`: this image's rows of the window. `own`: a balloon belongs to the window whose middle part (not the overlap with the windows beside it) holds its centre, of this image's rows only.
      const rows: Parameters<typeof analyzeImage>[2] = { page: [Math.max(0, -from), Math.min(to, H) - from], own: [y0 ? overlap / 2 : top, last ? H - from : to - from - overlap / 2] };
      const analysis = analyses(async () => {
        if (last) job.started = true; // work still queued can be cancelled (`abandon`, `cancel-prefetch`): for a strip until its last window starts
        const ctx = await context();
        if (ctx.lang === "japanese") void charspotWorkers.start(CHARSPOT_WORKERS, true).catch(() => undefined); // it loads while the balloons are being found
        const a = await analyzeImage({ ...env, lang: ctx.lang }, data, rows);
        warmInpainter(a.overArt);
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
        const open: Side[] = [];
        if (!y0 && !flatTop && a.ends.above) open.push("above");
        if (last && !flatBottom && a.ends.below) open.push("below");
        return { open, sources: a.sources, translate: () => a.translate({ previous, glossary, pinned: ctx.pinned }, y0 ? undefined : (u) => { // only the first window's: a reader waits for the top
          const unit = u && shifted(u, from);
          if (unit) job.early.push(unit); else job.early.length = 0;
          for (const watch of job.watchers) watch(unit);
        }), patches: () => a.patches() };
      }, () => !job.foreground, () => job.cancelled, () => job.foreground || !foregroundPreparing);
      const units = analysis.then((a) => network(a.translate, () => !job.foreground, () => job.cancelled));
      void units.catch(() => undefined); // a window behind a failed one is never awaited (its part never starts)
      windows.push({ top: from, sources: analysis.then((a) => a.sources), open: () => analysis.then((a) => a.open), units, patches: () => analysis.then((a) => a.patches()) });
      if (last) break;
    }
  } finally { bmp.close(); above?.close(); below?.close(); }
  void Promise.all(windows.map((w) => w.sources)).then((sources) => job.sourceReady(sources.flat()), () => job.sourceReady([]));
  let upto: Promise<number> = Promise.resolve(0); // the page's units so far: part n starts where parts 0..n-1 end
  return windows.map(({ top, units: local, open, patches: windowPatches }) => {
    const part = upto.then(async (from): Promise<Part> => {
      const units = (await local).map((u) => shifted(u, top));
      return { from, units, open: await open(), patches: () => windowPatches().then((byWindow) => Object.fromEntries(units.flatMap((u, i) => u.pending ? [[from + i, byWindow[i] ?? null]] : []))) };
    });
    upto = part.then((p) => p.from + p.units.length);
    void upto.catch(() => undefined); // a part nobody asks for (the page was abandoned, or an earlier one failed) is not an unhandled rejection
    return part;
  });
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

/** The page's reading direction the user set for its site (absent: inferred), read from storage on every translation, so a change applies to the next page without a reload. */
const siteDir = async (url: string | undefined): Promise<Dir | undefined> => { if (!url) return undefined; const key = dirKey(url); return dirOf((await browser.storage.local.get(key))[key]); };
/** A page's cache row: its units as rendered by this CACHE_VERSION. Not keyed by the model: another model keeps the pages read so far ("translate again" asks
 * the new one). A forced direction changes the units, so it is part of the key; Auto has none. So are the neighbours a page is read with: a balloon on a join is in one reading and not the other. */
const pageKey = (dir: Dir | undefined, src: string, { above, below }: Beside = {}) => `tl${CACHE_VERSION}:${dir ? `${dir}:` : ""}${above || below ? `join${JSON.stringify([above ?? null, below ?? null])}` : ""}${src}`; // as JSON: an address may hold any delimiter
/** A page's provider replies (pipeline.ts `replyKey`), `rp:<prompt>:<image>:<items>`: kept across CACHE_VERSIONs, so a page rendered again by an update reuses its
 * English; scoped to the page, so another page with the same text asks with its own context, and "translate again" changes this page only. */
const repliesOf = (src: string): Env["replies"] => {
  const at = (k: string) => `rp:${PROMPT_ID}:${src}:${k}`;
  return { get: async (k) => (await browser.storage.local.get(at(k)))[at(k)] as Reply | undefined, set: (k, r) => browser.storage.local.set({ [at(k)]: r }) };
};
const patchJobs = new Map<string, Promise<Record<number, string | null>>>();
/** The parts of each tall page being translated, by the job id its `translate` reply named (`job`), until its cache row is written or it failed. */
const strips = { last: 0, parts: new Map<number, Promise<Part>[]>() };
/** Keys of images whose translation returned all its units (a page still inpainting counts; a tall strip counts once every part is translated): what the pill reports as pretranslated. */
const replied = new Set<string>(); // ponytail: grows by one short key per page read until the background restarts
/** `whole`: settles when every part of the page is translated (true), or one failed (false): a one-part job is whole at once. */
type Translation = { src: string; waiters: number; promise: Promise<TranslateReply>; whole: Promise<boolean>; sources: Promise<string[]>; sourceReady(lines: string[]): void; story: PageStory; foreground: boolean; started: boolean; cancelled: boolean; owner?: PrefetchOwner; /** asked again by the user: reply not taken from the cache, higher temperature */ again: boolean; /** balloons ready before the page's reply, and who is shown them */ early: Unit[]; watchers: ((u?: Unit) => void)[] };
/** Sampling temperature of a "translate again" request: first translations stay at 0 so a reload shows the same English, this one asks for another wording. */
const RETRANSLATE_TEMPERATURE = 0.7;
const translations = new Map<string, Translation>();
/** The job each foreground request (`ask`) waits for, until the page is whole or the request is abandoned. */
const asks = new Map<string, Translation>();
/**
 * Speculative pre-translations running at once; a further `prefetch` is refused and the page asks again on its next tick. "Three speculative pipelines overlap
 * network waits" (comment at the use), unmeasured.
 */
const PREFETCH_CAP = 3;
let prefetching = 0;
/** Images with a translate() call still running (any caller): what the pill's `ready` query calls pending; no reply and not in flight means failed. */
type ReadyState = "ready" | "pending" | "failed";
const inFlight = new Map<string, number>();
const leave = (src: string) => { const left = inFlight.get(src)! - 1; if (left) inFlight.set(src, left); else inFlight.delete(src); };
/** The user's pinned spellings (glossary.ts) also correct the English of a reply; the job's own units and the cached rows stay as they are. */
const respelled = async (gKey: string, units: Unit[]) => { const fixes = pinnedFixes((await glossaryOf(gKey)).pinned); return fixes.length ? units.map((u) => respellUnit(u, fixes)) : units; };
async function translate(src: string, page: string, owner?: PrefetchOwner, pixels?: Pixels, again = false, watcher?: { tab: number; ask: string }, asked: Beside & { ask?: string } = {}): Promise<TranslateReply> {
  if (pixels ? !/^px:/.test(src) || !pixels.png.byteLength : !publicUrl(src)) return { error: "Refused: the image is not at a public web address", image: true };
  const reachable = (s?: string) => (s && publicUrl(s) ? s : undefined); // the neighbours' addresses come from the page too
  const beside: Beside = { above: reachable(asked.above), below: reachable(asked.below) };
  const ahead = owner !== undefined;
  let preparing = !ahead;
  if (preparing) foregroundPreparing++;
  inFlight.set(src, (inFlight.get(src) ?? 0) + 1);
  try {
    const settings = await loadSettings();
    if (owner?.cancelled) return { error: "Prefetch cancelled" };
    const dir = await siteDir(page);
    const key = pageKey(dir, src, beside), ctxKey = `ctx:${series(page)}`, gKey = glossaryKey(series(page));
    if (again) {
      // An earlier job still writing its inpainted row must not land after the new one. A speculative strip has windows still queued behind the foreground (this request): it is waited for as foreground work, or neither would move.
      const running = translations.get(key);
      if (running && !running.foreground) { running.foreground = true; analyses.wake(); upcomingDownloads.wake(); }
      await patchJobs.get(key)?.catch(() => undefined);
    }
    let job = translations.get(key);
    if (again || !job || job.cancelled) { // "translate again" never joins a running or finished job
      const sources = Promise.withResolvers<string[]>();
      const entry: Translation = { src, waiters: 0, promise: undefined as unknown as Promise<TranslateReply>, whole: Promise.resolve(true), sources: sources.promise, sourceReady: sources.resolve, story: { glossary: {} }, foreground: !ahead, started: false, cancelled: false, owner, again, early: [], watchers: [] };
      job = entry;
      // `sources` is settled by translateUrl once every window is read (a strip's reply comes before that); a job that failed before its windows has none
      entry.promise = run(entry).catch((e: unknown) => ({ error: String(e instanceof Error ? e.message : e) })).then((r) => { if (!("units" in r)) entry.sourceReady([]); else if (!r.more) replied.add(key); return r; });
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
      void joined.promise.then(() => joined.whole).then(async () => {
        if (owner.cancelled) return;
        const ctx = await owner.contexts.get(ctxKey)!;
        mergeGlossary(ctx, joined.story.glossary);
      }).catch(() => undefined);
    }
    let adopted: Promise<void> | undefined;
    if (!ahead) {
      if (watcher) {
        let last = Promise.resolve(); // one after another: taking balloons back must not overtake them
        const watch = (u?: Unit) => { last = last.then(async () => { await browser.tabs.sendMessage(watcher.tab, { type: "early", ask: watcher.ask, ...(u && { unit: (await respelled(gKey, [u]))[0] }) }); }).catch(() => undefined); }; // the tab is gone, or shows another page
        for (const u of job.early) watch(u);
        job.watchers.push(watch);
      }
      job.waiters++; // released by `abandon` (nothing awaits between joining the job here and this line)
      const { ask } = asked, joined = job;
      if (ask !== undefined) {
        asks.set(ask, joined);
        void joined.promise.then(() => joined.whole).finally(() => asks.delete(ask));
      }
      // Navigation adopts already-read OCR immediately, without waiting for its provider or importing future pages. The adoption holds the foreground's priority
      // (`foregroundPreparing`) until every window of the page is read, which for a tall strip is after the reply with its first part.
      adopted = (async () => {
        try {
          const lines = await job.sources;
          const ctx = await contextOf(ctxKey, gKey), fresh = lines.filter((s) => !ctx.previous.includes(s));
          if (fresh.length || (job.story.lang && ctx.lang !== job.story.lang)) {
            ctx.previous = [...ctx.previous, ...fresh].slice(-HISTORY);
            if (job.story.lang) ctx.lang = job.story.lang;
            await saveContext(ctxKey, gKey, ctx);
          }
        } finally { foregroundPreparing--; analyses.wake(); upcomingDownloads.wake(); }
      })();
      preparing = false; // the adoption releases the priority from here
      void adopted.catch(() => undefined); // its failure reaches the caller below, after the job's reply
    }
    const reply = await job.promise, more = "units" in reply && reply.more === true;
    if (more) void adopted?.catch((e: unknown) => console.warn("[translator] adopting the page's text failed:", e));
    else await adopted;
    if (!("units" in reply)) return reply;
    const absorb = async () => { // the page's glossary entries join the series' (all windows' are in once the page is whole)
      const ctx = await contextOf(ctxKey, gKey);
      mergeGlossary(ctx, job.story.glossary);
      await saveContext(ctxKey, gKey, ctx);
    };
    if (!ahead && more) {
      inFlight.set(src, inFlight.get(src)! + 1); // the pill's `ready` still says pending until the strip is whole
      void adopted!.then(() => job.whole).then(async (whole) => { if (whole) await absorb(); }).catch(() => undefined).finally(() => leave(src));
    } else if (!ahead) await absorb();
    else if (more) await job.whole; // a speculative pipeline (PREFETCH_CAP) lasts until its whole page is translated
    return { ...reply, units: await respelled(gKey, reply.units) }; // the user's pinned spellings also correct the English; cached rows and the job's units stay as they are
    async function run(entry: Translation): Promise<TranslateReply> {
      const context = () => {
        const current = contextOf(ctxKey, gKey);
        if (!owner) return current;
        if (!owner.contexts.has(ctxKey)) owner.contexts.set(ctxKey, current.then((ctx) => structuredClone(ctx)));
        return owner.contexts.get(ctxKey)!;
      };
      const hit = again ? undefined : await getPage(key); // "translate again" skips the cached page
      if (hit) {
        const lines = hit.units.map((u) => u.src);
        Object.assign(entry.story, hit.story);
        entry.sourceReady(lines);
        if (owner) await analyses(async () => {
          const ctx = await context(), fresh = lines.filter((s) => !ctx.previous.includes(s));
          ctx.previous = [...ctx.previous, ...fresh].slice(-HISTORY);
          mergeGlossary(ctx, entry.story.glossary);
          if (entry.story.lang) ctx.lang = entry.story.lang;
        }, () => !entry.foreground, () => entry.cancelled);
        return { units: hit.units, key, ...(hit.open && { open: hit.open }) };
      }
      if (!tryOrder(settings).length) return { error: `${PROVIDERS[settings.provider].label} isn't set up: open the extension's options` };
      let whole = true;
      const env: Env = { partial: () => { whole = false; }, detect, ocr: withCharspot(ocr, readChars), patch, inpaint: betterInpaint, settings, dir, replies: repliesOf(src), temperature: again ? RETRANSLATE_TEMPERATURE : undefined, log: (m) => console.log(`[translator] ${m}`) };
      void detectors.start().catch(() => undefined); // model load overlaps the image download
      try {
        const parts = await translateUrl(src, env, context, entry, pixels, beside), first = await parts[0]!, tall = parts.length > 1;
        const job = tall ? ++strips.last : 0;
        if (tall) strips.parts.set(job, parts);
        // A tall page is replied part by part (`more`); it is whole, and counts for the pill, once every part is translated.
        if (tall) entry.whole = Promise.all(parts).then(() => { replied.add(key); return true; }, () => false);
        // The page's one cache row is written after its last part (and its inpainting), as for a page of one part; a page with a failed part is never cached.
        const stored = Promise.all(parts).then(async (done) => {
          // A page that is not cached is all its reader's later parts can come from: the finished units and patches stay a while (not the windows, which hold the pixels).
          const keep = () => {
            if (!job) return patched;
            strips.parts.set(job, done.map(({ from, units, open }) => Promise.resolve({ from, units, open, patches: () => Promise.resolve(Object.fromEntries(units.flatMap((u, i) => u.pending ? [[from + i, patched[from + i] ?? null]] : []))) }))); // not `p.patches`: it holds the window
            setTimeout(() => strips.parts.delete(job), STRIP_KEEP);
            return patched;
          };
          const units = done.flatMap((p) => p.units), pending = units.some((u) => u.pending);
          const patched: Record<number, string | null> = pending ? Object.assign({}, ...await Promise.all(done.map((p) => p.patches()))) : {};
          if (units.some((u, i) => u.pending && !patched[i])) {
            console.warn("[translator] Inpainting failed; incomplete translation was not cached");
            return keep();
          }
          if (!whole) return keep(); // the next visit renders it again from the stored reply
          const open = done.flatMap((p) => p.open);
          await putPage(key, { units: units.map((u, i) => { const { pending, ...rest } = u; return pending ? { ...rest, patch: patched[i] ?? undefined } : u; }), story: entry.story, ...(open.length && { open }) });
          strips.parts.delete(job);
          return patched;
        });
        void stored.catch(() => strips.parts.delete(job));
        if (!tall && !first.units.some((u) => u.pending)) await stored;
        else {
          // Keep both single-flight and patches alive through the final cache write, not just through inpainting.
          patchJobs.set(key, stored);
          void stored.catch(() => undefined).finally(() => patchJobs.delete(key));
        }
        return { units: first.units, key, ...(first.open.length && { open: first.open }), ...(tall ? { more: true as const, job } : {}) };
      } catch (e) {
        return { error: String(e instanceof Error ? e.message : e), ...(e instanceof Error && "image" in e ? { image: true as const } : {}) };
      }
    }
  } catch (e) { return { error: String(e instanceof Error ? e.message : e) }; }
  finally {
    if (preparing) { foregroundPreparing--; analyses.wake(); upcomingDownloads.wake(); }
    leave(src);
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
async function getGlossary(sender: { tab?: { url?: string } }): Promise<{ entries: [string, string][]; series: string } | { error: string }> {
  const at = await senderGlossary(sender);
  return "error" in at ? at : { entries: Object.entries(at.g.glossary), series: at.series };
}
const replace = <T extends object>(into: T, from: T) => { for (const k of Object.keys(into)) delete (into as Record<string, unknown>)[k]; Object.assign(into, from); };
/** The page's edited list becomes the series glossary (pinned, see glossary.ts); `renames` are the spelling changes for text already on screen. Prefetches running for this series take it too. */
async function saveGlossary(sender: { tab?: { url?: string } }, raw: unknown, opened: unknown): Promise<{ renames: Rename[] } | { error: string }> {
  const clean = cleanEntries(raw);
  if ("error" in clean) return clean;
  const at = await senderGlossary(sender);
  if ("error" in at) return at;
  if (opened !== at.series) return { error: "The page changed: open the glossary again" }; // an in-page navigation since the panel opened: its rows belong to the series it read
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

/** "Clear translated pages": every cached page and its patches, the provider replies, and the in-memory copies (the pill's replies, finished jobs); settings and `ctx` rows stay. Jobs still running finish and cache normally. */
async function clearPages(): Promise<void> {
  await Promise.all([dropPages(() => true), allKeys().then((keys) => removeRows(pageKeys(keys)))]);
  replied.clear();
  for (const [key, job] of translations) if (!inFlight.has(job.src)) translations.delete(key);
}

/** The inpainted patches of an image's pending units (of one part of a running tall page: `part` of strip `job`): waits for the running job, else reads the finished units from the cache. */
async function patchesOf(key: string, part?: number, job?: number): Promise<PatchReply> {
  if (!key.startsWith(`tl${CACHE_VERSION}:`)) return { patches: {} };
  const own = part === undefined ? undefined : strips.parts.get(job!)?.[part];
  if (own) return { patches: await (await own).patches() };
  const running = patchJobs.get(key);
  if (running) return { patches: await running };
  return { patches: Object.fromEntries(((await getPage(key))?.units ?? []).map((u, i) => [i, u.patch ?? null])) };
}

/**
 * Part `part` of the tall page whose first part came with the reply to `translate` as strip `job` (the job itself, not the page's key: "translate again" starts another job under the same key, whose units are other units):
 * waits until that window is translated, or fails with the window that failed. Once the job is gone (a slow asker) the page is read from the cache whole, after the `from` units the asker already holds; a page that failed was never cached.
 * ponytail: the cached row is taken for this job's (a page translated again by another tab between two parts of a slow asker would mix two wordings); return the job id with the row if that is ever seen.
 */
async function partOf(key: string, job: number, part: number, from: number, page: string): Promise<MoreReply> {
  if (!key.startsWith(`tl${CACHE_VERSION}:`)) return { error: "Unknown page" };
  try {
    const parts = strips.parts.get(job), got = await parts?.[part];
    const cached = got ? undefined : await getPage(key), row = cached?.units, open = got ? got.open : cached?.open;
    if (!got && !row) return { error: "The translation of this page is no longer available" };
    return { units: await respelled(glossaryKey(series(page)), got?.units ?? row!.slice(from)), ...(open?.length && { open }), ...(got && part < parts!.length - 1 ? { more: true as const } : {}) }; // the rest of a cached page may be no units at all (its last windows held no text)
  } catch (e) { return { error: String(e instanceof Error ? e.message : e) }; }
}

// The content script runs only on the sites the user switched on: no other page gets a script, a timer or an observer. One registration per site (`site:` key); they
// end with this background page, so each start makes them anew. A registration reaches only pages loaded after it, so the site's open tabs get the script by hand;
// build.ts wraps content.js so that a second copy in one page does nothing.
const CONTENT_SCRIPT = "/content.js";
const sites = new Map<string, Promise<{ unregister(): Promise<void> }>>();
const inject = (tab: number) => browser.tabs.executeScript(tab, { file: CONTENT_SCRIPT, runAt: "document_idle" }).catch(() => undefined); // the tab was closed, or shows a page no extension may script
function enableSite(key: string) {
  if (sites.has(key)) return;
  const host = key.slice("site:".length), matches = [`*://${host}/*`, `*://www.${host}/*`]; // `siteKey` drops the www.
  const registered = browser.contentScripts.register({ matches, js: [{ file: CONTENT_SCRIPT }], runAt: "document_idle" });
  sites.set(key, registered);
  registered.then(() => browser.tabs.query({ url: matches })).then((tabs) => { if (sites.get(key) === registered) for (const t of tabs) if (t.id !== undefined) void inject(t.id); }) // not when switched off meanwhile
    .catch((e) => { sites.delete(key); console.warn(`[translator] ${host} cannot be translated:`, e); });
}
function disableSite(key: string) {
  const registered = sites.get(key);
  sites.delete(key);
  void registered?.then((r) => r.unregister()).catch(() => undefined); // open pages see the same storage change and take their overlay down
}
void allKeys().then((keys) => browser.storage.local.get(keys.filter((k) => k.startsWith("site:")))).then((saved) => { for (const [key, on] of Object.entries(saved)) if (on === true) enableSite(key); });

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  for (const [key, { newValue }] of Object.entries(changes)) if (key.startsWith("site:")) {
    if (newValue !== true) { disableSite(key); continue; }
    enableSite(key);
    warmInpainter(); // ~0.5 s, ~400 MB: the first page that needs it doesn't wait for it
  }
});
browser.tabs.onUpdated.addListener((id, info, tab) => {
  const url = info.url ?? tab.url;
  if (!url || !/^https?:/.test(url) || !sites.has(siteKey(url))) return;
  // the detector workers boot (~1 s wasm instantiate each, 4 s on slow cores) while an enabled site's tab is still loading, not when its first image is picked up a second later
  if (info.status === "loading") void detectors.start().catch(() => undefined);
  else if (info.status === "complete") void inject(id); // a page restored from the back/forward cache may be older than the registration
});

// Dropped at start: pages of another CACHE_VERSION, replies to another prompt, `error:` rows of pages long gone, and the `tl`/`story` rows 0.6.1 and older kept in storage.local.
// ponytail: this prompt's replies are kept forever (a few KB of text a page, and each was paid for); evict the oldest if their size ever matters.
void (async () => {
  await removeRows((await allKeys()).filter((k) => {
    const r = /^rp:([^:]*):/.exec(k);
    return r ? r[1] !== PROMPT_ID : /^(?:tl|story)\d*:/.test(k) || k.startsWith("error:");
  }));
  await dropPages((k) => !k.startsWith(`tl${CACHE_VERSION}:`));
})().catch((e) => console.warn("[translator] cache cleanup failed:", e));

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === "translate") return translate(msg.src, msg.page, undefined, msg.pixels, msg.again === true, msg.early && msg.ask !== undefined && sender.tab?.id !== undefined ? { tab: sender.tab.id, ask: msg.ask } : undefined, msg);
  if (msg.type === "units") return partOf(msg.key, msg.job, msg.part, msg.from, msg.page);
  if (msg.type === "patches") return patchesOf(msg.key, msg.part, msg.job);
  if (msg.type === "clear-pages") return clearPages();
  if (msg.type === "glossary-get") return getGlossary(sender);
  if (msg.type === "glossary-save") return saveGlossary(sender, msg.entries, msg.series);
  if (msg.type === "clear-glossaries") return clearGlossaries();
  if (msg.type === "ready") return siteDir(sender.tab?.url).then((dir) => msg.srcs.map((src): ReadyState => replied.has(pageKey(dir, src)) ? "ready" : inFlight.has(src) ? "pending" : "failed"));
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
    // ponytail: only a job already registered is reached (a few ms after `translate` arrives). A strip is cancelled while any of its windows is still queued; a window already analysing finishes.
    const job = asks.get(msg.ask);
    asks.delete(msg.ask);
    if (job && job.foreground && !job.started && --job.waiters <= 0) job.cancelled = true;
    analyses.wake(); upcomingDownloads.wake();
    return Promise.resolve();
  }
  if (msg.type === "test") return loadSettings().then((s) => ping(s, msg.provider)).catch((e) => ({ error: String(e instanceof Error ? e.message : e) }));
  return undefined;
});
