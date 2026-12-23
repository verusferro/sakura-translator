// Better Japanese OCR: kha-white's manga-ocr (Apache-2.0, 8-bit ONNX by kimchireader) re-reads a vertical Japanese bubble when PP-OCR's weakest glyph is unsure
// (OcrResult.weak, set in ocr.ts). This file has no onnxruntime import (the background page bundles it): the sessions live in manga-ocr-worker.ts.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import { cachedModel, hasModel, type ModelFile } from "./models";
import { triangle } from "./resample";
import type { Env, Img } from "./pipeline";
import type { OcrResult } from "./ocr";
import type { Pool } from "./pool";

// --- the model: not in the XPI, downloaded in the background at startup from a pinned revision and checked against pinned hashes
const REPO = "https://huggingface.co/kimchireader/manga-ocr-onnx-q8/resolve/8e15f1319f1ed70b9560a39f42340dd19ee49f92";
export const MANGA_FILES: ModelFile[] = [
  { name: "manga-ocr-encoder", url: `${REPO}/onnx/encoder_model_quantized.onnx`, size: 87007436, sha256: "b526dccf064fcb0bcfdb425a64c0a3b1a4f45c4b9961eb1dc0f14e143b8c4b2d" },
  { name: "manga-ocr-decoder", url: `${REPO}/onnx/decoder_model_merged_quantized.onnx`, size: 29643116, sha256: "31fabafa8ced08010d8c4851880afe1d8c062284606ea8ef3eb779637f022dd9" },
  { name: "manga-ocr-vocab", url: `${REPO}/vocab.txt`, size: 24072, sha256: "344fbb6b8bf18c57839e924e2c9365434697e0227fac00b88bb4899b78aa594d" },
];
export type MangaStatus = { state: "downloading"; done: number; total: number } | { state: "ready" } | { state: "error"; error: string };
export const mangaReady = async () => (await Promise.all(MANGA_FILES.map((f) => hasModel(f)))).every(Boolean);
/** What the boot message carries besides the encoder (the pool's model file); rejects when it was not downloaded (loading never starts a download). */
export async function loadMangaRest(): Promise<{ decoder: Uint8Array; vocab: string }> {
  if (!(await mangaReady())) throw new Error("manga-ocr model is not downloaded");
  const [decoder, vocab] = await Promise.all(MANGA_FILES.slice(1).map((f) => cachedModel(f)));
  return { decoder: decoder!, vocab: new TextDecoder().decode(vocab) };
}

