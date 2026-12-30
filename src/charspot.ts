// Japanese OCR: CharSpot small (Apache-2.0, muscgab/manga-ocr-charspot, 8-bit ONNX) finds and reads every character of a crop at once and leaves furigana out
// (furigana.ts finds it). On a Japanese page it reads first; PP-OCR (ocr.ts) is asked only when it is unsure or fails, and names the language of
// a series nobody has read yet. The model is muscgab's, fine-tuned by us on slanted lettering (licenses/CHARSPOT-NOTICE.txt), packaged as models/charspot.onnx.
// This file has no onnxruntime import (the background page bundles it): the session lives in charspot-worker.ts.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import { cubic, resample } from "./resample";
import type { Line, Ruby } from "./furigana";
import type { Env, Img } from "./pipeline";
import type { OcrResult } from "./ocr";
import type { Pool } from "./pool";
import type { Box } from "./pixels";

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
  const { characters }: { characters: string[] } = JSON.parse(vocab); // the file is checked against its pinned hash at build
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
/** A reading whose characters average less than this is read again at half size, where the dots a grey letter is printed in melt into strokes; that reading stands when it averages this or more. THIN. */
export const HALF_SURE = 0.8;
/** And by this much more than the first. THIN. */
export const HALF_GAIN = 0.05;
/** The median letter of a half-size reading that stands, in its own px: smaller ones are guesses. */
export const HALF_LETTER = 10;
/** A reading with a single letter (marks aside) where PP-OCR saw no kana or kanji, or only doubts its own, is a stroke of the drawing (an eye reads っ, three dots う…) unless that letter scores this or more. THIN. */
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
/** What a tilt needs to be told from letters that sit unevenly: this many letters, and an angle this many times its own standard error. */
export const TILT_LETTERS = 3;
const TILT_SURE = 3;
/**
 * How far the lines of a reading are turned (radians, clockwise), or undefined where that is not sure. One slope is fitted through the centres of the letters
 * inside each line, so columns that merely start at different heights are upright. Marks and small kana sit off the middle of their cell by design and have no say.
 * A turned column can end right above the next one's start, which `layout` takes for one line: a step back is a new line too.
 */
export function tiltOf(chars: Char[]): number | undefined {
  if (chars.length < TILT_LETTERS) return;
  const { lines, down } = layout(chars);
  return tiltOfLines(lines, down);
}
/** `tiltOf` for letters already in their `lines`, which run `down` or across. */
export function tiltOfLines(lines: (Box & { c: string })[][], down: boolean): number | undefined {
  let n = 0, fitted = 1, tt = 0, tv = 0, vv = 0;
  const along = (c: Box) => (down ? c.y1 + c.y2 : c.x1 + c.x2);
  const runs = lines.flatMap((line) => line.reduce<typeof lines>((all, c, i) => { if (!i || along(c) < along(line[i - 1]!)) all.push([]); all.at(-1)!.push(c); return all; }, []));
  for (const run of runs) {
    const at = run.filter((c) => CENTRED.test(c.c)).map((c) => { const x = (c.x1 + c.x2) / 2, y = (c.y1 + c.y2) / 2; return down ? [y, -x] as const : [x, y] as const; });
    if (at.length < 2) continue;
    const t0 = at.reduce((s, [t]) => s + t, 0) / at.length, v0 = at.reduce((s, [, v]) => s + v, 0) / at.length;
    for (const [t, v] of at) { tt += (t - t0) ** 2; tv += (t - t0) * (v - v0); vv += (v - v0) ** 2; }
    n += at.length; fitted++;
  }
  if (n < TILT_LETTERS || n <= fitted || !tt) return;
  const slope = tv / tt, error = Math.sqrt(Math.max(0, vv - slope * tv) / (n - fitted) / tt);
  return Math.abs(slope) > TILT_SURE * error ? Math.atan(slope) : undefined;
}
/** A block whose median letter reaches the net under this size (px of its input; it was trained on cells of 16) is read in pieces. */
export const SMALL_LETTER = 16;
/** How far a pixel of a plain stripe may stray from its first one (scan and JPEG noise). */
const PLAIN = 48;
/** How often a crop's pieces are cut again: 8 pieces at most, so 15 runs of the net, whatever the picture. */
export const MAX_DEPTH = 3;
/** The stripes of plain paper across a whole crop, as [from, to): of pixel columns (`columns`), else of rows. */
function plainStripes({ data, width, height }: Img, columns: boolean): [from: number, to: number][] {
  const [n, m, along, across] = columns ? [width, height, 1, width] : [height, width, width, 1], stripes: [number, number][] = [];
  for (let i = 0, from = -1; i <= n; i++) {
    let plain = i < n;
    for (let j = 1; plain && j < m; j++) plain = Math.abs(data[(i * along + j * across) * 4 + 1]! - data[i * along * 4 + 1]!) <= PLAIN;
    if (plain) { if (from < 0) from = i; } else if (from >= 0) { stripes.push([from, i]); from = -1; }
    if (i === n && from >= 0) stripes.push([from, n]);
  }
  return stripes;
}
/** Plain paper between lines must be this many times what lies between the letters along them. */
const CLEAR_LINES = 2;
/**
 * Whether the pixels clearly show the lines of a block running `down` (columns) or not (rows). A reading of letters too small for the net cannot say
 * alone, nor can the pixels, so a cut needs both. Lines leave plain stripes between them: inside the margins their axis has over CLEAR_LINES times the
 * other's share of plain paper, a larger share still without its widest stripe (one gap the lines share, or the gutter between two paragraphs, is a
 * single stripe), and the wider stripe.
 */
