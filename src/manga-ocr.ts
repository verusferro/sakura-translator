// Opt-in "Better Japanese OCR": kha-white's manga-ocr (Apache-2.0, 8-bit ONNX by kimchireader) re-reads a vertical Japanese bubble
// when PP-OCR's weakest glyph is unsure (OcrResult.weak, set in ocr.ts). Measured on 57 bubbles (PLAN.md): CER 8.9% → 3.4% on the
// hand-picked 35, 7.9% → 5.8% on 22 random ones, ~27% of bubbles re-read, ~0.85 s each on a desktop, ~0.5 GB for its sessions.
// This file has no onnxruntime import (the background page bundles it): the sessions live in manga-ocr-worker.ts.
import { cachedModel, hasModel, removeModels, type ModelFile, type Store } from "./models";
import type { Env, Img } from "./pipeline";

// --- the model: not in the XPI, downloaded once on demand from a pinned revision and checked against pinned hashes
const REPO = "https://huggingface.co/kimchireader/manga-ocr-onnx-q8/resolve/8e15f1319f1ed70b9560a39f42340dd19ee49f92";
export const MANGA_FILES: ModelFile[] = [
  { name: "manga-ocr-encoder", url: `${REPO}/onnx/encoder_model_quantized.onnx`, size: 87007436, sha256: "b526dccf064fcb0bcfdb425a64c0a3b1a4f45c4b9961eb1dc0f14e143b8c4b2d" },
  { name: "manga-ocr-decoder", url: `${REPO}/onnx/decoder_model_merged_quantized.onnx`, size: 29643116, sha256: "31fabafa8ced08010d8c4851880afe1d8c062284606ea8ef3eb779637f022dd9" },
  { name: "manga-ocr-vocab", url: `${REPO}/vocab.txt`, size: 24072, sha256: "344fbb6b8bf18c57839e924e2c9365434697e0227fac00b88bb4899b78aa594d" },
];
export type MangaStatus = { state: "downloading"; done: number; total: number } | { state: "ready" } | { state: "removed" } | { state: "error"; error: string };

export const mangaReady = async () => (await Promise.all(MANGA_FILES.map((f) => hasModel(f)))).every(Boolean);
/** Downloads (or finds) every file, one at a time, reporting progress over all of them. Rejects on any failure. `wanted` (the switch) is
 * checked before each file and at the end: once it is false the download stops, everything it stored is removed and `removed` is reported. */
export async function downloadManga(report: (s: MangaStatus) => void, wanted: () => boolean = () => true, store?: Store, files: ModelFile[] = MANGA_FILES): Promise<void> {
  const total = files.reduce((n, f) => n + f.size, 0);
  let base = 0;
  for (const f of files) {
    if (!wanted()) break;
    await cachedModel(f, (done) => { if (wanted()) report({ state: "downloading", done: base + done, total }); }, store);
    base += f.size;
  }
  if (wanted()) { report({ state: "ready" }); return; }
  await removeModels(files, store);
  report({ state: "removed" });
}
/** The stored model; rejects when it was not downloaded (loading never starts a download). */
export async function loadManga(): Promise<{ encoder: Uint8Array; decoder: Uint8Array; vocab: string }> {
  if (!(await mangaReady())) throw new Error("manga-ocr model is not downloaded");
  const [encoder, decoder, vocab] = await Promise.all(MANGA_FILES.map((f) => cachedModel(f)));
  return { encoder: encoder!, decoder: decoder!, vocab: new TextDecoder().decode(vocab) };
}