// --- reading: 224×224 grayscale ViT input, greedy cacheless decode
export const SIZE = 224, START = 2, STOP = 3, MAX_TOKENS = 64, SPECIAL = 4; // the model's own: 224 px input, token ids (ids up to SPECIAL are special tokens), a 64 token cap on a reading (a decode bound); not tuned
/** CHW float input of a crop: luma on white, triangle-resized to 224², (x/255 − .5)/.5, the one gray channel repeated three times. */
export function pixels(img: Img): Float32Array {
  const { width: w, height: h, data } = img, gray = new Float32Array(w * h);
  for (let p = 0; p < w * h; p++) {
    const a = (data[p * 4 + 3] ?? 255) / 255;
    gray[p] = a * (0.299 * data[p * 4]! + 0.587 * data[p * 4 + 1]! + 0.114 * data[p * 4 + 2]!) + (1 - a) * 255;
  }
  const tx = triangle(w, SIZE), ty = triangle(h, SIZE), mid = new Float32Array(SIZE * h), out = new Float32Array(3 * SIZE * SIZE);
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
  return { text: ids.slice(1).filter((i) => i > SPECIAL).map((i) => (vocab[i] ?? "").replace(/^##/, "")).join(""), minP };
}

// --- running it: a one-worker pool (pool.ts) holds both sessions: opened on first use, closed after idle, killed when a call hangs
/** A function reading one crop through `pool` (its worker answers `{ img }` with a Reading); undefined whenever it cannot help (the
 * model won't load, the read fails or hangs past the pool's deadline, empty text), so the caller keeps PP-OCR's reading. Whether the
 * reading is good enough to use is the caller's call (`withMangaOcr`). Reads run one at a time. Any failure stops the pool: a crashed
 * or hung worker is already dropped by the pool, but one whose boot failed stays alive and answers every job with an error, so it
 * must not be reused. Escalation then pauses for `retryMs`. */
export function escalator(pool: Pick<Pool, "run" | "stop">, log: (msg: string) => void = () => {}, retryMs = 30_000) {
  let queue: Promise<Reading | undefined> = Promise.resolve(undefined), failedAt = -Infinity;
  return (img: Img): Promise<Reading | undefined> => (queue = queue.then(async () => {
    if (Date.now() - failedAt < retryMs) return undefined;
    try {
      const r = await pool.run<Reading>({ img }, [img.data.buffer as ArrayBuffer]); // the worker resizes: not on the background page's thread
      return r.text ? r : undefined;
    } catch (e) {
      failedAt = Date.now();
      log(`manga-ocr skipped: ${e instanceof Error ? e.message : e}`);
      pool.stop();
      return undefined;
    }
  }));
}

/**
 * Weakest-token probability a manga-ocr reading of a `garbled` (scribble), `faint` or `rows` (a tall crop's rows reading, ocr.ts `flagged`) crop must reach to
 * replace PP-OCR's result. THIN.
 */
export const SURE_P = 0.4;
/**
 * A plain weak crop takes manga-ocr's reading only when its weakest token reads at this probability or better; a `short` crop (PP-OCR read fewer than
 * GARBLED_LETTERS letters, which is no evidence of scribble by itself, see ocr.ts) under it is scribble: neither reader finds text. THIN.
 */
export const MANGA_DOUBT = 0.1;
/**
 * manga-ocr squashes the crop into 224 x 224 pixels, so a crop many times longer than wide (or wider than long) reaches it with its glyphs a fraction of their
 * size, and what it reads is a fluent line it invents: a margin ad 92 x 1145 was read 今回の記事では、 at 0.108, just over MANGA_DOUBT. A crop at least `WINDOW_ASPECT`
 * times longer than wide is read in windows of `WINDOW_WIDTHS` widths (`windows`), each by itself, and only the windows manga-ocr is sure of (SURE_P) are taken,
 * in order: the junk windows of a logo are dropped, the real ones kept. THIN.
 */
export const WINDOW_ASPECT = 9, WINDOW_WIDTHS = 3;
const WINDOW_INK = 100, WINDOW_SLACK = 0.6; // not tuned: the ink test of `lineStrips` in pipeline.ts (a grey 100 from the crop's median), and how far from the nominal cut (in widths) a window may end to find a blank row
/** The windows of a crop at least `WINDOW_ASPECT` times longer than wide (or wider than long): `WINDOW_WIDTHS` widths each, each cut at the blank row (the least ink) within `WINDOW_SLACK` widths of its nominal end, in reading order down or across. Nothing for a crop under it. */
export function windows(img: Img): Img[] {
  const W = img.width, H = img.height, tall = H >= W, side = tall ? W : H, length = tall ? H : W;
  if (length < WINDOW_ASPECT * side) return [];
  const grey = (a: number, c: number) => { const i = ((tall ? a : c) * W + (tall ? c : a)) * 4; return (img.data[i]! + img.data[i + 1]! + img.data[i + 2]!) / 3; };
  const sample: number[] = [];
  for (let a = 0; a < length; a += 2) for (let c = 0; c < side; c += 2) sample.push(grey(a, c));
  sample.sort((p, q) => p - q);
  const bg = sample[sample.length >> 1]!, ink = (a: number) => { let n = 0; for (let c = 0; c < side; c++) if (Math.abs(grey(a, c) - bg) > WINDOW_INK) n++; return n; };
  const cuts = [0], span = WINDOW_WIDTHS * side;
  while (length - cuts.at(-1)! > span * 1.25) {
    const at = cuts.at(-1)! + span;
    let best = at, least = Infinity;
    for (let a = Math.round(at - WINDOW_SLACK * side); a <= Math.min(length - 1, Math.round(at + WINDOW_SLACK * side)); a++) { const n = ink(a); if (n < least || (n === least && Math.abs(a - at) < Math.abs(best - at))) { least = n; best = a; } } // the blankest row, the nearest of equally blank ones
    cuts.push(best);
  }
  cuts.push(length);
  return cuts.slice(1).map((end, k): Img => {
    const from = cuts[k]!, n = end - from;
    if (tall) return { data: img.data.slice(from * W * 4, end * W * 4), width: W, height: n };
    const data = new Uint8ClampedArray(n * H * 4);
    for (let y = 0; y < H; y++) data.set(img.data.subarray((y * W + from) * 4, (y * W + end) * 4), y * n * 4);
    return { data, width: n, height: H };
  });
}
const DIGITS = /[0-9０-９]+/g; // not tuned: ASCII and full-width digit runs
/**
 * manga-ocr gives up digits it cannot resolve: a run of four set sideways in one cell of a column read "100" for 1800, where PP-OCR, which reads a character at a
 * time, had all four. A digit run of manga-ocr's reading that is a part of PP-OCR's run in the same place (both readings have as many runs) is a dropped digit,
 * and PP-OCR's run stands. Any other difference between the two readings' digits is manga-ocr's. No cut-off.
 */
export function restoreDigits(pp: string, m: string): string {
  const was = pp.match(DIGITS) ?? [], now = m.match(DIGITS) ?? [];
  if (was.length !== now.length) return m;
  let i = 0;
  return m.replace(DIGITS, (run) => {
    const a = was[i++]!, kept = a.normalize("NFKC"), got = run.normalize("NFKC");
    let k = 0;
    for (const c of kept) if (c === got[k]) k++;
    return kept.length > got.length && k === got.length ? a : run;
  });
}
/** A furigana column that PP-OCR (ocr.ts, `ruby` boxes with a `base`) found beside kanji and could not read as an annotation, because its kana are too small for the recognizer (ウェスタリス at 5 px a glyph reads
 * 'スのス'), is cut out of the crop with `RUBY_PAD` px of paper round it and read by manga-ocr, which reads it whole. A reading of kana only at SURE_P or better is written after the kanji (`東国(オスタニア)`), when those
 * stand once in the text (twice, there is no telling which they belong to). One column of furigana is one script: a reading mixing hiragana and katakana (ヒこし for じこし) is a misread. RUBY_PAD: a whole number of px
 * so that a column the detector's box cut keeps its anti-aliased edge; not tuned. */
export const RUBY_PAD = 2; // not tuned: 2 px of paper round the column (see above)
/** Each read costs one manga-ocr run, on a phone seconds: only a compound of at least this many kanji is worth it. A single kanji's furigana is nearly always its ordinary reading (万 まん, 内 うち, 前 まえ), which the translator knows: 23 of the 39
 * reads the 12 Jump pages would otherwise add are single kanji (SpyRuby2's count; 企 and 奴 stay unread), names and made-up readings (東国 オスタニア, 西国 ウェスタリス, 黄昏 たそがれ) sit on compounds. Not a cut-off: a count of kanji chosen for
 * cost (one read per column), no reading quality measured at another count; the Jump counts are the only evidence. */
export const RUBY_BASE_MIN = 2; // not tuned: a count (2 kanji) chosen for cost, see above
const KANA_ONLY = /^[\p{Script=Hiragana}\p{Script=Katakana}ー]+$/u; // not tuned: hiragana, katakana and ー
/** `ruby` columns of `r` that carry a `base` of at least RUBY_BASE_MIN kanji, cut out of `img` (a new buffer each: the reader takes the pixels it is given). */
function rubyCrops(r: OcrResult, img: Img): { base: string; img: Img }[] {
  return r.ruby.flatMap((b) => {
    if (!b.base || b.base.length < RUBY_BASE_MIN) return [];
    const x1 = Math.max(0, b.x1 - RUBY_PAD), y1 = Math.max(0, b.y1 - RUBY_PAD), x2 = Math.min(img.width, b.x2 + RUBY_PAD), y2 = Math.min(img.height, b.y2 + RUBY_PAD), width = x2 - x1, height = y2 - y1;
    if (width <= 0 || height <= 0) return [];
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) data.set(img.data.subarray(((y1 + y) * img.width + x1) * 4, ((y1 + y) * img.width + x2) * 4), y * width * 4);
    return [{ base: b.base, img: { data, width, height } }];
  });
}
async function withFurigana(r: OcrResult, columns: { base: string; img: Img }[], read: (img: Img) => Promise<Reading | undefined>, head: string): Promise<OcrResult> {
  const body = r.text.slice(head.length), notes: [number, string][] = [];
  for (const base of new Set(columns.map((c) => c.base))) {
    if (body.split(base).length !== 2) continue;
    const m = await read(columns.find((c) => c.base === base)!.img);
    if (m && m.minP >= SURE_P && KANA_ONLY.test(m.text) && !(/\p{Script=Hiragana}/u.test(m.text) && /\p{Script=Katakana}/u.test(m.text))) notes.push([body.indexOf(base) + base.length, `(${m.text})`]);
  }
  return { ...r, text: head + notes.sort((p, q) => q[0] - p[0]).reduce((t, [at, note]) => t.slice(0, at) + note + t.slice(at), body) };
}
/**
 * manga-ocr answers a dot run (".....") for lettering it cannot read: a tall shout of huge outlined katakana, which PP-OCR read as ウッ, came back as "....." at
 * 0.251, over MANGA_DOUBT, and the dots, longer than the letters, were what reached the translator (lettered as a lone "…"). A reading with no letter or digit in
 * it replaces PP-OCR's like a scribble's: only from SURE_P up. Not a cut-off of its own: the test is a character class, the number is SURE_P's.
 */
const LETTERED = /[\p{L}\p{N}]/u; // not tuned: a character class
/**
 * `ocr` that re-reads the Japanese crops it reports `weak` (Japanese, a vertical glyph under 0.4, or any rows reading of a crop at least as tall as wide, see
 * `flagged` in ocr.ts) with `read`. Wide crops, other languages and a failed read keep PP-OCR's result as it is, `garbled` (scribble, see ocr.ts) included: a
 * reading manga-ocr is sure of is text, whatever PP-OCR made of it. A plain weak crop takes a reading from MANGA_DOUBT up (a crop WINDOW_ASPECT times longer than
 * wide is read in windows, see `windows`: each window from SURE_P up), but a garbled, faint or `rows` one needs manga-ocr's own weakest token at SURE_P too. A
 * `short` crop whose manga-ocr reading is under MANGA_DOUBT is `garbled`: it took a plain weak crop's any reading, and a fluent phrase for strokes went to the
 * translator as dialogue. The furigana PP-OCR left unread are then read (`RUBY_PAD`), in the reading that stands.
 */
export function withMangaOcr(ocr: Env["ocr"], read: (img: Img) => Promise<Reading | undefined>): Env["ocr"] {
  return async (img, lang) => {
    if (lang !== "japanese" && lang !== "auto") return ocr(img, lang);
    const copy = { data: img.data.slice(), width: img.width, height: img.height }; // `ocr` transfers the pixels away
    const r = await ocr(img, lang);
    const columns = rubyCrops(r, copy); // before `read` takes the crop's pixels
    let out = r;
    if (r.weak) {
      const { weak: _, short, garbled, faint, rows, ...rest } = r;
      const head = lang === "auto" ? r.text.slice(0, r.text.indexOf("\n") + 1) : "", sure = !!(garbled || faint || rows);
      const parts = windows(copy); // a very long crop is read in windows, and each window judged by itself
      if (parts.length) {
        const texts: string[] = [], taken: [number, number][] = [], tall = copy.height >= copy.width;
        let at = 0, refused = false;
        for (const part of parts) {
          const w = await read(part), n = tall ? part.height : part.width;
          if (w && w.minP >= SURE_P && w.text.trim()) { texts.push(w.text); taken.push([at, at + n]); } else if (!w || w.text.trim()) refused = true;
          at += n;
        }
        // `span`: the first taken window to the last (ponytail: a window read between them that was refused is inside it; one box cannot leave a hole). PP-OCR's digits go back only when no window
        // with lettering was refused: PP-OCR read the whole crop, so a number of a refused window (a 2025年 header) would otherwise be written into a taken one's (25日 -> 2025日)
        const [s0, s1] = [taken[0]?.[0] ?? 0, taken.at(-1)?.[1] ?? 0], body = texts.join("\n");
        out = texts.length ? { ...rest, ruby: rest.ruby.filter((b) => (tall ? b.y2 > s0 && b.y1 < s1 : b.x2 > s0 && b.x1 < s1)), text: head + (refused ? body : restoreDigits(r.text.slice(head.length), body)), span: [s0, s1] } : { ...rest, ...(garbled ? { garbled: true as const } : faint ? { faint } : {}) };
      } else {
        const m = await read(copy);
        if (m && m.minP >= (sure || !LETTERED.test(m.text) ? SURE_P : MANGA_DOUBT)) out = { ...rest, text: head + restoreDigits(r.text.slice(head.length), m.text) };
        else out = { ...rest, ...(garbled || (short && m && m.minP < MANGA_DOUBT) ? { garbled: true as const } : faint ? { faint } : {}) };
      }
    }
    return columns.length ? withFurigana(out, columns, read, lang === "auto" ? out.text.slice(0, out.text.indexOf("\n") + 1) : "") : out;
  };
}