export function clearLines(img: Img, down: boolean): boolean {
  const [along, across] = [down, !down].map((columns) => {
    const n = columns ? img.width : img.height, stripes = plainStripes(img, columns);
    const first = stripes[0]?.[0] === 0 ? stripes.shift()![1] : 0, end = stripes.at(-1)?.[1] === n ? stripes.pop()![0] : n;
    const widths = stripes.map(([a, b]) => b - a), sum = widths.reduce((s, w) => s + w, 0), widest = Math.max(0, ...widths), span = Math.max(1, end - first);
    return { all: sum / span, rest: (sum - widest) / span, widest };
  });
  return along!.all > CLEAR_LINES * across!.all && along!.rest > across!.rest && along!.widest > across!.widest;
}
/** Where a crop can be cut in two between its lines: the middle of the widest stripe of plain paper in its middle half (of columns when the lines run `down`, else of rows); 0 where there is none. */
export function blankCut(img: Img, down: boolean): number {
  const n = down ? img.width : img.height, low = n >> 2, high = n - low;
  let at = 0, widest = 0;
  for (const [a, b] of plainStripes(img, down)) {
    const from = Math.max(a, low), to = Math.min(b, high);
    if (to - from > widest) { widest = to - from; at = (from + to) >> 1; }
  }
  return at;
}

/**
 * Two digits on one line with a gap wider than this share of the crop's median character size are separate numbers, not one: the gap a written space
 * leaves in a vertical column (`4 5歳`).
 */
const SPACE_STEP = 0.35;
/** The characters as text, a \n where the reading goes on in another column (or row), a space between spaced digits. */
export const lined = (chars: Char[]): string => {
  if (!chars.length) return "";
  const { lines, down, size } = layout(chars), gap = SPACE_STEP * size, digit = /[0-9０-９]/;
  return lines.map((l) => l.map((c, i) => {
    const a = l[i - 1];
    return (down && a && digit.test(a.c) && digit.test(c.c) && c.y1 - a.y2 > gap ? " " : "") + c.c;
  }).join("")).join("\n");
};

