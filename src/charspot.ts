// Japanese OCR: CharSpot small (Apache-2.0, muscgab/manga-ocr-charspot, 8-bit ONNX) finds and reads every character of a crop at once and leaves furigana out
// (furigana.ts finds it). On a Japanese page it reads first; PP-OCR (ocr.ts) is asked only when it is unsure or its model is not there yet, and names the language of
// a series nobody has read yet. This file has no onnxruntime import (the background page bundles it): the session lives in charspot-worker.ts.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import type { ModelFile } from "./models";
import { cubic, resample } from "./resample";
import type { Line, Ruby } from "./furigana";
import type { Env, Img } from "./pipeline";
import type { OcrResult } from "./ocr";
import type { Pool } from "./pool";
import type { Box } from "./pixels";

// --- the model: not in the XPI, downloaded in the background at startup from a pinned revision and checked against pinned hashes
const REPO = "https://huggingface.co/muscgab/manga-ocr-charspot/resolve/2727722459d7878ea17440ca8e47612179ba47cc/small";
export const CHARSPOT_FILES: [model: ModelFile, vocab: ModelFile] = [
  { name: "charspot", url: `${REPO}/model_q8.onnx`, size: 12950817, sha256: "a878de7ac1f72681288bf9686a4c069ee62e624bdd42c70730f6bce09cd7b780" },
  { name: "charspot-vocab", url: `${REPO}/vocab.json`, size: 62244, sha256: "9f72fc7852b1432bcb61b3b94b2e4cd8abef52b01e9051550a6a3070e2b314d5" },
];

// --- input: the crop scaled to fill at most BUDGET square cells, on the median colour of its border. All of the model's own (its config.json and reference code); not tuned
const CELL = 16, PATCH = 14, BUDGET = 256;
/** The scale of a w × h crop and its grid of cells: the largest that fits the budget (the reference searches it on patches of PATCH px). */
function grid(w: number, h: number): { scale: number; cols: number; rows: number } {
  let lo = 1e-4, hi = 1000;
  for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (Math.ceil((h * mid) / PATCH) * Math.ceil((w * mid) / PATCH) <= BUDGET) lo = mid; else hi = mid; }
  return { scale: (lo * CELL) / PATCH, cols: Math.ceil((w * lo) / PATCH), rows: Math.ceil((h * lo) / PATCH) };
}
/** The CHW float input of a crop (RGB, 0 to 255), its size, and how many crop pixels one input pixel is. */
export function charInput(img: Img): { data: Float32Array; width: number; height: number; fx: number; fy: number } {
  const { scale, cols, rows } = grid(img.width, img.height), W = cols * CELL, H = rows * CELL;
  const w = Math.max(1, Math.min(W, Math.round(img.width * scale))), h = Math.max(1, Math.min(H, Math.round(img.height * scale)));
  const small = resample({ d: img.data, w: img.width, h: img.height }, w, h, cubic).d, data = new Float32Array(3 * W * H);
  for (let c = 0; c < 3; c++) {
    const at = (x: number, y: number) => small[(y * w + x) * 4 + c]!, edge: number[] = [];
    for (let x = 0; x < w; x++) edge.push(at(x, 0), at(x, h - 1));
    for (let y = 0; y < h; y++) edge.push(at(0, y), at(w - 1, y));
    edge.sort((a, b) => a - b);
    data.fill(Math.floor((edge[(edge.length - 1) >> 1]! + edge[edge.length >> 1]!) / 2), c * W * H, (c + 1) * W * H);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[(c * H + y) * W + x] = at(x, y);
  }
  return { data, width: W, height: H, fx: img.width / w, fy: img.height / h };
}

// --- output: character ids. The vocabulary's characters come first, then the reject class, then the marks set in one cell (!!, !?, … !!!, …)
const PAIRS = ["!!", "!?", "?!", "??"], MARKS = [...PAIRS, ...PAIRS.flatMap((p) => [`${p}!`, `${p}?`])];
/** What each id reads as, from the text of vocab.json ("" for the reject class). Hearts are written as PP-OCR's (ocr.ts) and the prompt's. */
export function glyphs(vocab: string): string[] {
  const { characters }: { characters: string[] } = JSON.parse(vocab); // the file is checked against its pinned hash
  return [...characters.map((c) => (c === "♡" ? "♥" : c)), "", ...MARKS];
}
/** One character of a reading: `p` its score, the box in crop pixels. */
export type Char = Box & { c: string; p: number };
/** What the worker answers for a crop: its characters in reading order, and the furigana beside them. */
export type Reading = { chars: Char[]; ruby: Ruby[] };