// --- reading: 224×224 grayscale ViT input, greedy cacheless decode
export const SIZE = 224, START = 2, STOP = 3, MAX_TOKENS = 64;
// triangle (bilinear) taps that widen when shrinking, like PIL/ImageMagick: the encoder was trained on PIL-resized crops
const taps = (n: number, m: number) => Array.from({ length: m }, (_, o) => {
  const s = Math.max(1, n / m), c = ((o + 0.5) * n) / m - 0.5, i = Math.max(0, Math.ceil(c - s)), e = Math.min(n - 1, Math.floor(c + s));
  const t = Array.from({ length: e - i + 1 }, (_, j) => Math.max(0, 1 - Math.abs(i + j - c) / s)), sum = t.reduce((a, b) => a + b, 0) || 1;
  return { i, t: t.map((v) => v / sum) };
});
/** CHW float input of a crop: luma on white, triangle-resized to 224², (x/255 − .5)/.5, the one gray channel repeated three times. */
export function pixels(img: Img): Float32Array {
  const { width: w, height: h, data } = img, gray = new Float32Array(w * h);
  for (let p = 0; p < w * h; p++) {
    const a = (data[p * 4 + 3] ?? 255) / 255;
    gray[p] = a * (0.299 * data[p * 4]! + 0.587 * data[p * 4 + 1]! + 0.114 * data[p * 4 + 2]!) + (1 - a) * 255;
  }
  const tx = taps(w, SIZE), ty = taps(h, SIZE), mid = new Float32Array(SIZE * h), out = new Float32Array(3 * SIZE * SIZE);
  for (let y = 0; y < h; y++) for (let x = 0; x < SIZE; x++) {
    const { i, t } = tx[x]!;
    let v = 0;
    for (let j = 0; j < t.length; j++) v += t[j]! * gray[y * w + i + j]!;
    mid[y * SIZE + x] = v;
  }
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
    const { i, t } = ty[y]!;
    let v = 0;
    for (let j = 0; j < t.length; j++) v += t[j]! * mid[(i + j) * SIZE + x]!;
    out[y * SIZE + x] = out[SIZE * SIZE + y * SIZE + x] = out[2 * SIZE * SIZE + y * SIZE + x] = (Math.round(v) / 255 - 0.5) / 0.5;
  }
  return out;
}

export type Reading = { text: string; minP: number };
/** Greedy decode: `step(ids)` returns the logits of the position after `ids` (no key/value cache, the merged decoder is fed the whole
 * prefix every time). `minP`: the weakest emitted token's probability. Ids ≤ 4 are special tokens and never reach the text. */