/** A digit, or RUN characters in a row on average, scored under this may be lettering CharSpot has no eye for (four digits in one cell, a Latin word set sideways): PP-OCR is asked too. */
const SHAKY = 0.75, RUN = 4; // RUN not tuned: the shortest sideways word seen
/** What a crop of a series known to be Japanese must read like to be taken for Japanese unasked: this mean score, two kana, and this share of kana among its letters. Other languages read as kanji alone or as low-scored noise. */
const NATIVE_MEAN = 0.8, NATIVE_KANA = 0.3;
/** A reading of two letters or more with a smaller share of kana than this may be Chinese (a scanlation with Japanese ads in its margins). */
const POOR_KANA = 0.2;
/** What it takes on top of `NATIVE_*` to overrule PP-OCR's "chinese": CharSpot invents a kana or two in Chinese lettering at full confidence. THIN, on both counts. */
const OUTVOTE_KANA = 3, OUTVOTE_SHARE = 0.4;
/** Two readings of one crop are of real lettering when they have this many letters and digits in common, in order, and this share of the longer one: of scribble each reader makes its own nonsense. THIN: the share, though what fails it is real lettering too. */
const AGREED_LETTERS = 4, AGREED_SHARE = 0.5;
/** Whether both readers, each unsure, read (mostly) the same. */
const agreed = (a: string, b: string): boolean => {
  const [s, t] = [a, b].map((x) => [...(x.normalize("NFKC").match(/[\p{L}\p{N}]/gu) ?? [])]) as [string[], string[]];
  let row = new Array<number>(t.length + 1).fill(0);
  for (const c of s) { const next = [0]; for (const [j, d] of t.entries()) next.push(c === d ? row[j]! + 1 : Math.max(row[j + 1]!, next[j]!)); row = next; }
  return row.at(-1)! >= Math.max(AGREED_LETTERS, AGREED_SHARE * Math.max(s.length, t.length));
};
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
/** A letter drawn in the middle of its cell: not a mark, not a small kana. */
const CENTRED = /(?![ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ])[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}가-힣]/u; // not tuned: character classes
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

const meanOf = (chars: Char[]) => chars.reduce((n, c) => n + c.p, 0) / Math.max(1, chars.length);
/** `img` at half size, each pixel the average of four. */
function halved({ data, width, height }: Img): Img {
  const w = width >> 1, h = height >> 1, row = width * 4, out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0, o = 0; y < h; y++) for (let x = 0, i = 2 * y * row; x < w; x++, i += 8) for (let c = 0; c < 4; c++, o++) out[o] = (data[i + c]! + data[i + c + 4]! + data[i + c + row]! + data[i + c + row + 4]! + 2) >> 2;
  return { data: out, width: w, height: h };
}
/** A reading as `withCharspot` weighs it: its text, whether it can be taken (`sure`) and whether PP-OCR need not be asked (`alone`). */
function weigh({ chars: all, ruby }: Reading) {
  const chars = all.filter((c) => c.p >= CHAR_P), text = lined(chars), mass = all.reduce((n, c) => n + c.p, 0), mean = mass / Math.max(1, all.length), letters = count(text, LETTER), glyphs = count(text, /[\p{L}\p{N}]/gu);
  const sure = chars.length > 0 && mean >= SURE_MEAN, stroke = letters === 1 && glyphs === 1 && chars.find((c) => count(c.c, LETTER))!.p < LONE_P;
  const shaky = all.some((c, i) => (/\d/.test(c.c) && c.p < SHAKY) || (i + RUN <= all.length && all.slice(i, i + RUN).reduce((n, x) => n + x.p, 0) < SHAKY * RUN));
  const kana = count(text, KANA), japanese = mean >= NATIVE_MEAN && kana >= Math.max(2, NATIVE_KANA * letters);
  const turned = sure ? { tilt: tiltOf(chars) } : {}; // a sure reading that finds none says level, whatever PP-OCR measured
  return { text, mass, ruby, letters, sure, stroke, turned, alone: sure && !stroke && !shaky && !kanaPoor(text), japanese, outvotes: japanese && sure && kana >= Math.max(OUTVOTE_KANA, OUTVOTE_SHARE * letters) };
}

/**
 * `ocr` with CharSpot (`read`) for Japanese. Where the language is Japanese (`lang`, or "auto" in a series known to be) CharSpot reads first, and its reading is the answer when it is `alone`. Else PP-OCR reads too and
 * its result stands for other languages, for a Latin word it is sure of and CharSpot has not (`latinWords`), for a sure reading without kana (`kanaPoor`) whose Han and kana differ from PP-OCR's, and where CharSpot fails or is unsure; a crop that both are unsure
 * of (PP-OCR's: `weak`) is scribble, `garbled`, unless they read mostly the same (`agreed`): CharSpot's stands then in columns, PP-OCR's in rows. Furigana is written after its kanji in the reading that stands.
 * PP-OCR names Chinese for kana it reads as Han (ふ as 不) and for scribble it reads as Han: a probe it names Chinese is Japanese where CharSpot's kana outvote it (`outvotes`), and in a series known to be
 * Japanese it names nothing where CharSpot cannot read it surely. `spot` is the crop for CharSpot when its margin differs from PP-OCR's (`crop`).
 */