/** A function reading one crop through `pool` (its worker answers `{ img }` with a Reading); undefined whenever it cannot help (the model
 * won't load, the read fails or hangs past the pool's deadline), so the caller keeps PP-OCR's reading. Any failure stops the pool: a crashed or hung worker is
 * already dropped by the pool, but one whose boot failed stays alive and answers every job with an error, so it must not be reused. Reads then pause for `retryMs`. */
export function reader(pool: Pick<Pool, "run" | "stop">, log: (msg: string) => void = () => {}, retryMs = 30_000) {
  let failedAt = -Infinity;
  return async (img: Img): Promise<Reading | undefined> => {
    if (Date.now() - failedAt < retryMs) return undefined;
    try {
      return await pool.run<Reading>({ img }, [img.data.buffer as ArrayBuffer]); // the worker resizes: not on the background page's thread
    } catch (e) {
      if (Date.now() - failedAt >= retryMs) { // the reads queued behind the first failure fail with it: one line, one stop
        failedAt = Date.now();
        log(`charspot skipped: ${e instanceof Error ? e.message : e}`);
        pool.stop();
      }
      return undefined;
    }
  };
}

/** A character scored under this is left out of the reading: strokes of the art beside the lettering. THIN. */
export const CHAR_P = 0.5;
/** A reading whose characters average this score or more is taken; under it CharSpot is guessing (art, scribble, print too small for its cells). THIN. */
export const SURE_MEAN = 0.7;
/** A reading with a single letter (marks aside) where PP-OCR saw no kana or kanji is a stroke of the drawing (an eye reads っ, three dots う…) unless that letter scores this or more. THIN. */
export const LONE_P = 0.92;
/** Two characters that follow each other are on different lines when their centres lie this many character sizes (the crop's median) apart across the reading direction. Two digits set side by side in one cell of a column (30) are 0.7 apart. */
const LINE_STEP = 0.8;
const middle = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1]!;
/** The lines of a reading (`chars`: at least one), whether they run down, and the characters' median size. */
export function layout(chars: Char[]): { lines: Line[]; down: boolean; size: number } {
  const step = chars.slice(1).map((b, i) => { const a = chars[i]!; return { x: Math.abs(b.x1 + b.x2 - a.x1 - a.x2) / 2, y: Math.abs(b.y1 + b.y2 - a.y1 - a.y2) / 2 }; });
  const down = step.filter((s) => s.y > s.x).length * 2 >= step.length, size = middle(chars.map((c) => Math.max(c.x2 - c.x1, c.y2 - c.y1))), lines: Line[] = [[chars[0]!]];
  for (const [i, s] of step.entries()) if ((down ? s.x : s.y) > LINE_STEP * size) lines.push([chars[i + 1]!]); else lines.at(-1)!.push(chars[i + 1]!);
  return { lines, down, size };
}
/** A vertical column can lean across the next column's x without a line break between any two letters.
 * Only straighten when independent columns cross a line step in the same direction. */
export function columnShear(chars: Char[]): number {
  if (!chars.length) return 0;
  const { lines, down, size } = layout(chars);
  if (!down) return 0;
  const slopes: number[] = [];
  for (const line of lines) {
    const a = line[0]!, b = line.at(-1)!;
    const dx = (a.x1 + a.x2 - b.x1 - b.x2) / 2, dy = (b.y1 + b.y2 - a.y1 - a.y2) / 2;
    if (Math.abs(dx) > LINE_STEP * size && dy > Math.abs(dx)) slopes.push(dx / dy);
  }
  if (slopes.length < 2 || slopes.some((s) => s * slopes[0]! < 0)) return 0;
  return middle(slopes);
}

/** The characters as text, a \n where the reading goes on in another column (or row). */
export const lined = (chars: Char[]): string => (chars.length ? layout(chars).lines.map((l) => l.map((c) => c.c).join("")).join("\n") : "");