export async function greedy(step: (ids: number[]) => Promise<Float32Array>, vocab: string[]): Promise<Reading> {
  const ids = [START];
  let minP = 1;
  while (ids.length <= MAX_TOKENS) {
    const lg = await step(ids);
    let best = 0;
    for (let c = 1; c < lg.length; c++) if (lg[c]! > lg[best]!) best = c;
    if (best === STOP) break;
    let z = 0;
    for (let c = 0; c < lg.length; c++) z += Math.exp(lg[c]! - lg[best]!);
    minP = Math.min(minP, 1 / z);
    ids.push(best);
  }
  return { text: ids.slice(1).filter((i) => i > 4).map((i) => (vocab[i] ?? "").replace(/^##/, "")).join(""), minP };
}

// --- running it: one lazily opened backend (a worker holding both sessions), closed again after an idle period
export type Backend = { read(img: Img): Promise<Reading>; close(): void };
export type Timing = { idleMs: number; readMs: number; retryMs: number };
/** A function reading one crop through a backend opened on first use and reused; undefined whenever it cannot help (backend won't open,
 * read fails or takes longer than `readMs`, empty text), so the caller keeps PP-OCR's reading. Reads run one at a time. The backend is
 * closed after `idleMs` without a read (its memory goes back) and after any failure, which also pauses escalation for `retryMs`. */
export function escalator(open: () => Promise<Backend>, log: (msg: string) => void = () => {}, t: Timing = { idleMs: 60_000, readMs: 30_000, retryMs: 30_000 }) {
  let backend: Promise<Backend> | undefined, idle: ReturnType<typeof setTimeout> | undefined, queue: Promise<unknown> = Promise.resolve(), failedAt = -Infinity;
  const drop = () => {
    clearTimeout(idle);
    const b = backend;
    backend = undefined;
    void b?.then((x) => x.close(), () => undefined);
  };
  return (img: Img, minP = 0): Promise<string | undefined> => {
    const run = queue.then(async () => {
      if (Date.now() - failedAt < t.retryMs) return undefined;
      clearTimeout(idle);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const b = await (backend ??= open());
        const r = await Promise.race([b.read(img), new Promise<never>((_, bad) => { timer = setTimeout(() => bad(new Error(`no answer in ${t.readMs} ms`)), t.readMs); })]);
        idle = setTimeout(drop, t.idleMs);
        return r.minP >= minP ? r.text || undefined : undefined; // a reading the model itself doubts is left to the caller's
      } catch (e) {
        failedAt = Date.now();
        log(`manga-ocr skipped: ${e instanceof Error ? e.message : e}`);
        drop();
        return undefined;
      } finally { clearTimeout(timer); }
    });
    queue = run;
    return run;
  };
}

/** Weakest-token probability under which "Best Japanese OCR" keeps PP-OCR's reading of a bubble (the bake-off's hybrid B). */
export const BEST_MIN_P = 0.4;
/** `ocr` that re-reads Japanese crops with `read`: the ones it reports `weak` (Japanese, vertical, a glyph under 0.4: "Better"), or with
 * `best` every `vertical` one, taking manga-ocr's text only if its own weakest token is at least BEST_MIN_P. Horizontal crops, other
 * languages, a failed or doubtful read all keep PP-OCR's result as it is, `garbled` (scribble, see ocr.ts) included: a reading
 * manga-ocr is sure of is text, whatever PP-OCR made of it. */
export function withMangaOcr(ocr: Env["ocr"], read: (img: Img, minP?: number) => Promise<string | undefined>, best = false): Env["ocr"] {
  return async (img, lang) => {
    if (lang !== "japanese" && lang !== "auto") return ocr(img, lang);
    const copy = { data: img.data.slice(), width: img.width, height: img.height }; // `ocr` transfers the pixels away
    const r = await ocr(img, lang);
    if (!(best ? r.vertical : r.weak)) return r;
    const text = await read(copy, best ? BEST_MIN_P : 0);
    const { weak: _, vertical: __, garbled, ...rest } = r;
    return text ? { ...rest, text: lang === "auto" ? `${r.text.slice(0, r.text.indexOf("\n") + 1)}${text}` : text } : { ...rest, ...(garbled ? { garbled } : {}) };
  };
}

/** A backend in a dedicated module worker (manga-ocr-worker.js): sessions are built from `model` once and live until `close`. */
export async function openWorker(o: { script: string; wasmPaths: string; wasm: WebAssembly.Module; model: { encoder: Uint8Array; decoder: Uint8Array; vocab: string } }): Promise<Backend> {
  const worker = new Worker(o.script, { type: "module" });
  const pending = new Map<number, PromiseWithResolvers<Reading>>();
  const ready = Promise.withResolvers<void>();
  const fail = (e: Error) => { ready.reject(e); for (const p of pending.values()) p.reject(e); pending.clear(); };
  worker.onerror = (e) => fail(new Error(`manga-ocr worker: ${e.message}`));
  worker.onmessage = (e: MessageEvent<{ ready?: true; id?: number; error?: string; text?: string; minP?: number }>) => {
    const m = e.data;
    if (m.ready) return ready.resolve();
    const p = m.id === undefined ? undefined : pending.get(m.id);
    if (m.id !== undefined) pending.delete(m.id);
    if (m.error) { if (p) p.reject(new Error(m.error)); else fail(new Error(m.error)); } else p?.resolve({ text: m.text!, minP: m.minP! });
  };
  const { encoder, decoder, vocab } = o.model;
  worker.postMessage({ init: { encoder, decoder, vocab, wasmPaths: o.wasmPaths, wasm: o.wasm } }, [encoder.buffer as ArrayBuffer, decoder.buffer as ArrayBuffer]);
  try { await ready.promise; } catch (e) { worker.terminate(); throw e; }
  let next = 0;
  return {
    read(img) {
      const id = next++, p = Promise.withResolvers<Reading>();
      pending.set(id, p);
      worker.postMessage({ id, img }, [img.data.buffer as ArrayBuffer]); // the worker resizes: not on the background page's thread
      return p.promise;
    },
    close() { worker.terminate(); fail(new Error("manga-ocr worker closed")); },
  };
}