export function withCharspot(ocr: Env["ocr"], read: (img: Img) => Promise<Reading | undefined>): Env["ocr"] {
  const copy = (img: Img): Img => ({ data: img.data.slice(), width: img.width, height: img.height }); // both readers take the pixels away
  /** CharSpot's reading of `img` (left whole), at half size where that is the surer one. */
  const look = async (img: Img): Promise<Reading | undefined> => {
    const full = await read(copy(img)), mean = full && meanOf(full.chars);
    if (mean === undefined || mean >= HALF_SURE || Math.min(img.width, img.height) < 2 * HALF_LETTER) return full;
    const half = await read(halved(img)), chars = half?.chars ?? [], gain = meanOf(chars);
    if (!half || gain < HALF_SURE || gain < mean + HALF_GAIN || layout(chars).size < HALF_LETTER) return full;
    const back = <T extends Box>(b: T): T => ({ ...b, x1: 2 * b.x1, y1: 2 * b.y1, x2: 2 * b.x2, y2: 2 * b.y2 });
    return { chars: chars.map(back), ruby: half.ruby.map(back) };
  };
  return async (img, lang, series, spot) => {
    if (lang !== "japanese" && lang !== "auto") return ocr(img, lang);
    const chars = spot ?? img, head = lang === "auto" ? "japanese\n" : "", known = lang === "japanese" || series === "japanese", spare = known ? undefined : copy(chars);
    let got = known ? await look(chars) : undefined, mine = got && weigh(got);
    const own = mine?.sure && (lang === "japanese" || mine.japanese) ? { text: head + annotated(mine.text, told(mine.ruby)), ruby: mine.ruby, ...mine.turned, mass: mine.mass, checked: true as const } : undefined;
    if (own && mine!.alone) return own;
    const r = await ocr(img, lang).catch((e: unknown) => { if (own) return undefined; throw e; });
    if (!r) return own!; // the second opinion failed: a sure reading stands
    if (lang === "auto" && (r.text ? r.text !== "japanese" && !r.text.startsWith(head) : series)) {
      if (r.text !== "chinese" || (series && series !== "japanese")) return r; // a series known to be another language pays no second read
      if (spare) { got = await look(spare); mine = got && weigh(got); }
      if (mine?.outvotes) return { text: head + annotated(mine.text, told(mine.ruby)), ruby: mine.ruby, ...mine.turned, mass: mine.mass, checked: true };
      return series === "japanese" && !mine?.sure ? { ...r, text: "" } : r;
    }
    if (spare) { got = await look(spare); mine = got && weigh(got); }
    if (!r.text && lang === "auto") return mine?.alone && mine.japanese ? { ...r, text: head + annotated(mine.text, told(mine.ruby)), ruby: mine.ruby, ...mine.turned, mass: mine.mass, checked: true } : r; // a new series, and nobody can name the language: drawn shouts only CharSpot reads
    const { weak, garbled, faint, ...rest } = r, pp = r.text.slice(head.length), doubted = weak || garbled || faint, words = doubted ? [] : latinWords(pp);
    const sameHanKana = (mine?.text.match(LETTER) ?? []).join("") === (pp.match(LETTER) ?? []).join("");
    const better = mine?.sure && !(mine.stroke && (doubted ? !sameHanKana : !count(pp, LETTER))) && !(words.length && (!count(pp, LETTER) || latinWords(mine.text).join(" ") !== words.join(" "))) && !(kanaPoor(mine.text) && kanaPoor(pp) && !doubted && !sameHanKana);
    const ruby = [...(mine?.ruby ?? []), ...r.ruby], checked = mine && { checked: true as const }; // the erase takes what either reader found, whichever text stands
    // both unsure, of the same letters: CharSpot reads columns better, PP-OCR rows
    const same = !garbled && !!weak && !!mine && agreed(mine.text, pp), columns = same && layout(got!.chars).down, lean = same && !better ? tiltOf(got!.chars) ?? r.tilt : undefined;
    const turned = lean !== undefined ? { tilt: lean } : {}; // the letters stand where they stand, however unsure their names are
    if (mine && (better || columns)) return { ...rest, ...(better ? mine.turned : turned), ...checked, text: head + annotated(restoreDigits(pp, mine.text), told(mine.ruby)), ruby };
    return { ...rest, ...turned, ...checked, text: head + annotated(pp, told(mine?.ruby ?? [])), ruby, ...(garbled || (weak && mine && !same) ? { garbled: true as const } : faint ? { faint } : {}) };
  };
}