/** A digit, or RUN characters in a row on average, scored under this may be lettering CharSpot has no eye for (four digits in one cell, a Latin word set sideways): PP-OCR is asked too. */
const SHAKY = 0.75, RUN = 4; // RUN not tuned: the shortest sideways word seen
/** What a crop of a series known to be Japanese must read like to be taken for Japanese unasked: this mean score, two kana, and this share of kana among its letters. Other languages read as kanji alone or as low-scored noise. */
const NATIVE_MEAN = 0.8, NATIVE_KANA = 0.3;
/** A reading of two letters or more with a smaller share of kana than this may be Chinese (a scanlation with Japanese ads in its margins). */
const POOR_KANA = 0.2;
const DIGITS = /[0-9０-９]+/g; // not tuned: ASCII and full-width digit runs
/**
 * CharSpot gives up digits it cannot resolve: four set sideways in one cell of a column read "0" for 1800, where PP-OCR had all four. A digit run of CharSpot's
 * reading that is a part of PP-OCR's run in the same place (both readings have as many runs) is a dropped digit, and PP-OCR's run stands. Any other difference
 * between the two readings' digits is CharSpot's. No cut-off.
 */
export function restoreDigits(pp: string, text: string): string {
  const was = pp.match(DIGITS) ?? [], now = text.match(DIGITS) ?? [];
  if (was.length !== now.length) return text;
  let i = 0;
  return text.replace(DIGITS, (run) => {
    const a = was[i++]!, kept = a.normalize("NFKC"), got = run.normalize("NFKC");
    let k = 0;
    for (const c of kept) if (c === got[k]) k++;
    return kept.length > got.length && k === got.length ? a : run;
  });
}

/** `body` with each note after its kanji, when those stand once in it (twice, there is no telling which they belong to) and have none yet. */
const annotated = (body: string, notes: [base: string, kana: string][]) =>
  notes.flatMap(([base, kana]): [number, string][] => (body.split(base).length === 2 && body[body.indexOf(base) + base.length] !== "(" ? [[body.indexOf(base) + base.length, `(${kana})`]] : []))
    .sort((p, q) => q[0] - p[0]).reduce((t, [at, note]) => t.slice(0, at) + note + t.slice(at), body);

/** Latin words on a Japanese page: PP-OCR's Latin recognizer reads them, set sideways in a column too, and keeps them apart. CharSpot runs them together, and reads a sideways one as kana. */
const latinWords = (text: string) => text.normalize("NFKC").toLowerCase().match(/[a-z]{3,}/g) ?? []; // not tuned: two letters are as often strokes
const LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu; // not tuned: character classes
const count = (text: string, of: RegExp) => text.match(of)?.length ?? 0;
/** Whether `text` has letters enough to tell, and (almost) no kana: Chinese, or a Japanese title. */
export const kanaPoor = (text: string): boolean => { const n = count(text, LETTER); return n >= 2 && count(text, KANA) < POOR_KANA * n; };
let japanese: Set<string> | undefined;
/** Whether `text` has a Han character Japanese does not (这, 吗, 们): one outside Shift-JIS, the table every browser carries. */
export const foreignHan = (text: string): boolean => {
  if (!japanese) {
    const bytes: number[] = [];
    for (let a = 0x88; a <= 0xfc; a++) if (a < 0xa0 || a > 0xdf) for (let b = 0x40; b <= 0xfc; b++) if (b !== 0x7f) bytes.push(a, b); // not tuned: the two-byte kanji rows of Shift-JIS
    japanese = new Set(new TextDecoder("shift_jis").decode(Uint8Array.from(bytes)));
  }
  return (text.match(/\p{Script=Han}/gu) ?? []).some((c) => !japanese!.has(c) && c !== "々");
};
/** The furigana worth telling the translator: of a compound, or in katakana (性器 バナナ). A single kanji's hiragana is nearly always its ordinary reading, and a reading shorter than its kanji, or of one kana, is a stray stroke. */
const told = (ruby: Ruby[]) => ruby.flatMap(({ base, kana }): [string, string][] => (base && kana && kana.length >= Math.max(2, base.length) && (base.length > 1 || /\p{Script=Katakana}/u.test(kana)) ? [[base, kana]] : []));

/** A reading as `withCharspot` weighs it: its text, whether it can be taken (`sure`) and whether PP-OCR need not be asked (`alone`). */
function weigh({ chars: all, ruby }: Reading) {
  const chars = all.filter((c) => c.p >= CHAR_P), text = lined(chars), mass = all.reduce((n, c) => n + c.p, 0), mean = mass / Math.max(1, all.length), letters = count(text, LETTER), glyphs = count(text, /[\p{L}\p{N}]/gu);
  const sure = chars.length > 0 && mean >= SURE_MEAN, stroke = letters === 1 && glyphs === 1 && chars.find((c) => count(c.c, LETTER))!.p < LONE_P;
  const shaky = all.some((c, i) => (/\d/.test(c.c) && c.p < SHAKY) || (i + RUN <= all.length && all.slice(i, i + RUN).reduce((n, x) => n + x.p, 0) < SHAKY * RUN));
  return { text, mass, ruby, letters, sure, stroke, alone: sure && !stroke && !shaky && !kanaPoor(text), japanese: mean >= NATIVE_MEAN && count(text, KANA) >= Math.max(2, NATIVE_KANA * letters) };
}

/**
 * `ocr` with CharSpot (`read`) for Japanese. Where the language is Japanese (`lang`, or "auto" in a series known to be) CharSpot reads first, and its reading is the answer when it is `alone`. Else PP-OCR reads too and
 * its result stands for other languages, for a Latin word it is sure of and CharSpot has not (`latinWords`), for a sure reading without kana (`kanaPoor`) and where CharSpot fails or is unsure; a crop that both are unsure
 * of (PP-OCR's: `weak`) is scribble, `garbled`. Furigana is written after its kanji in the reading that stands.
 */
export function withCharspot(ocr: Env["ocr"], read: (img: Img) => Promise<Reading | undefined>): Env["ocr"] {
  const copy = (img: Img): Img => ({ data: img.data.slice(), width: img.width, height: img.height }); // both readers take the pixels away
  return async (img, lang, series) => {
    if (lang !== "japanese" && lang !== "auto") return ocr(img, lang);
    const head = lang === "auto" ? "japanese\n" : "", known = lang === "japanese" || series === "japanese", spare = known ? undefined : copy(img);
    let got = known ? await read(copy(img)) : undefined, mine = got && weigh(got);
    const own = mine?.sure && (lang === "japanese" || mine.japanese) ? { text: head + annotated(mine.text, told(mine.ruby)), ruby: mine.ruby, mass: mine.mass, checked: true as const } : undefined;
    if (own && mine!.alone) return own;
    const r = await ocr(img, lang).catch((e: unknown) => { if (own) return undefined; throw e; });
    if (!r) return own!; // the second opinion failed: a sure reading stands
    if (lang === "auto" && (r.text ? r.text !== "japanese" && !r.text.startsWith(head) : series)) return r;
    if (spare) { got = await read(spare); mine = got && weigh(got); }
    if (!r.text && lang === "auto") return mine?.alone && mine.japanese ? { ...r, text: head + annotated(mine.text, told(mine.ruby)), ruby: mine.ruby, mass: mine.mass, checked: true } : r; // a new series, and nobody can name the language: drawn shouts only CharSpot reads
    const { weak, garbled, faint, ...rest } = r, pp = r.text.slice(head.length), doubted = weak || garbled || faint, words = doubted ? [] : latinWords(pp);
    const better = mine?.sure && !(mine.stroke && !count(pp, LETTER)) && !(words.length && (!count(pp, LETTER) || latinWords(mine.text).join(" ") !== words.join(" "))) && !(kanaPoor(mine.text) && kanaPoor(pp) && !doubted);
    const ruby = [...(mine?.ruby ?? []), ...r.ruby], checked = mine && { checked: true as const }; // the erase takes what either reader found, whichever text stands
    if (mine && better) return { ...rest, ...checked, text: head + annotated(restoreDigits(pp, mine.text), told(mine.ruby)), ruby };
    return { ...rest, ...checked, text: head + annotated(pp, told(mine?.ruby ?? [])), ruby, ...(garbled || (weak && mine) ? { garbled: true as const } : faint ? { faint } : {}) };
  };
}
