// On-device OCR: PP-OCRv5 mobile (Apache-2.0) line detector + Latin (Spanish) PP-OCRv5 recognizer, or the CJK one (Chinese and Japanese: PP-OCRv6
// small, Apache-2.0, 16-bit; one recognizer for simplified, traditional and kana); Korean is read by our own net (spotter.ts), which finds the letters in the
// whole crop itself. Single-thread WASM inside detector-worker.ts. Replaced the vision-model reader: same accuracy on
// 60 bubbles (Korean 11.7% vs 12.4% character error, Spanish 11.8% vs 11.2%) in 0.15–0.25 s per bubble instead of a
// 1.1–3 s network round trip.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import * as ort from "onnxruntime-web/wasm";
import { exclusive } from "./ort-wasm";
import { tiltOfLines } from "./charspot";
import { components, exterior, filled, median, outlinedLetters, type Box } from "./pixels";
import { cjkLine, cut, fingerprint, level, resize, unlevel, type Rgba } from "./resample";
import { spelled, spot, type Out, type Spot } from "./spotter";
import { UNSURE_FLOOR } from "./unsure";

export type Lang = "korean" | "latin" | "japanese" | "chinese";
/** `text`: lines joined with \n (with `"auto"`: the language id, then optionally \n and the text). `ruby`: the boxes, in
 * crop pixels, of small kana columns set beside a vertical base column (furigana), whether read as an annotation or not:
 * lettering the translation replaces, so its erase must take them too. `mass` (`"auto"` only, when a language was named): the confidence
 * mass of the winning reading, the sum of its characters' probabilities: how much was read, and how surely (the page language vote weighs probes by it).
 * `letters` (`"auto"`, a Chinese reading only): its letter count, since that reading comes back as the bare id without its text. `weak`: Japanese, a glyph it was unsure of: with CharSpot unsure too the crop is scribble (charspot.ts). `checked`: CharSpot has read the crop too. */
export type OcrResult = { text: string; ruby: Box[]; /** how far the lettering is turned (radians, clockwise), where a reader measured it */ tilt?: number; checked?: true; mass?: number; letters?: number; weak?: true; garbled?: true; faint?: true; doubt?: number };
/** A vertical bar in a Japanese column: between two Latin letters it is the letter I (in their width); otherwise the prolonged-sound
 * mark ー after kana, kanji or punctuation (a drawn-out call such as 君ー), but never at the start of a column (a line can't begin
 * with it) or after a digit: there it is the numeral, 1 before another digit (width as that digit's), 一 otherwise. `before`: the
 * column's text so far, `after`: the next cell's reading. */
export function barGlyph(before: string, after: string): string {
  const prev = /[A-Za-zＡ-Ｚａ-ｚ]$/.exec(before)?.[0];
  if (prev && /^[A-Za-zＡ-Ｚａ-ｚ]/.test(after)) return prev > "~" ? "Ｉ" : "I";
  if (before && !/[0-9０-９]$/.test(before)) return "ー";
  const digit = /^[0-9０-９]/.exec(after)?.[0];
  return digit ? (digit > "9" ? "１" : "1") : "一";
}
/**
 * Whether a bar the recognizer reads as a digit surely (`BAR_DIGIT`) is that digit: not when it follows kana and no digit or kanji (a counter: 1人) follows it in
 * the column, where it is the prolonged-sound mark that ends a drawn-out call (ん― read ん1: a numeral never ends a column after a kana). `before`: the column's
 * text so far, `after`: the next cell's reading.
 */
export const digitBar = (before: string, after: string) => !/[\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(before.replace(/\([^)]*\)$/, "")) || /^[\p{Script=Han}0-9０-９]/u.test(after);
/**
 * The recognizer reads カ for the kanji 力 whenever katakana follow it (全力フェラ → 全カフェラ: alone, or between kanji, it says 力 at 0.99-1.0, so its scores and alternates
 * cannot tell; its context decides). Fonts draw kana smaller than kanji: on the fixtures カ's ink is 0.74–0.82 of the column width `cw` wide and 0.83–0.87 tall,
 * 力's 0.91 and 0.96–1.0. So a カ right after a kanji, as large as the column's em-sized kanji (`sizes`: ink width, height of each cell), is 力: at least
 * KANJI_AS_LARGE of the widest kanji, which itself is em-sized.
 */
const KANJI_AS_LARGE = 0.9;
export function kanjiTwins(cell: string[], sizes: [number, number][], cw: number): string[] {
  const han = (t: string | undefined) => /^\p{Script=Han}$/u.test(t ?? "");
  const ref = sizes.filter((_, i) => han(cell[i])), w = Math.max(0, ...ref.map((s) => s[0])), h = Math.max(0, ...ref.map((s) => s[1]));
  return cell.map((t, i) => (t === "カ" && han(cell[i - 1]) && w >= KANJI_AS_LARGE * cw && sizes[i]![0] >= KANJI_AS_LARGE * w && sizes[i]![1] >= KANJI_AS_LARGE * h ? "力" : t));
}
/** A Japanese reading is `weak` when its weakest glyph is below this probability. It decides only what a crop is that CharSpot can't read either (charspot.ts): scribble. */
const WEAK = 0.4;
/**
 * `garbled`: scribble, not lettering. At least GARBLED_LETTERS letters were recognized and none read at GARBLED_PEAK or more: even poor handwriting has a letter
 * the recognizer is sure of, while a bubble of overlapping hand-drawn strokes (a drawn sound effect read as "像地「ができ。") never does. A reading by a non-Latin
 * recognizer that also holds a Latin letter needs GARBLED_SURE sure letters instead of one: strokes misread as Latin letters are the commonest scribble reading
 * (see `stray`), and one lucky glyph then passes the test. `faint`: the same scribble read smaller or recompressed, where the recognizer finds a stray glyph or
 * two instead of five ("之", "c", "VC2Y" at 0.5x): a letter, none above GARBLED_FAINT. THIN.
 */
const GARBLED_LETTERS = 4, GARBLED_PEAK = 0.6, GARBLED_SURE = 2, GARBLED_FAINT = 0.35;
export type Stat = { sum: number; n: number; own?: number; min?: number; letters?: number; peak?: number; sure?: number; ul?: number; doubts?: [number, number][]; sideways?: true; cut?: true }; // confidence mass; own: the part of it in Han and kana; weakest emitted glyph; recognized letters, peak and sure count; ul: final letters; doubts: zero-based letter positions and probabilities under UNSURE_FLOOR; sideways Latin run; cut column end
/** A second reading of a crop (the columns retry, the faces-only retry) with its confidence. */
type Reread = { r: OcrResult; stat: Stat };
/** One recognized character's confidence `v` into `stat`. */
export const tally = (stat: Stat, ch: string, v: number) => {
  stat.sum += v; stat.n++; stat.min = Math.min(stat.min ?? 1, v);
  if (HAN_KANA.test(ch)) stat.own = (stat.own ?? 0) + v;
  if (/\p{L}/u.test(ch)) { stat.letters = (stat.letters ?? 0) + 1; stat.peak = Math.max(stat.peak ?? 0, v); if (v < UNSURE_FLOOR) (stat.doubts ??= []).push([stat.ul ?? 0, v]); stat.ul = (stat.ul ?? 0) + 1; if (v >= GARBLED_PEAK) stat.sure = (stat.sure ?? 0) + 1; }
};
const absorb = (to: Stat, from: Stat) => {
  to.sum += from.sum; to.n += from.n;
  if (from.own) to.own = (to.own ?? 0) + from.own;
  if (from.cut) to.cut = true;
  if (from.min !== undefined) to.min = Math.min(to.min ?? 1, from.min);
  if (from.letters) { to.letters = (to.letters ?? 0) + from.letters; to.peak = Math.max(to.peak ?? 0, from.peak ?? 0); to.sure = (to.sure ?? 0) + (from.sure ?? 0); }
  if (from.doubts) for (const [at, v] of from.doubts) (to.doubts ??= []).push([(to.ul ?? 0) + at, v]);
  if (from.ul) to.ul = (to.ul ?? 0) + from.ul;
};
/** `latin`: the reading was made by a recognizer of another script (Japanese, Chinese, Korean) and holds a Latin letter. */
export const scribble = (st: { letters?: number; sure?: number }, latin = false) => (st.letters ?? 0) >= GARBLED_LETTERS && (st.sure ?? 0) < (latin ? GARBLED_SURE : 1);
export const faint = (st: { letters?: number; peak?: number }) => (st.letters ?? 0) >= 1 && (st.peak ?? 1) < GARBLED_FAINT;
const doubtOf = (st: Stat) => st.doubts?.length ? Math.min(...st.doubts.map(([, v]) => v)) : undefined;
/** What a column finally says, for `unsure`: the cells' stats `per`, but not the cells a shape replaced (`kinds`: a bar's guess 'l', dots, a heart, a bracket) or a sideways Latin run took (`latin`), and a cell
 * recovered from a second decoding (`recovered`) with the stats of that decoding. A digit-bearing bar keeps its literal reading, including any letters beside the digit. */
export const settledStat = (per: Stat[], kinds: string[], latin: ReadonlyMap<number, string>, recovered: ReadonlyMap<number, Stat>, digit: ReadonlySet<number>): Stat => {
  const settled: Stat = { sum: 0, n: 0 };
  for (const [i, p] of per.entries()) if ((!kinds[i] || (kinds[i] === "bar" && digit.has(i))) && !latin.has(i)) absorb(settled, recovered.get(i) ?? p);
  return settled;
};
/** `st` of the reading `from` once its text is cut to `to` (`tidied` takes glyphs out): the letters left, and the doubts of the letters left. */
export const trimmed = (st: Stat, from: string, to: string): Stat => {
  const kept = new Map<number, number>(), before = from.split("\n"), after = to.split("\n");
  let oldAt = 0, newAt = 0;
  for (const [i, line] of before.entries()) {
    const letters = [...line.matchAll(/\p{L}/gu)].map(([ch]) => ch), wanted = [...(after[i] ?? "").matchAll(/\p{L}/gu)].map(([ch]) => ch);
    let k = 0;
    for (const [j, ch] of letters.entries()) if (ch === wanted[k]) { kept.set(oldAt + j, newAt++); k++; }
    oldAt += letters.length;
  }
  return { ...st, ul: newAt, doubts: st.doubts?.flatMap(([at, v]) => kept.has(at) ? [[kept.get(at)!, v] as [number, number]] : []) };
};
/**
 * A scribble read smaller or recompressed does not always come out unsure: strokes read as a few Latin letters and digits ("rc9", "yー2", "VC2Y", "u", "12"),
 * sometimes at 0.9. Japanese lettering reads as kana or kanji, so a reading of STRAY_GLYPHS glyphs or fewer with an ASCII letter or digit and no kana or kanji is
 * strokes misread (a sideways Latin run is the exception, see `flagged`). It is `faint` evidence: the pipeline weighs it with the size of the crop. Over 1563 vertical readings of three works it matches 13, 2 of them in large crops.
 */
const STRAY_GLYPHS = 5;
export const stray = (text: string) => latinOnly(text) && [...text.replace(/\s/g, "")].length <= STRAY_GLYPHS;
const HAN_KANA = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u, HAN_KANA_ALL = new RegExp(HAN_KANA, "gu");
/** Digits or Latin letters and no Han or kana: in a Chinese or Japanese crop either real ('R18', a name) or strokes and dots misread. */
export const latinOnly = (text: string) => !HAN_KANA.test(text) && /[A-Za-z0-9]/.test(text);
/** A `latinOnly` line beside lines of Han or kana is left out of the text when its glyphs average under LINE_SURE (its confidence still counts, as it did in every
 * comparison of readings: without it a reading of junk outweighs the right one that lost a line). */
const LINE_SURE = 0.75;
export const junkLine = (line: string, st: Stat) => latinOnly(line) && st.sum < LINE_SURE * st.n;
/**
 * What small furigana kana must read like to count: as an annotation (every band one sure kana), or, rejected as one, as a column of its own: mean RUBY_MEAN and
 * no glyph under RUBY_MIN.
 */
const RUBY_MEAN = 0.8, RUBY_MIN = 0.65;
export const rubySure = (st: Stat) => st.n > 0 && st.sum / st.n >= RUBY_MEAN && (st.min ?? 1) >= RUBY_MIN;
/** A bar cell the recognizer reads as a digit at least this surely is that digit. */
const BAR_DIGIT = 0.7;
/**
 * A sideways Latin run replaces the kana reading of its cells only where that reading averages at most this: the cells of "SICK HACK" read 0.1 to 0.46, real kana
 * the Latin recognizer also reads as letters 0.93 to 1.00, the block letters of the unit test 0.76.
 */
const SIDEWAYS_KANA = 0.6;
/**
 * The faces-only retry of outlined lettering (see cleanRead). CLEAN_TRIGGER: a first reading averaging this or more is kept without trying. CLEAN_FLOOR: the
 * faces' reading must itself be this sure, or an empty first reading is replaced by junk (alt readings of mean 0.05-0.12 outweigh a kept sum of 0). THIN.
 */
const CLEAN_TRIGGER = 0.6, CLEAN_FLOOR = 0.55;
/**
 * Whether a faces-only reading `text` (confidence `s`) replaces the reading that holds `bar` of confidence mass: more mass, at least CLEAN_FLOOR on average, and
 * not `stray` (digits and Latin letters alone in a CJK crop). A held `latinOnly` reading has no mass to beat for faces of ORDER_GLYPHS or more Han or kana that are
 * as sure as it is (`facesRead` passes 0): the recognizer is sure of dots read as digits ("1|4|1." at 0.87 over the caption's faces at 0.95; ",000" at 0.99 keeps). Mass compares two readings of lettering well (the longer, surer one is the complete one); it cannot
 * tell the recognizer's guess at a ring or a bar from lettering, which reads as confidently ('0000' for the rings of a halo, over the real caption the first
 * reading held at 0.3): script agreement does.
 */
export const cleanWins = (s: Stat, text: string, bar: number, held?: { stat: Stat; floor: number }) => {
  const surer = held !== undefined && s.n >= ORDER_GLYPHS && (s.min ?? 0) >= SINGLE_GLYPH_MIN && (held.stat.min ?? 1) < SINGLE_GLYPH_MIN;
  return s.sum > (surer ? held.floor : bar) && s.sum / Math.max(1, s.n) >= CLEAN_FLOOR && !stray(text);
};
/**
 * The rows path reads a crop of Japanese that the vertical path could not (a sign or a caption in a frame, text the column finder gave up on): four letters or more read this unsurely on
 * average are scribble.
 */
const ROWS_UNSURE = 0.54;
export const unsureRows = (st: Stat) => (st.letters ?? 0) >= GARBLED_LETTERS && st.sum / Math.max(1, st.n) < ROWS_UNSURE;
/** The reader takes a pair of opening Spanish marks for two lowercase i's; before a capital (one letter may be misread between them) `ii` is no word's start. A single `i` there is left: in Turkish it is İ. */
const spanishOpen = (text: string) => text.replace(/^ii(?=.?\p{Lu})/u, "¡¡");
/**
 * `v`'s flags from its confidence `st`. Both paths: `garbled` (scribble), and `faint` (any language on the rows path; on the vertical path, and for `stray`,
 * Japanese only). Japanese is `weak` when a glyph is unsure (WEAK); Chinese by the vertical path keeps its reading as it is. A sideways Latin run is read by the
 * Latin recognizer and stays unflagged. The rows path of Japanese is also `garbled` when it is `unsureRows`.
 */
export function flagged(v: OcrResult, st: Stat, lang: Lang, vertical: boolean): OcrResult {
  const japanese = lang === "japanese";
  if (!v.text || st.sideways) return v;
  const doubt = !japanese && doubtOf(st) !== undefined ? { doubt: doubtOf(st)! } : {};
  if (vertical && !japanese) return { ...v, ...doubt };
  return {
    ...v,
    text: spanishOpen(v.text),
    ...doubt,
    ...(japanese && (st.min ?? 1) < WEAK ? { weak: true as const } : {}),
    ...(scribble(st, lang !== "latin" && /[A-Za-z\u00c0-\u024f]/.test(v.text)) || (japanese && !vertical && unsureRows(st)) ? { garbled: true as const } : faint(st) || (japanese && stray(v.text)) ? { faint: true as const } : {}),
  };
}
/**
 * The least number of glyphs that has an order to scramble: a column of a forced column reading holds this many (`columnsWin`), and a sure rows reading is this
 * long (`rowsStand`). A single glyph reads as confidently in any direction, so the columns can only add a glyph to it, never correct an order.
 */
const ORDER_GLYPHS = 2;
/**
 * Whether a forced column reading (`alt`, `text`) replaces the rows reading `own`: columns carry at least the rows' confidence mass, read COLUMNS_MARGIN more
 * confidently on average, and hold at least ORDER_GLYPHS glyphs per column. A heart is read by its shape, never by the recognizer, so it adds no glyph to `alt`:
 * counted here as one sure glyph, else a letter above two hearts is one glyph and loses to the rows' reading of the hearts as "…". Rows against columns cannot be
 * told by confidence alone (each glyph reads as confidently in the wrong order), so all three clauses are needed. Rows (`rows`, their text) that are `scraps`,
 * against columns holding no line of digits or Latin letters alone, are weighed by what they read, not by how surely (dots read as "B" at 0.96, a balloon read as one "w"): the columns win with
 * as many Han and kana or more, at least one, averaging at least CLEAN_FLOOR. A longer Latin line is lettering ('Episode.'): it asks for no such weighing.
 */
const COLUMNS_MARGIN = 0.05;
/**
 * Rows that are scraps: they hold a `stray` line, and no line with an order of its own (ORDER_GLYPHS Han or kana). Dots read as "B" beside one glyph, a balloon of
 * columns read as one "w". Beside a line of real text a short Latin word ('这是一本漫画', 'Alice') is no reason to read the rows as columns.
 */
export const scraps = (rows: string) => {
  const lines = rows.split("\n");
  return lines.some(stray) && lines.every((line) => count(line, HAN_KANA_ALL) < ORDER_GLYPHS);
};
export function columnsWin(own: Stat, alt: Stat, text: string, rows = ""): boolean {
  const hearts = count(text, /♥/g), n = alt.n + hearts, sum = alt.sum + hearts, lines = text.split("\n");
  if (n < ORDER_GLYPHS * lines.length) return false;
  if (scraps(rows) && !lines.some(latinOnly) && count(text, HAN_KANA_ALL) >= Math.max(1, count(rows, HAN_KANA_ALL))) return sum >= CLEAN_FLOOR * n;
  return sum >= own.sum && sum / n >= own.sum / Math.max(1, own.n) + COLUMNS_MARGIN;
}
/**
 * A rows reading of mean at least `ROWS_SURE` with its weakest glyph at least `ROWS_SURE_MIN` stands (see `rowsStand`): when columns set so tight that the
 * detector joined them into rows come out in the wrong order, every glyph still reads as confidently (rows 0.94 mean / 0.9 min, the forced columns 0.995 on the
 * same glyphs).
 */
const ROWS_SURE = 0.93, ROWS_SURE_MIN = 0.5;
/**
 * Whether the rows reading `own` is kept without a forced column reading (`readRows`): it averages above `1 - COLUMNS_MARGIN`, or it is a sure reading
 * (`ROWS_SURE`, `ROWS_SURE_MIN`) of ORDER_GLYPHS or more glyphs. The first half is no cut-off of its own and decides nothing `columnsWin` would not: a column
 * reading averages at most 1 (hearts count as 1), so it can never beat a mean above `1 - COLUMNS_MARGIN` by the margin; the half only saves the forced column read
 * of rows that are plainly right. A single glyph has no order to scramble, so the columns can only add the glyph the rows lost. It is needed beside the first: a
 * mean of 0.93 to 0.95 is one the columns can beat (0.995 on the same glyphs), and ROWS_SURE_MIN keeps a weak glyph (rows 0.94 mean with one glyph at 0.4) from
 * standing.
 */
export function rowsStand(own: Stat): boolean {
  if (!own.n) return false;
  const mean = own.sum / own.n;
  return mean > 1 - COLUMNS_MARGIN || (own.n >= ORDER_GLYPHS && mean >= ROWS_SURE && (own.min ?? 1) >= ROWS_SURE_MIN);
}
type Row = [number, number, number, number][];
const cjk = (lang: Lang) => lang === "japanese" || lang === "chinese";
/**
 * Lettering is ink where a pixel's grey is further than INK from the surface `bg` (`sign`: -1 only darker, 1 only lighter, 0 either). One cut for the heart
 * search, the lean, the polarity and the columns. pixels.ts has its own.
 */
const INK = 60;
const luma = (d: ArrayLike<number>, p: number) => (d[p * 4]! + d[p * 4 + 1]! + d[p * 4 + 2]!) / 3;
const inked = (v: number, bg: number, sign = 0) => (sign ? (v - bg) * sign > INK : Math.abs(v - bg) > INK);
/** A w × h opaque image of the grey `bg`. */
const blank = (w: number, h: number, bg: number): Rgba => {
  const d = new Uint8ClampedArray(w * h * 4).fill(Math.round(bg));
  for (let p = 3; p < d.length; p += 4) d[p] = 255;
  return { d, w, h };
};
/**
 * Slant (radians, the median axis of the line-shaped detector components of a crop, see `detections`) above which a crop is rotated level and detected again
 * (stream chat, phone UI, a tilted caption).
 */
const LEVEL_SLANT = 0.05;
/**
 * The detector scale (a share of the usual one) of both retries: an empty CJK reading (tight columns merge into one blob at the usual scale) and a crop no
 * language reads (`script`). Neither is a cut-off: they run only on a reading that came out empty.
 */
const RETRY_SCALE = 0.5;
/**
 * PP-OCR's own DB post-processing numbers (its defaults `thresh` 0.3, `box_thresh` 0.6, `min_size` 3 and `unclip_ratio` 1.5; the model was trained with them, so
 * they are not tuned here): a detector pixel is text from DET_PROB, a component of them is a text box when its mean probability is at least DET_MEAN and it spans
 * at least DET_MIN_SIZE px each way, and the box grows by area·DET_UNCLIP/perimeter.
 */
const DET_PROB = 0.3, DET_MEAN = 0.6, DET_MIN_SIZE = 3, DET_UNCLIP = 1.5;
/**
 * Which detector components vote on a crop's slant (see `detections`): clearly line-shaped, their long axis at least `elongation` times the short one, and within
 * `angle` radians of level. Both only keep the median off boxes that are not text lines (a square blob has no axis, a vertical bar leans 1.57 rad); continua of
 * whole-pixel boxes.
 */
const SLANT_VOTE = { elongation: 3, angle: 0.5 } as const;

/**
 * Ruby is smaller lettering immediately right of a vertical base, not another dialogue column: at least `minWidth` px and `narrower` of the base's width, starting
 * within `gap` base widths right of it, and within `reach` base widths of its top and bottom.
 */
const RUBY_BESIDE = { minWidth: 5, narrower: 0.55, gap: 0.7, reach: 0.25 } as const;
/**
 * The rows a furigana column's kana occupy, from the first kana's top to the last one's bottom (`rowInk`: its ink per row from `y0`, `g`: its glyph size), or
 * undefined with fewer than two kana (`rubyBands`: one stroke, such as the hatching of a balloon's edge, is no column). A column cut from a block spans the rows
 * of the whole block. No cut-off of its own (RUBY_BESIDE's and the two-kana count of `kana`).
 */
export const kanaSpan = (rowInk: number[], y0: number, g: number): [number, number] | undefined => {
  const bands = rubyBands(rowInk, y0, g);
  return bands.length >= 2 ? [bands[0]![0], bands.at(-1)![1]] : undefined;
};
export function rubyBeside(r: { x1: number; x2: number; y1: number; y2: number }, b: { x1: number; x2: number; y1: number; y2: number }): boolean {
  const rw = r.x2 - r.x1, bw = b.x2 - b.x1;
  return rw >= RUBY_BESIDE.minWidth && rw <= RUBY_BESIDE.narrower * bw && r.x1 >= b.x2 && r.x1 - b.x2 <= RUBY_BESIDE.gap * bw
    && r.y1 >= b.y1 - RUBY_BESIDE.reach * bw && r.y2 <= b.y2 + RUBY_BESIDE.reach * bw;
}

// Standard two-lobe heart curve, sampled once at a few rotations and normalized to each silhouette's tight bounds. GRID: cells a side of the template and of the
// silhouette sampled against it (a resolution, not a cut-off: not tuned).
const GRID = 24;
const heartTemplates = [-0.4, -0.2, 0, 0.2, 0.4].map((angle) => {
  const points = Array.from({ length: 80 }, (_, i) => {
    const t = i * Math.PI / 40, x = 16 * Math.sin(t) ** 3, y = -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t));
    return [x * Math.cos(angle) - y * Math.sin(angle), x * Math.sin(angle) + y * Math.cos(angle)] as const;
  });
  const x1 = Math.min(...points.map((p) => p[0])), x2 = Math.max(...points.map((p) => p[0]));
  const y1 = Math.min(...points.map((p) => p[1])), y2 = Math.max(...points.map((p) => p[1]));
  return Uint8Array.from({ length: GRID * GRID }, (_, p) => {
    const x = x1 + (p % GRID + 0.5) / GRID * (x2 - x1), y = y1 + (Math.floor(p / GRID) + 0.5) / GRID * (y2 - y1);
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[i]!, b = points[j]!;
      if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
    return inside ? 1 : 0;
  });
});

/** Best overlap of a heart silhouette with the templates that counts as a heart. */
const HEART_IOU = 0.78;
/** Recognize a heart silhouette, including outline hearts. The mask is one connected glyph, tightly cropped (the size and aspect gate is heartBoxes' prefilter).
 * Compare normalized silhouettes rather than OCR characters: a heart is otherwise often decoded as small kana. */
export function heartGlyph(mask: Uint8Array, w: number, h: number): boolean {
  // Fill enclosed holes, so filled and outline hearts have the same silhouette.
  const outside = exterior(mask, w, h);
  let best = 0;
  // Upright and modestly tilted hearts share the same shape. A circle lacks the notch and a kana stroke lacks the lobes.
  for (const template of heartTemplates) {
    let intersection = 0, union = 0;
    for (let y = 0; y < GRID; y++) for (let x = 0; x < GRID; x++) {
      const ink = !outside[Math.min(h - 1, Math.floor((y + 0.5) / GRID * h)) * w + Math.min(w - 1, Math.floor((x + 0.5) / GRID * w))];
      if (ink && template[y * GRID + x]) intersection++;
      if (ink || template[y * GRID + x]) union++;
    }
    best = Math.max(best, intersection / union);
  }
  return best >= HEART_IOU;
}

/** A solid heart is opened by this fraction of the glyph size, to cut it loose from strokes it touches (see heartBoxes). */
const HEART_OPEN = 0.12;
/**
 * What a blob must look like to be compared with the heart templates (heartBoxes): at least HEART_MIN px a side, width over height within HEART_ASPECT, and
 * HEART_FILL of its box inked (thin strokes are no heart). Not tuned: the template comparison (HEART_IOU) is the decision; these only keep it off kana strokes.
 */
const HEART_MIN = 7, HEART_ASPECT = [0.65, 1.8] as const, HEART_FILL = 0.15;
/**
 * Where a heart may sit on its line, in glyph sizes (see heartOwner): across the line (a row 0.6, a column 0.45), beyond its ends, and its width. Across, 800 row
 * candidates and 1222 column candidates: continua of heart offsets. Reach and width were not instrumented.
 */
const HEART_ON = { row: 0.6, column: 0.45 }, HEART_REACH = 1.5, HEART_WIDTH = [0.4, 1.8] as const;
/**
 * A heart of the opened mask is one flat tone: at least `share` of its pixels are at least `half` as strong (distance from the surface) as its core (the `core`
 * percentile of its strengths), where a dense kanji's thick junctions (聞) mix the strokes with paler gaps.
 */
const FLAT_HEART = { core: 0.9, half: 0.5, share: 0.8 } as const;
/** Hearts in `img`, as boxes. `size`: the lettering's glyph size (column width, row height), which the opening radius follows. */
export function heartBoxes(img: Rgba, size: number): Row {
  const r = Math.max(2, Math.round(HEART_OPEN * size)); // not tuned: the least opening radius, an erosion by 2 takes strokes under 5 px (a smaller glyph size would give 1)
  // the surface is the commonest grey of the whole crop: the border median (surfaceOf) loses the hearts of 38 readings on ja-fix, where art reaches the crop's edge
  const hist = new Uint32Array(256);
  for (let p = 0; p < img.w * img.h; p++) hist[Math.round(luma(img.d, p))]!++;
  let bg = 0;
  for (let i = 1; i < hist.length; i++) if (hist[i]! > hist[bg]!) bg = i;
  const ink = new Uint8Array(img.w * img.h);
  for (let p = 0; p < ink.length; p++) ink[p] = inked(luma(img.d, p), bg) ? 1 : 0;
  // A solid heart is far thicker than any stroke: eroding then dilating by `r` cuts it loose from strokes it touches
  // (a heart set tight between two kana). Outline hearts are thinner than `r`, so the plain ink is searched as well.
  const morph = (m: Uint8Array, grow: boolean) => {
    const horizontal = new Uint8Array(m.length), out = new Uint8Array(m.length);
    for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) {
      let v = grow ? 0 : 1;
      for (let k = -r; k <= r; k++) { const n = x + k >= 0 && x + k < img.w ? m[y * img.w + x + k]! : 0; v = grow ? v | n : v & n; }
      horizontal[y * img.w + x] = v;
    }
    for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) {
      let v = grow ? 0 : 1;
      for (let k = -r; k <= r; k++) { const n = y + k >= 0 && y + k < img.h ? horizontal[(y + k) * img.w + x]! : 0; v = grow ? v | n : v & n; }
      out[y * img.w + x] = v;
    }
    return out;
  };
  const boxes: Row = [];
  for (const mask0 of [ink, morph(morph(ink, false), true)]) {
    for (const pixels of components(mask0, img.w, img.h, 1).comps) {
      let x1 = img.w, y1 = img.h, x2 = 0, y2 = 0;
      for (const q of pixels) { const x = q % img.w, y = (q - x) / img.w; x1 = Math.min(x1, x); x2 = Math.max(x2, x + 1); y1 = Math.min(y1, y); y2 = Math.max(y2, y + 1); }
      const w = x2 - x1, h = y2 - y1;
      if (w < HEART_MIN || h < HEART_MIN || w / h < HEART_ASPECT[0] || w / h > HEART_ASPECT[1] || pixels.length < HEART_FILL * w * h) continue;
      const glyph = new Uint8Array(w * h);
      for (const q of pixels) { const x = q % img.w, y = (q - x) / img.w; glyph[(y - y1) * w + x - x1] = 1; }
      // the original and the opened mask may both find one solid heart: keep it once
      if (!heartGlyph(glyph, w, h) || boxes.some((b) => Math.min(b[2], x2) > Math.max(b[0], x1) && Math.min(b[3], y2) > Math.max(b[1], y1))) continue;
      // the opened mask also leaves a dense kanji's thick junctions (聞) as a heart-shaped blob: a drawn heart is one flat tone, that
      // blob mixes the strokes with the paler gaps between them (FLAT_HEART). (Plain ink is a whole connected glyph and an outline heart is thin: not tested.)
      if (mask0 !== ink) {
        const c = pixels.map((q) => Math.abs(luma(img.d, q) - bg)).sort((a, b) => a - b);
        if (c.filter((v) => v >= FLAT_HEART.half * c[Math.floor(FLAT_HEART.core * (c.length - 1))]!).length < FLAT_HEART.share * c.length) continue;
      }
      boxes.push([x1, y1, x2, y2]);
    }
  }
  return boxes;
}

/**
 * Hearts belong to a line of lettering. Of `lines` ([x1, y1, x2, y2] of each column, `vertical`, or row), the nearest one whose axis is within HEART_ON glyph
 * sizes of the heart's centre owns it, provided the centre lies no more than HEART_REACH glyph sizes beyond either end of the line (the detector commonly leaves a
 * terminal symbol outside its text box); a decorative heart beside a balloon stays artwork (-1). `sizes`: the glyph size of each line (a column's width, a row's
 * height). In a column the heart must also be about one glyph wide (HEART_WIDTH): without it 15 kana became hearts; a row's height is not a glyph width (it takes
 * in ascenders), the same bound dropped the hearts of three Spanish lines. Columns and rows used two rules (0.45 across, 1.5 beyond the end and 1 before the
 * start; 0.6 across, 1.5 beyond either end); the ends are now the row rule for both (identical readings on the 101 heart pages), but each keeps its own across
 * bound: the row's 0.6 for a column attached a decorative heart at 0.55 of a glyph.
 */
export function heartOwner(b: Row[number], lines: Row, sizes: number[], vertical: boolean): number {
  const a = vertical ? 0 : 1, l = 1 - a, width = b[2] - b[0], mid = (r: Row[number], i: number) => (r[i]! + r[i + 2]!) / 2;
  let best = -1, near = Infinity;
  for (const [i, line] of lines.entries()) {
    const s = sizes[i]!, d = Math.abs(mid(b, a) - mid(line, a));
    if (d <= HEART_ON[vertical ? "column" : "row"] * s && d < near && (!vertical || (width >= HEART_WIDTH[0] * s && width <= HEART_WIDTH[1] * s)) && mid(b, l) >= line[l]! - HEART_REACH * s && mid(b, l) <= line[l + 2]! + HEART_REACH * s) { best = i; near = d; }
  }
  return best;
}
/** The line of letters (`rows`, from the left) a heart `b` belongs to (see `heartOwner`), or -1: each line is carried on to the heart along its own slope, the one
 * through its letters' middles, for a tilted line's box spans the whole slope and its last letter stands higher or lower than what follows it. */
export function letterRow(b: Row[number], rows: Box[][]): number {
  const x = (b[0] + b[2]) / 2, mean = (v: number[]) => v.reduce((a, c) => a + c, 0) / v.length;
  const spans = rows.map((r) => {
    const xs = r.map((s) => (s.x1 + s.x2) / 2), ys = r.map((s) => (s.y1 + s.y2) / 2), mx = mean(xs), my = mean(ys);
    const slope = xs.reduce((a, c, i) => a + (c - mx) * (ys[i]! - my), 0) / xs.reduce((a, c) => a + (c - mx) ** 2, 0) || 0; // 0 / 0: a single letter
    return { y: my + slope * (x - mx), h: mean(r.map((s) => s.y2 - s.y1)), x1: Math.min(...r.map((s) => s.x1)), x2: Math.max(...r.map((s) => s.x2)) };
  });
  return heartOwner(b, spans.map((s): Row[number] => [s.x1, s.y - s.h / 2, s.x2, s.y + s.h / 2]), spans.map((s) => s.h), false);
}
/** A heart's glow is blanked before its row is recognized (a glow reads as a letter): HEART_GLOW, the pad round the heart in heart heights (at least 2 px). */
const HEART_GLOW = 0.2;
/** The faces of outlined lettering (see `outlinedLetters`: light letters in a thick dark outline, or the reverse, over busy art) drawn
 * black on white, the rest of the crop blank; undefined when the crop has no such lettering. */
function outlinedFaces(s: Rgba): Rgba | undefined {
  const faces = outlinedLetters(s.d, s.w, s.h, { x1: 0, y1: 0, x2: s.w, y2: s.h })?.faces;
  if (!faces) return undefined;
  const d = new Uint8ClampedArray(s.w * s.h * 4).fill(255);
  for (let p = 0; p < faces.m.length; p++) {
    if (!faces.m[p]) continue;
    const i = ((faces.y + ((p / faces.w) | 0)) * s.w + faces.x + (p % faces.w)) * 4;
    d[i] = d[i + 1] = d[i + 2] = 0;
  }
  return { d, w: s.w, h: s.h };
}
/**
 * `enclosedFaces` finds no glyphs when what the halo encloses is more than this share of the crop: glyphs are a small part of a crop (a halo caption's faces are
 * 2% to 21% of it), while the paper inside the frame of a sign or the outline of a balloon is most of it.
 */
const MAX_FACES_SHARE = 0.3;
/** The faces of lettering that sits in a halo (dark glyphs in a thick white halo on a dark gradient, the halo itself edged by a thin dark rim): what the halo encloses. The glyph is
 * under INK from the surface, so the polarity test takes the halo for the lettering, and `outlinedLetters` takes the thin rim round the halo for the faces (hollow outlines: the caption
 * reads as one junk glyph or as nothing). The halo is the pixels INK from the surface (lighter, or darker: both tried, the one that encloses more wins); the faces are the pixels it
 * encloses, drawn black on white. Undefined when nothing is enclosed, or more than MAX_FACES_SHARE of the crop. */
export function enclosedFaces(s: Rgba): Rgba | undefined {
  const bg = borderBg((x, y) => luma(s.d, y * s.w + x), 0, 0, s.w, s.h);
  let best: Uint8Array | undefined, area = 0;
  for (const side of [1, -1]) {
    const halo = new Uint8Array(s.w * s.h);
    for (let p = 0; p < halo.length; p++) halo[p] = inked(luma(s.d, p), bg, side) ? 1 : 0;
    const faces = filled(halo, s.w, s.h).map((v, p) => (v && !halo[p] ? 1 : 0)), n = faces.reduce((a, v) => a + v, 0);
    if (n > area) { area = n; best = faces; }
  }
  if (!best || area > MAX_FACES_SHARE * s.w * s.h) return undefined;
  const d = new Uint8ClampedArray(s.w * s.h * 4).fill(255);
  for (let p = 0; p < best.length; p++) if (best[p]) d[p * 4] = d[p * 4 + 1] = d[p * 4 + 2] = 0;
  return { d, w: s.w, h: s.h };
}
/** TILT_MIN: the lean (radians, searched in 0.02 steps) from which it is tried at all. TILT_GAIN: the projection must be spikier than upright by this much. */
const TILT_MIN = 0.1, TILT_GAIN = 1.02;
/** How sharply the ink inside `boxes` falls into lines at a lean of `a` radians: the sum of squares of its projection across columns (`down`) or rows, largest (blank gaps deepest) when taken square to them. */
function sharpness(img: Rgba, boxes: Row, down: boolean): (a: number) => number {
  const lum: number[] = [], at: number[] = [], seen = new Uint8Array(img.w * img.h);
  for (const b of boxes) for (let y = Math.max(0, Math.floor(b[1])); y < Math.min(img.h, Math.ceil(b[3])); y++) for (let x = Math.max(0, Math.floor(b[0])); x < Math.min(img.w, Math.ceil(b[2])); x++) {
    const p = y * img.w + x;
    if (!seen[p]) { seen[p] = 1; at.push(x, y); lum.push(luma(img.d, p)); }
  }
  // the surface is the median grey of the boxed pixels (the border median of surfaceOf changed 22 readings, mostly for the worse: the boxes are the text's own area)
  const bg = median([...lum]), xs: number[] = [], ys: number[] = [];
  for (const [i, v] of lum.entries()) if (inked(v, bg)) { xs.push(at[2 * i]!); ys.push(at[2 * i + 1]!); }
  return (a) => {
    const c = Math.cos(a), s = Math.sin(a), bins = new Float64Array(2 * (img.w + img.h) + 2);
    for (let i = 0; i < xs.length; i++) bins[Math.round((down ? xs[i]! * c + ys[i]! * s : ys[i]! * c - xs[i]! * s) + img.w + img.h)]!++;
    return bins.reduce((t, v) => t + v * v, 0);
  };
}
/** How far the text's columns lean from vertical (radians, the angle `level` takes to stand them upright): 0 unless the lean is
 * clear (≥ TILT_MIN and the ink's projection across the columns measurably spikier, by TILT_GAIN, than for upright columns, see `sharpness`).
 * A candidate only: whether the lean is real is decided by reading the crop both ways. */
function columnTilt(img: Rgba, boxes: Row): number {
  const score = sharpness(img, boxes, true), upright = score(0);
  let best = 0, top = upright;
  for (let k = -20; k <= 20; k++) { const v = score(k * 0.02); if (v > top) { top = v; best = k * 0.02; } } // not tuned: the lean search grid, 41 steps of 0.02 rad (see TILT_MIN)
  return Math.abs(best) >= TILT_MIN && top > TILT_GAIN * upright ? best : 0;
}
/** The pixels a detector box covers in a w × h crop, [x1, y1, x2, y2] with x2 >= x1 and y2 >= y1: the detector's map is a multiple of 32 px, so a box in its last sliver can lie
 * beyond the crop's edge, where it covers nothing (empty, never a negative size). */
export function pixelBox(u: Row[number], w: number, h: number): Row[number] {
  const x1 = Math.min(w, Math.max(0, Math.floor(u[0]))), y1 = Math.min(h, Math.max(0, Math.floor(u[1])));
  return [x1, y1, Math.max(x1, Math.min(w, Math.ceil(u[2]))), Math.max(y1, Math.min(h, Math.ceil(u[3])))];
}
type Block = { u: Row[number]; m: Row };
const boxW = (b: Row[number]) => b[2] - b[0], boxH = (b: Row[number]) => b[3] - b[1];
/**
 * Detector boxes that stack up form a block when they overlap across by more than `across` of the narrower and lie closer than `gap` of the smallest of their
 * sizes. A block is a vertical block from `tall`. `flat`: a box at least this many times wider than high is a line of text; a block of which over half the boxes
 * are flat is stacked lines, not columns.
 */
const BLOCK = { across: 0.5, gap: 0.8, tall: 1.6, flat: 3 } as const;
const flatBlock = (k: Block) => k.m.filter((b) => boxW(b) >= BLOCK.flat * boxH(b)).length > k.m.length / 2; // not tuned: over half the boxes (a majority)
/** Detector boxes that stack up (a column split in two, or one box per glyph or per row of a few columns) form a block; undefined when the
 * blocks aren't mostly tall (vertical text): the rows path reads the crop. `force`: the boxes' shapes didn't say vertical, but the crop may
 * be set so tight that the detector joined its columns into row-like boxes: the whole detected area is one block, the ink alone decides. */
export function blocksOf(boxes: Row, force: boolean): Block[] | undefined {
  const all: Row[number] = [Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])), Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3]))];
  const blocks: Block[] = force ? [{ u: all, m: [all] }] : boxes.map((b) => ({ u: [...b] as Row[number], m: [b] }));
  for (let merged = true; merged; ) {
    merged = false;
    for (let i = 0; i < blocks.length && !merged; i++) for (let j = i + 1; j < blocks.length && !merged; j++) {
      const a = blocks[i]!, c = blocks[j]!;
      const ox = Math.min(a.u[2], c.u[2]) - Math.max(a.u[0], c.u[0]), gy = Math.max(a.u[1], c.u[1]) - Math.min(a.u[3], c.u[3]);
      if (ox > BLOCK.across * Math.min(boxW(a.u), boxW(c.u)) && gy < BLOCK.gap * Math.min(boxH(a.u), boxH(c.u), boxW(a.u), boxW(c.u))) {
        [a.u[0], a.u[1], a.u[2], a.u[3]] = [Math.min(a.u[0], c.u[0]), Math.min(a.u[1], c.u[1]), Math.max(a.u[2], c.u[2]), Math.max(a.u[3], c.u[3])];
        a.m.push(...c.m); blocks.splice(j, 1); merged = true;
      }
    }
  }
  const area = (k: Block) => boxW(k.u) * boxH(k.u), tall = blocks.filter((k) => boxH(k.u) >= BLOCK.tall * boxW(k.u) && !flatBlock(k));
  return !force && (!tall.length || tall.reduce((s, k) => s + area(k), 0) <= blocks.reduce((s, k) => s + area(k), 0) / 2) ? undefined : blocks; // not tuned: the tall blocks hold at most half the area (a majority)
}
/**
 * A JPEG-compressed thin stroke can have 1 px gaps, so ink within GAP_PX px of ink is one stroke (the border flood of a block, the neighbour test of the polarity
 * wrap). MIN_INK: a pixel row or column holds lettering from this many ink pixels (a lone pixel is noise). Whole pixels, no measured margin; the border flood is
 * tested by deleting it below.
 */
const GAP_PX = 2, MIN_INK = 2;
/** Polarity: the side whose edge the other side wraps more, by more than this share of the edge, is the ink (else the stronger side). */
const POLARITY_MARGIN = 0.2;
/** A dip of the x-projection splits two touching columns when it is under `depth` of the lower peak and neither peak is under `balance` of the other. */
const VALLEY = { depth: 0.04, balance: 0.2 } as const;
/** The surface level of a rectangle: the median grey of its border (the lettering is the minority, and the blocks and lines carry a margin of blank surface). `sides` false: the top and
 * bottom rows only, for a line of text whose left and right ends may be art (adding them flipped the surface of a row whose sides are black). */
export const borderBg = (grey: (x: number, y: number) => number, x1: number, y1: number, x2: number, y2: number, sides = true) => {
  const edge: number[] = [];
  for (let x = x1; x < x2; x++) edge.push(grey(x, y1), grey(x, y2 - 1));
  if (sides) for (let y = y1; y < y2; y++) edge.push(grey(x1, y), grey(x2 - 1, y));
  return median(edge);
};
/** Where a block's lettering is: the surface level `bg` (median of the block's border) and `sign`, the side of it the lettering is on
 * (-1 darker, 1 lighter, 0 either). Black lettering with a thick white halo on grey (narration boxes, free text over art) has both sides
 * far from the surface; the halo merged the glyphs of a column (no blank rows to fit the pitch on) and read as garbage, so one side alone is
 * the ink. It is the side the other one wraps (its edge is next to the other side's ink), not the stronger side: black text with a white
 * outline on dark art has the brighter outline, and reading that as ink gave garbage. Without a clear difference the stronger side stays. */
export function surfaceOf(grey: (x: number, y: number) => number, x1: number, y1: number, x2: number, y2: number): { bg: number; sign: number } {
  const bg = borderBg(grey, x1, y1, x2, y2);
  let dark = 0, light = 0;
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) { const v = grey(x, y) - bg; dark = Math.max(dark, -v); light = Math.max(light, v); }
  const wrapped = (s: number) => {
    const on = (x: number, y: number) => x >= x1 && x < x2 && y >= y1 && y < y2 && inked(grey(x, y), bg, s);
    let edge = 0, wrappedEdge = 0;
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) {
      if (!on(x, y) || (on(x - 1, y) && on(x + 1, y) && on(x, y - 1) && on(x, y + 1))) continue;
      edge++;
      let touches = false;
      for (let dy = -GAP_PX; dy <= GAP_PX && !touches; dy++) for (let dx = -GAP_PX; dx <= GAP_PX; dx++) if (x + dx >= x1 && x + dx < x2 && y + dy >= y1 && y + dy < y2 && inked(grey(x + dx, y + dy), bg, -s)) { touches = true; break; }
      if (touches) wrappedEdge++;
    }
    return edge ? wrappedEdge / edge : 0;
  };
  let sign = 0;
  if (dark > INK && light > INK) {
    const d = wrapped(-1), l = wrapped(1);
    sign = Math.abs(d - l) > POLARITY_MARGIN ? (d > l ? -1 : 1) : dark >= light ? -1 : 1;
  }
  return { bg, sign };
}
/**
 * The x-projection of a block (`proj`: ink per column, the block starting at x = `x0`) cut into runs at blank columns (< 2 ink), then each run at its valleys:
 * neighbouring columns set 1–2 px apart leave only a dip, which would merge them into one wide run (and a third column then reads as a sliver). A dip splits only
 * if it is nearly blank next to *both* sides' own peak, and neither side is a thin fringe of the other (the parts of a left-right glyph such as 啊 dip to a few ink
 * pixels, not to none). A single blank column splits too when what lies right of it is furigana-shaped (`RUBY_BESIDE`: at least minWidth px and `narrower` of the
 * width of what lies left of it): a ruby column of a few kana peaks at 20 ink pixels, so one stray pixel in its gap is over VALLEY.depth of it, and merged into
 * its base column it was neither a ruby nor a column. `valleys` false: the runs at blank columns alone (see `SQUARE`).
 */
export function columnRuns(proj: number[], x0: number, valleys = true): [number, number][] {
  const valley = (a: number, b: number): [number, number][] => {
    let v = -1;
    for (let x = a + 1; x < b - 1; x++) if (v < 0 || proj[x]! < proj[v]!) v = x;
    if (v < 0) return [[a, b]];
    const lo = Math.max(...proj.slice(a, v)), hi = Math.max(...proj.slice(v + 1, b)), side = Math.min(lo, hi);
    const deep = proj[v]! <= VALLEY.depth * side, ruby = proj[v]! < MIN_INK && b - v - 1 >= RUBY_BESIDE.minWidth && b - v - 1 <= RUBY_BESIDE.narrower * (v - a);
    return valleys && (deep || ruby) && side >= VALLEY.balance * Math.max(lo, hi) ? [...valley(a, v), ...valley(v + 1, b)] : [[a, b]];
  };
  const runs: [number, number][] = [];
  for (let x = 0, start = -1, end = 0, zero = 0; x <= proj.length; x++) {
    if ((proj[x] ?? 0) >= MIN_INK) { if (start < 0) start = x; end = x + 1; zero = 0; }
    else if (start >= 0 && (x === proj.length || ++zero >= MIN_INK)) {
      for (let [a, b] of valley(start, end)) {
        while (a < b && proj[a]! < MIN_INK) a++;
        while (b > a && proj[b - 1]! < MIN_INK) b--;
        if (b > a) runs.push([x0 + a, x0 + b]);
      }
      start = -1;
    }
  }
  return runs;
}
/**
 * Which narrow runs are columns. `NARROW`: a run of the x-projection is a column from this share of the glyph width `g` of its block, and a polarity-filtered
 * column is kept from this share of the widest. `LEAKED`: a sliver over this share of another column's width is that column's leaked ink, not furigana. `CORE`:
 * the share of a block's short side its inflated box is trimmed by on each side: ink inside another block's trimmed box is that block's lettering, never border
 * art.
 */
const NARROW = 0.5, LEAKED = 0.5, CORE = 0.25;
/**
 * The glyph pitch down a column (line spacing can exceed the glyph width) is searched from `from` to `to` glyph widths; the smallest pitch whose ink score is
 * within `tol` of the best wins (twice the pitch hits a subset of the same blank rows); the grid of cells may start up to `phase` pitches before the first ink; a
 * trailing partial cell counts from `tail` of a pitch.
 */
const PITCH = { from: 0.7, to: 1.8, tol: 0.15, phase: 0.6, tail: 0.2, boundaries: 2 } as const;
/**
 * A column is as wide as its glyph pitch is tall, give or take line spacing: the glyph width `cw` is read off the ink runs of the x-projection, so a left-right
 * glyph whose halves leave a blank dip (口|古 of 咕, 1 px apart) comes out as two columns of half a glyph each, and the pitch (found from the blank rows between
 * glyphs) is then far over `cw`. When a dip cut a run (`columnRuns`) and the pitch is over SQUARE times the glyph width, the dips are not read: the block is cut
 * at blank columns only, and the halves are one column.
 */
const SQUARE = 1.3;
/** A cell is `w` glyph widths wide by `h` pitches tall (room for a glyph that overhangs its column or its grid), and the cells of a column are read side by side `gap` pitches apart
 * (CTC merges glyphs that touch). Layout geometry, not a decision between readings: untuned; the retries of LOST read the same cells at other gaps. */
const CELL = { w: 1.2, h: 1.1, gap: 0.35 } as const;
/** `own`: the columns of BIG_COLUMN are read on their own size and pitch; `found`: the pass saw such a column (so a second pass with `own` is worth its time). */
type Grid = { own: boolean; found: boolean };
/**
 * A column of lettering at least this many times the glyph width of the median of the other columns (with two or more others) is read a second time on its own
 * size and pitch (`vertical`). It decides only whether the second reading is made: which reading stands is decided by confidence (mass and mean), so a wrong cut
 * costs time, not readings. THIN.
 */
const BIG_COLUMN = 2;
/**
 * The thickness of a thin stroke over the glyph width: a bar (the prolonged-sound mark in a cell), a free-standing dash and a glyph too thin to be a small kana
 * (`baselineDrop`: a stroke, a dot) share it (one decision, three places). THIN.
 */
const THIN = 0.3;
/**
 * A bar (ー, or the Chinese dash) in a cell is an unbroken stroke at most `thin` glyph widths wide, at least `tall` pitches tall and with `fill` of its box inked;
 * dots (…) are specks at most `thin` wide, at least `tall` tall, whose longest unbroken run is at most `run` pitches.
 */
const BAR = { thin: THIN, tall: 0.5, fill: 0.4 } as const, DOTS = { thin: 0.45, run: 0.3 } as const;
/**
 * A tilde ～ drawn down a vertical column is a thin wave as tall as a cell, which the recognizer (trained on horizontal text, where S is the nearest glyph) reads
 * as a Latin S, "あSSSSS♥♥". A cell read as S (or s) whose ink is shaped like a bar or dots (at most `DOTS.thin` glyph widths wide, at least `BAR.tall` pitches
 * tall: the cut-offs above, no new ones) is that tilde, written 〜 like the ones the recognizer does read. A Latin letter is never so narrow and tall. Japanese
 * only, as the other cell shapes.
 */
export const waveCell = (read: string, size: [number, number], cw: number, pitch: number) => /^[Ss]$/.test(read) && size[0] <= DOTS.thin * cw && size[1] >= BAR.tall * pitch;
/**
 * Small kana (ぁぃぅぇぉっゃゅょ, ッ…) are at most `SMALL_KANA` of the em wide and tall. In a vertical column they float high in their cell (upper right of the em square);
 * the recognizer was trained on horizontal lines, where they sit on the baseline, and reads a small ぇ floating mid-cell as 元, a っ as 可, a の as 刀, a ぇ as 光. Kanji
 * fill their cell in vertical text, so a cell of this size read as a kanji (`kanjiRead`: Japanese only, no small kana on a Chinese page) is suspect, and only such
 * a cell is read again: with its glyph set down until its ink ends where an em square's bottom edge is (`baselineDrop`: the rows to move it, 0 when it is not
 * small; `bottom`: its last ink row in the cell, `cellH`: the cell's height, `cw`: the em). The second reading replaces the first only where it differs, has as
 * many characters and a surer weakest one. THIN.
 */
const SMALL_KANA = 0.8;
export function baselineDrop(bw: number, bh: number, bottom: number, cellH: number, cw: number): number {
  return bw >= THIN * cw && bh >= THIN * cw && bw <= SMALL_KANA * cw && bh <= SMALL_KANA * cw ? Math.max(0, cellH - ((cellH - cw) >> 1) - 1 - bottom) : 0;
}
/** What a cell's ink looks like end to end: `spans` holds, for each row of its box, where the row's ink starts and ends and how many pixels it holds (undefined for a blank row), `bw` the box's width.
 * `top` and `bottom`: the ink of the first and the last third of the rows, as [its width, its middle], both as a share of `bw` (middle 0 at the left, 1 at the right), undefined where a third holds none.
 * `bars`: the runs of rows holding BRACKET.bar of `bw` in ink, the strokes that cross the cell. */
export type Thirds = { top?: [number, number]; bottom?: [number, number]; bars: number };
export function thirds(spans: ([number, number, number] | undefined)[], bw: number): Thirds {
  const t = Math.max(1, Math.ceil(spans.length / 3)), part = (rows: ([number, number, number] | undefined)[]): [number, number] | undefined => {
    const ink = rows.filter((s): s is [number, number, number] => !!s);
    if (!ink.length) return undefined;
    const l = Math.min(...ink.map((s) => s[0])), r = Math.max(...ink.map((s) => s[1]));
    return [(r - l + 1) / bw, (l + r + 1) / 2 / bw];
  };
  let bars = 0;
  for (const [i, s] of spans.entries()) if (s && s[2] >= BRACKET.bar * bw && !(spans[i - 1] && spans[i - 1]![2] >= BRACKET.bar * bw)) bars++;
  return { top: part(spans.slice(0, t)), bottom: part(spans.slice(-t)), bars };
}
/**
 * Vertical text sets its brackets turned a quarter: 〈 〉 as ∧ ∨ (an apex in the middle of one third, the two arms across the other) and 「 」 as ㄱ ㄴ (a bar across
 * one third, a leg at the end of the other: at the right under a bar on top, at the left over a bar below), 『 』 the same with two bars. The recognizer reads such
 * a flat, cell-wide glyph as 入, 一, - or nothing, but it reads ヘ, へ, ハ, で and the like, which have these shapes, surely: the shape decides a cell the recognizer is
 * not sure of (`sure`: its weakest glyph under it, or none). A bracket is wider than a small kana (SMALL_KANA of the em) and at most `flat` as tall as wide;
 * `narrow`: the narrow third is at most this share of the wide one; `span`: the wide third is at least this share of the box; `centre`: how far from the middle
 * (share of the box) the apex and the arms lie; `end`: how near an end of the bar the leg lies; `bar`: share of the box's width a row's ink must hold to be a
 * bar's. The 705-page census finds a useful paired-shape confidence plateau at 0.85 (was 0.5). THIN.
 */
const BRACKET = { sure: 0.85, flat: 0.85, narrow: 0.5, span: 0.8, centre: 0.12, end: 0.3, bar: 0.6 } as const; // sure, flat, narrow: cut-offs (above); span, centre, end, bar: not tuned, shape geometry
export function bracketOf(s: Thirds, bw: number, bh: number, cw: number): string | undefined {
  if (!s.top || !s.bottom || bw <= SMALL_KANA * cw || bh > BRACKET.flat * bw) return undefined;
  const [wt, ct] = s.top, [wb, cb] = s.bottom, middle = (c: number) => Math.abs(c - 0.5) <= BRACKET.centre, narrowTop = wt <= BRACKET.narrow * wb && wb >= BRACKET.span, narrowBottom = wb <= BRACKET.narrow * wt && wt >= BRACKET.span;
  if (middle(ct) && middle(cb)) return narrowTop ? "〈" : narrowBottom ? "〉" : undefined;
  if (narrowBottom && cb >= 1 - BRACKET.end) return s.bars > 1 ? "『" : "「";
  if (narrowTop && ct <= BRACKET.end) return s.bars > 1 ? "』" : "」";
  return undefined;
}
/** Whether the recognizer's weakest glyph in a cell (`min`, undefined when it read none) is too unsure to rule out a bracket (BRACKET.sure). */
export const unsureCell = (min: number | undefined) => min === undefined || min < BRACKET.sure;
/** The bracket glyphs `bracketOf` names. An opening one (〈 「 『) never ends a column and a closing one never starts it: whether `glyph` may stand in cell `i` of `n` (a line cannot break there). */
const BRACKETS = "〈〉「」『』"; // not tuned: the glyphs bracketOf names
export const bracketFits = (glyph: string, i: number, n: number) => ("〈「『".includes(glyph) ? i < n - 1 : i > 0);
/**
 * Whether each bracket of `seq` (the brackets of a reading, in reading order) has its partner: an opening one a later closing one of its kind, a closing one an
 * earlier opening one, each partner serving one. A bracket drawn from a cell's shape (a cell the recognizer was unsure of) stands only paired: alone it is mostly
 * art or a kana's stroke read as one.
 */
export function pairedBrackets(seq: string[]): boolean[] {
  const paired = seq.map(() => false), open = new Map<string, number[]>();
  for (const [k, ch] of seq.entries()) {
    const kind = BRACKET_KINDS.find((p) => p.includes(ch));
    if (!kind) continue;
    if (ch === kind[0]) open.set(kind, [...(open.get(kind) ?? []), k]);
    else { const j = open.get(kind)?.pop(); if (j !== undefined) paired[j] = paired[k] = true; }
  }
  return paired;
}
const BRACKET_KINDS = ["〈〉", "「」", "『』"]; // not tuned: the three opening / closing pairs
type Seen = { order: number; i: number; ch: string; shaped: boolean };
/** Whether a cell's reading holds a kanji and the language is Japanese: the case where a small-kana-sized cell is suspect (no small kana on a Chinese page; a small cell read as kana is left alone). */
export const kanjiRead = (text: string, lang: Lang) => lang === "japanese" && /\p{Script=Han}/u.test(text);
/**
 * CTC drops a glyph now and then, depending on the exact strip width: a cell with ink from `ink` of the glyph area (cw x pitch) and no character is read again
 * with the cells set these `gaps` (pitches) apart, in turn, until it reads.
 */
const LOST = { ink: 0.08, gaps: [0.5, 0.65, 0.2] } as const;
/**
 * Whether a column's box ended inside its first or last glyph and the border flood took the rest: the first or last cell holds ink (its own, `inks`, plus what the
 * flood took, `taken`) of at least `ink` px and read nothing (the cell grid, fitted to the ink, may stand a cell off, leaving the first one empty), or the flood
 * took at least `ink` px past the grid's first or last cell. A cell in the middle of a column is no cut. `kinds`: a cell read by its shape (bar, dots, heart) is
 * read. Reuses LOST.ink, no cut-off of its own: it decides only whether the column is detected again at the coarser scale (a pass over the crop), never a reading,
 * which stands on `extended` alone. The three looked at that add none were a balloon's outline crossing the column's end and a ～ the recognizer never reads. The
 * amount of ink past the grid does not tell the two apart. A flooded thin long stroke asks for none (see `floodedInk`).
 */
export const unread = (cell: string[], inks: number[], taken: number[], kinds: string[], ink: number, ends: [number, number] = [0, 0]): boolean =>
  ends.some((k) => k >= ink) || [0, cell.length - 1].some((i) => i >= 0 && !cell[i] && !kinds[i] && inks[i]! + taken[i]! >= ink);
/**
 * The ink the border flood took from the stretch of a column past its grid's end, `rows` by row (`n` ink px, `x1`..`x2` their extent), as `unread` counts it: all
 * of it, except a thin long stroke (under `thin` px wide, at least `long` rows from its first ink row to its last: a dash or line hanging off the column, which
 * `trailingDash` is there for; read again at the coarser scale it came out as two or more ー glyphs). A ！ is thin too, but a glyph long.
 */
export const floodedInk = (rows: { n: number; x1: number; x2: number }[], thin: number, long: number): number => {
  const ink = rows.filter((r) => r.n), k = ink.reduce((s, r) => s + r.n, 0);
  const width = Math.max(...ink.map((r) => r.x2)) - Math.min(...ink.map((r) => r.x1)) + 1, length = rows.indexOf(ink.at(-1)!) - rows.indexOf(ink[0]!) + 1;
  return ink.length && width < thin && length >= long ? 0 : k;
};
/** A glyph no cut glyph is read as in a CJK line: a Latin letter, a digit or a modifier symbol (ü, 1, 8, a backtick). */
const STRAY = /[\p{Script=Latin}\p{N}\p{Sk}]/gu; // not tuned: a character class, not a threshold; all 5 cases on validation pages (none on ja-fix)
/** A mark a cut ring or hook reads twice: a full stop, a comma. The doubled `。` of a ring read as two (ja-b2 p9 ごめん。 -> ごめん。。) is junk; …, ！ and ー repeat for real (3 of the 48 added a second … after a …). */
const ONCE = /[。、，]/; // not tuned: a character class; one case (ja-b2 p9, a validation page)
/** The second reading `b` of a crop with the junk it added to the first, `a`, taken out: the stray glyphs (`STRAY`) and a `ONCE` mark repeated right after the same one (`extended` then decides on what is left: a reading whose
 * additions were all junk is the first reading again). Lines are cleaned only past the length of the line of `a`: the glyphs that were read before are left as they are. */
export const tidied = (a: string, b: string): string => {
  const x = a.split("\n"), y = b.split("\n");
  if (x.length !== y.length) return b;
  return y.map((l, i) => {
    if (l === x[i] || l.length <= x[i]!.length) return l;
    const head = l.slice(0, x[i]!.length), last = head.slice(-1), tail = l.slice(head.length).replace(STRAY, "");
    return head + (ONCE.test(last) ? tail.replace(new RegExp(`^${last}+`), "") : tail);
  }).join("\n");
};
/**
 * Whether a second reading `b` of a crop only extends the first, `a`: the same lines, each unchanged or with glyphs added at its end (the glyph the box cut),
 * nothing read differently, except the glyph in front of the addition: it sits next to the cut, read without the right context its neighbour gives it, so the
 * second reading may read it differently when it keeps every glyph before it and a line has one at least. A bracket the second reading has at a line's start (see
 * BRACKET: a box that cut the column's end also stops short of the first glyph's shape, ゲリライベント with its 『サプライズ』 beside it) is no difference. Structural, no
 * cut-off: a reading's confidence cannot tell a cut glyph from a scribble. The readings that only add glyphs to a reading of ink. `tidied` takes the junk out of
 * the additions first (the 8 goes).
 */
export const extended = (a: string, b: string): boolean => {
  const x = a.split("\n"), y = b.split("\n"), bare = (l: string, t: string) => (BRACKETS.includes(t[0] ?? "-") && !l.startsWith(t[0]!) ? t.slice(1) : t);
  return x.length === y.length && a !== b && x.every((l, i) => { const t = bare(l, y[i]!); return t === l || (t.length > l.length && (t.startsWith(l) || (l.length > 1 && t.startsWith(l.slice(0, -1))))); });
};
/**
 * Latin set sideways in a column (a band name) is turned and read by the Latin recognizer; its letters must read `sure` or better and a run needs `letters` real
 * letters. A letter more than `gap` glyph widths from the last one starts a new run.
 */
const SIDEWAYS = { sure: 0.9, gap: 1.5, letters: 3 } as const;
/**
 * The ink rows of a ruby column merge into glyph bands when the gap is at most `merge` of the ruby's glyph width; a ruby that overlaps a sideways Latin run by
 * `latin` of its span is that run's furigana (1 page, 1 case: kept for it; no reading is added). A band from `min` to `max` glyph widths is one glyph: touching or
 * ambiguous groups stay unannotated.
 */
const RUBY_BAND = { merge: 0.25, min: 0.35, max: 1.6, latin: 0.5 } as const;
/** The glyph bands of a ruby column of glyph width `g`: runs of the rows holding at least MIN_INK ink pixels (`rowInk[i]` for row `y0 + i`), runs at most RUBY_BAND.merge of `g` apart
 * joined (a kana of several strokes is one band), as [y1, y2). */
export function rubyBands(rowInk: number[], y0: number, g: number): [number, number][] {
  const bands: [number, number][] = [];
  for (const [i, ink] of rowInk.entries()) {
    if (ink < MIN_INK) continue;
    const y = y0 + i, last = bands.at(-1);
    if (last && y - last[1] <= RUBY_BAND.merge * g) last[1] = y + 1; else bands.push([y, y + 1]);
  }
  return bands;
}
/** Whether every band of a ruby column (glyph width `g`) is one glyph, RUBY_BAND.min to RUBY_BAND.max glyph widths tall: a speck is no kana and a very tall band is touching or ambiguous
 * glyphs (left unannotated), and its strip would be allocated (7 MB at 1000 px for a ruby 8 px wide). */
export const rubyGlyphs = (bands: [number, number][], g: number) => bands.length > 0 && bands.every(([a, b]) => b - a >= RUBY_BAND.min * g && b - a <= RUBY_BAND.max * g);
/** Whether a ruby candidate's ink rows (`rows`: ink per row from `y0`, glyph width `g`) are specks: under RUBY_FILL of the rows from its first inked to its last lie in glyph bands (see RUBY_FILL). */
export const speckColumn = (rows: number[], y0: number, g: number): boolean => {
  const first = rows.findIndex((n) => n > 0), last = rows.findLastIndex((n) => n > 0);
  return rubyBands(rows, y0, g).reduce((t, [a, b]) => t + b - a, 0) < RUBY_FILL * Math.max(1, last - first + 1);
};
export type RubyRun = { box: Box; bands: [number, number][]; g: number; bg: number };
/** Furigana over horizontal lettering is the turned case of `rubyBeside` (a column's furigana lies to its right, a row's above it): the ink of the detector row `s` as the ruby of the row `base` below it, or undefined when `s` has
 * no ink or `rubyBeside` of the two rows' ink boxes turned a quarter says it is not (the detector's boxes carry a margin that grows a small row more than a large one and overlap each other: they are no measure of the glyphs). The rows' ink is
 * told apart at the longest run of the least inked rows where the two boxes overlap (the blank between two lines of lettering; at the middle of the gap when they do not overlap). The run: its ink box, its glyph bands along the row
 * (`rubyBands`), `g` the ink's height and `bg` the surface. */
export function rubyRow(img: Rgba, s: Row[number], base: Row[number]): RubyRun | undefined {
  const [x1, y1, x2, y2] = pixelBox(s, img.w, img.h), [bx1, by1, bx2, by2] = pixelBox(base, img.w, img.h), grey = (x: number, y: number) => luma(img.d, y * img.w + x), { bg, sign } = surfaceOf(grey, x1, y1, x2, y2);
  const inkIn = (a: number, b: number, y: number) => { let n = 0; for (let x = a; x < b; x++) if (inked(grey(x, y), bg, sign)) n++; return n; };
  // the split: the first row of the base's ink
  const lo = Math.max(y1, by1), hi = Math.min(y2, by2);
  let split = (y2 + by1) >> 1;
  if (hi > lo) {
    const ink = Array.from({ length: hi - lo }, (_, i) => inkIn(Math.min(x1, bx1), Math.max(x2, bx2), lo + i)), least = Math.min(...ink);
    let best = 0, at = lo;
    for (let i = 0, run = 0; i < ink.length; i++) { run = ink[i] === least ? run + 1 : 0; if (run > best) { best = run; at = lo + i - run + 1; } }
    split = at + (best >> 1);
  }
  const rowInk: number[] = [];
  for (let y = y1; y < Math.min(y2, split); y++) rowInk.push(inkIn(x1, x2, y));
  const first = rowInk.findIndex((n) => n >= MIN_INK), last = rowInk.findLastIndex((n) => n >= MIN_INK);
  if (first < 0) return undefined;
  const colInk: number[] = [];
  for (let x = x1; x < x2; x++) { let n = 0; for (let y = y1 + first; y <= y1 + last; y++) if (inked(grey(x, y), bg, sign)) n++; colInk.push(n); }
  const g = last - first + 1, bands = rubyBands(colInk, x1, g), box: Box = { x1: bands[0]?.[0] ?? x1, y1: y1 + first, x2: bands.at(-1)?.[1] ?? x2, y2: y1 + last + 1 };
  const body: Box = { x1: bx2, y1: by2, x2: bx1, y2: split };
  for (let y = Math.max(by1, split); y < by2; y++) {
    if (inkIn(bx1, bx2, y) < MIN_INK) continue;
    let a = bx2, b = bx1;
    for (let x = bx1; x < bx2; x++) if (inked(grey(x, y), bg, sign)) { a = Math.min(a, x); b = Math.max(b, x + 1); }
    body.x1 = Math.min(body.x1, a); body.x2 = Math.max(body.x2, b); body.y1 = Math.min(body.y1, y); body.y2 = Math.max(body.y2, y + 1);
  }
  const turned = (b: Box): Box => ({ x1: -b.y2, x2: -b.y1, y1: b.x1, y2: b.x2 });
  return body.y1 < by2 && rubyBeside(turned(box), turned(body)) ? { box, bands, g, bg } : undefined;
}
/**
 * A dash ― ending the text is `min` to `max` glyph widths long, with `fill` of its box inked and at least `thick` px thick; the search windows are `side` glyph
 * widths either side of the column, `level` and `under` (pitches) along it, `centred`: the centre within that of the column, `spacing`: the column spacing when
 * there is one column. Windows, not decisions between readings: untuned.
 */
const DASH = { min: 1.3, max: 3.5, fill: 0.8, thick: 2, side: 0.6, level: 0.5, under: 1.1, centred: 0.3, spacing: 1.4 } as const;
type Letter = [string, number, number];
type Run = [Letter, ...Letter[]];
/**
 * The runs of Latin letters in the reading `items` ([character, position across the strip 0 to 1, probability]) of a column stood on its side (`len` px long,
 * `cw0` px wide): letters the recognizer is sure of (SIDEWAYS.sure) in a row, spaces inside the row allowed, and a letter more than SIDEWAYS.gap glyph widths from
 * the last one starts a new run (isolated guesses far apart along a column are not a word, and a run would blank every cell between them, real kana included). A
 * run needs SIDEWAYS.letters real letters (not counting plain strokes, which a turned 一, 二 or 三 also reads as). ponytail: a sideways two-letter word stays kana:
 * two kana misread as letters passed as often as real words. A run is never empty (the type says so): it starts at a letter, and the letters it needs are counted
 * in it, so with SIDEWAYS.letters at 3 an empty one could not pass; the type keeps the reader (`vertical`, which takes the first and last letter) safe for any
 * value of the constant (at 0 the run built from nothing used to crash it).
 */
export function sidewaysRuns(items: Letter[], len: number, cw0: number): Run[] {
  const runs: Run[] = [];
  let run: Letter[] = [];
  const close = () => {
    while (run.at(-1)?.[0] === " ") run.pop();
    const [first, ...rest] = run;
    if (first && run.filter(([ch]) => /[\p{L}\p{N}]/u.test(ch) && !/[Il1i|]/.test(ch)).length >= SIDEWAYS.letters) runs.push([first, ...rest]);
    run = [];
  };
  for (const item of items) {
    if (run.length && (item[1] - run.at(-1)![1]) * len > SIDEWAYS.gap * cw0) close();
    if (/[\p{L}\p{N}]/u.test(item[0]) && item[2] >= SIDEWAYS.sure) run.push(item);
    else if (item[0] === " " && run.length) run.push(item);
    else close();
  }
  close();
  return runs;
}
/** Where the words of a row of detector boxes (left to right) are apart, as shares (0 to 1) of the row's span [x1, x2]: the middle of each gap between two boxes that do not overlap. The
 * boxes are grown by the DB unclip (about half a glyph a side), so two that still overlap hold one word split by the detector (a space there put "PREOCUP AN", "CUER DA" into Spanish
 * lines), and two apart are two words. Used for every language but Chinese and Japanese. */
export function wordGaps(row: Row, x1: number, x2: number): number[] {
  return row.slice(1).flatMap((b, i) => (b[0] > row[i]![2] ? [((row[i]![2] + b[0]) / 2 - x1) / (x2 - x1)] : [])); // not tuned: the middle of the gap
}
/** A bullet is one symbol the dictionary holds under several characters (· ・ • ● ∙ …), and the recognizer splits its probability among them. */
const BULLET_LEAD = 0.25, BULLET_CHARS = /^[·・•∙●○◦‧⋅▪‣]$/u;
export function bulletAt(row: ArrayLike<number>, chars: string[]): [number, number] {
  let mass = 0, top = 0, other = 0;
  for (let c = 1; c < row.length; c++) {
    if (BULLET_CHARS.test(chars[c - 1] ?? "")) { mass += row[c]!; if (!top || row[c]! > row[top]!) top = c; } else other = Math.max(other, row[c]!);
  }
  return top && mass >= BULLET_LEAD && mass > other ? [top, mass] : [0, row[0]!];
}
/** A character that closes a word instead of starting one: a space is never written before it ("REPENTE. ." for "REPENTE.."). */
export const CLOSING = /^[.,:;!?…·]$/;
type DashColumn = { cx: number; y1: number; first: number; last: number; bg: number; sign: number; order: number };
/** A dash ― ending the text (the sentence goes on in the next balloon) is a thin straight line the detector leaves out of every box, so the
 * columns never see it. It is kept when it is free-standing, 1.3–3.5 glyphs (`cw`) long and as thin as a stroke, and either hangs under a column's
 * last ink within a glyph `pitch`, centred on it, or stands one column spacing beyond the last column and starts level with the text. Borders, box
 * edges and art touch the crop's edge or are not bars; speed lines come in several, so anything but exactly one candidate in the crop is none.
 * Returns the `order` of the column the dash ends. `main`: the text columns, right to left.
 * ponytail: a bar under 1.3 glyphs (ー) and a dash between two columns are left to the column reading. */
export function trailingDash(img: Rgba, main: DashColumn[], cw: number, pitch: number): number | undefined {
  if (!main.length) return undefined;
  const seen = new Uint8Array(img.w * img.h), found: [DashColumn, Box][] = [];
  const isInk = (x: number, y: number, c: DashColumn) => inked(luma(img.d, y * img.w + x), c.bg, c.sign);
  const bars = (c: DashColumn, [wx1, wy1, wx2, wy2]: number[], ok: (b: Box) => boolean) => {
    for (let y = Math.max(0, Math.round(wy1!)); y < Math.min(img.h, Math.round(wy2!)); y++) for (let x = Math.max(0, Math.round(wx1!)); x < Math.min(img.w, Math.round(wx2!)); x++) {
      if (seen[y * img.w + x] || !isInk(x, y, c)) continue;
      const b = { x1: x, y1: y, x2: x + 1, y2: y + 1 }, stack = [y * img.w + x];
      let n = 0, edge = false;
      seen[stack[0]!] = 1;
      while (stack.length) {
        const p = stack.pop()!, px = p % img.w, py = (p - px) / img.w;
        n++; b.x1 = Math.min(b.x1, px); b.x2 = Math.max(b.x2, px + 1); b.y1 = Math.min(b.y1, py); b.y2 = Math.max(b.y2, py + 1);
        if (px === 0 || py === 0 || px === img.w - 1 || py === img.h - 1) edge = true;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx, ny = py + dy;
          if (nx >= 0 && nx < img.w && ny >= 0 && ny < img.h && !seen[ny * img.w + nx] && isInk(nx, ny, c)) { seen[ny * img.w + nx] = 1; stack.push(ny * img.w + nx); }
        }
      }
      const t = b.x2 - b.x1, l = b.y2 - b.y1;
      if (!edge && t >= DASH.thick && t <= THIN * cw && l >= DASH.min * cw && l <= DASH.max * cw && n >= DASH.fill * t * l && ok(b)) found.push([c, b]);
    }
  };
  const last = main.at(-1)!, top = Math.min(...main.map((c) => c.y1 + c.first)), spacing = main.length > 1 ? (main[0]!.cx - last.cx) / (main.length - 1) : DASH.spacing * cw;
  const wx = last.cx - spacing;
  bars(last, [wx - DASH.side * cw, top - DASH.level * cw, wx + DASH.side * cw, top + pitch], (b) => Math.abs((b.x1 + b.x2) / 2 - wx) <= DASH.level * cw && b.y1 >= top - DASH.level * cw && b.y1 <= top + pitch); // not tuned: the bar's centre
  for (const c of main) {
    const end = c.y1 + c.last + 1;
    bars(c, [c.cx - DASH.side * cw, end, c.cx + DASH.side * cw, end + DASH.under * pitch], (b) => b.y1 >= end && b.y1 - end <= DASH.under * pitch && Math.abs((b.x1 + b.x2) / 2 - c.cx) <= DASH.centred * cw); // not tuned: the bar's centre
  }
  return found.length === 1 ? found[0]![0].order : undefined;
}
/** The detector's text boxes from its probability map `prob` (W × H, the crop scaled by `k`), in crop pixels (`iw` × `ih`), and the slant of the line-shaped ones
 * (radians, y down). A 4-connected component of pixels at least DET_PROB is a text box when its mean is at least DET_MEAN and it spans DET_MIN_SIZE px each way; only clearly
 * line-shaped ones (long axis at least SLANT_VOTE.elongation times the short one) within SLANT_VOTE.angle of level vote on the slant. The box grows by area·DET_UNCLIP/perimeter (DB unclip). */
export function detections(prob: ArrayLike<number>, W: number, H: number, k: number, iw: number, ih: number): { boxes: Row; slants: number[] } {
  const boxes: Row = [], slants: number[] = [];
  for (const comp of components(Uint8Array.from(prob, (v) => (v < DET_PROB ? 0 : 1)), W, H, 1, true).comps) {
    let x1 = W, y1 = H, x2 = 0, y2 = 0, sum = 0, mx = 0, my = 0, mxx = 0, myy = 0, mxy = 0;
    const n = comp.length;
    for (const p of comp) {
      const x = p % W, y = (p - x) / W;
      x1 = Math.min(x1, x); x2 = Math.max(x2, x); y1 = Math.min(y1, y); y2 = Math.max(y2, y); sum += prob[p]!;
      mx += x; my += y; mxx += x * x; myy += y * y; mxy += x * y;
    }
    if (sum / n < DET_MEAN || x2 - x1 < DET_MIN_SIZE || y2 - y1 < DET_MIN_SIZE) continue;
    const cxx = mxx / n - (mx / n) ** 2, cyy = myy / n - (my / n) ** 2, cxy = mxy / n - (mx / n) * (my / n);
    const r = Math.hypot(cxx - cyy, 2 * cxy), l1 = (cxx + cyy + r) / 2, l2 = (cxx + cyy - r) / 2;
    const a = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    if (l1 >= SLANT_VOTE.elongation ** 2 * Math.max(l2, 0.01) && Math.abs(a) < SLANT_VOTE.angle) slants.push(a); // not tuned: 0.01 keeps a perfectly thin blob's zero spread from dividing out (the ratio is of lengths, the variances are squares)
    const bw = x2 - x1 + 1, bh = y2 - y1 + 1, u = (bw * bh * DET_UNCLIP) / (2 * (bw + bh)); // not tuned: the area-to-perimeter ratio of the DB unclip, half over the perimeter
    boxes.push([Math.max(0, (x1 - u) / k), Math.max(0, (y1 - u) / k), Math.min(iw, (x2 + 1 + u) / k), Math.min(ih, (y2 + 1 + u) / k)]);
  }
  return { boxes, slants };
}
/** Ink 5×5-connected (through ink, so across the 1 px gaps JPEG leaves in thin strokes) to the border of the w × h grid `ink`: bubble outline and art, not lettering. */
export function edgeInk(ink: Uint8Array, w: number, h: number): Uint8Array {
  const edge = new Uint8Array(ink.length);
  let touches = false; // no ink on the border: nothing is border art, and the interior need not be labelled
  for (let x = 0; x < w && !touches; x++) touches = ink[x] === 1 || ink[(h - 1) * w + x] === 1;
  for (let y = 0; y < h && !touches; y++) touches = ink[y * w] === 1 || ink[y * w + w - 1] === 1;
  if (!touches) return edge;
  for (const comp of components(ink, w, h, GAP_PX).comps) {
    if (comp.some((p) => { const x = p % w, y = (p - x) / w; return x === 0 || x === w - 1 || y === 0 || y === h - 1; })) for (const p of comp) edge[p] = 1;
  }
  return edge;
}
/** The pieces of ink (`ink(x, y)`, 5×5-connected as `edgeInk`) that touch the border of the rectangle `box` [x1, y1, x2, y2] and end inside the rectangle `win` (which holds `box`), as pixel indices `y * stride + x`:
 * glyphs the box cuts through (the detector's box stopping in a furigana column), where `edgeInk` calls all ink at the border outline. Outline and art run on to the window's edge: a piece that reaches it is dropped
 * as soon as it does (a page-sized art piece is never walked), and so is every piece joined to one dropped before. */
export function cutInk(ink: (x: number, y: number) => boolean, stride: number, [bx1, by1, bx2, by2]: [number, number, number, number], [wx1, wy1, wx2, wy2]: [number, number, number, number]): number[][] {
  const seen = new Set<number>(), outline = new Set<number>(), found: number[][] = [];
  for (let y = by1; y < by2; y++) for (let x = bx1; x < bx2; x += y === by1 || y === by2 - 1 ? 1 : Math.max(1, bx2 - bx1 - 1)) { // the box's own border
    const p0 = y * stride + x;
    if (seen.has(p0) || !ink(x, y)) continue;
    const comp = [p0];
    let out = false;
    seen.add(p0);
    for (let i = 0; i < comp.length && !out; i++) {
      const cx = comp[i]! % stride, cy = (comp[i]! - cx) / stride;
      out = cx === wx1 || cx === wx2 - 1 || cy === wy1 || cy === wy2 - 1;
      for (let dy = -GAP_PX; dy <= GAP_PX && !out; dy++) for (let dx = -GAP_PX; dx <= GAP_PX; dx++) {
        const nx = cx + dx, ny = cy + dy, q = ny * stride + nx;
        if (nx < wx1 || nx >= wx2 || ny < wy1 || ny >= wy2 || !ink(nx, ny)) continue;
        if (outline.has(q)) { out = true; break; }
        if (!seen.has(q)) { seen.add(q); comp.push(q); }
      }
    }
    if (out) for (const p of comp) outline.add(p); else found.push(comp);
  }
  return found;
}
/** How far past a block `cutInk` looks, as a share of the block's short side (a glyph is at most about that wide): ink joined to the block's border is outline if it also reaches that window's edge. A furigana
 * column the detector's box cuts through lies a few px past the box; the outline of a balloon runs on for the whole balloon. Not tuned: 1 is "one glyph" (SpyRuby's border-flood window). */
const EDGE_REACH = 1; // not tuned: geometry, one glyph (see above)
/**
 * The share of a ruby candidate's inked rows (first to last row holding any ink) that lie in glyph bands (`rubyBands`): furigana is kana one after another, a
 * drawn effect's strand or a fringe of art beside a column is a few specks of rows far apart. A column whose ruby candidates all fall under it carries no
 * furigana: the ink the box cuts out beside it stays flooded. THIN.
 */
const RUBY_FILL = 0.2;
// CHW float in BGR order (PaddleOCR trains on cv2 images)
function tensor(s: Rgba, mean: number[], std: number[]): ort.Tensor {
  const f = new Float32Array(3 * s.w * s.h), n = s.w * s.h;
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) f[c * n + i] = (s.d[i * 4 + (2 - c)]! / 255 - mean[c]!) / std[c]!; // not tuned: 3 colour channels, B first
  return new ort.Tensor("float32", f, [1, 3, s.h, s.w]);
}

/**
 * The detector's input size: a crop is scaled so its short side reaches `short` px (a small bubble is enlarged, a larger crop is not shrunk for this) and its long
 * side stays within `long`, then both are rounded to a multiple of `stride` (the model's downsampling, not tuned) and never under one stride.
 */
const DET_SIDE = { short: 320, long: 960, stride: 32 } as const;
/**
 * Detector boxes are on one row of text when their vertical overlap is more than this share of the shorter box's height (the words of a line come back as separate
 * boxes, `lines`).
 */
const ROW_OVERLAP = 0.5;
/** The recognizer's input strip: `height` px high (the models' input) and as wide as the crop's aspect ratio makes it, within `minWidth` and `maxWidth` px (a bound on the allocation and the
 * time of a very long strip). Model input, not tuned. */
const REC_STRIP = { height: 48, minWidth: 16, maxWidth: 3200 } as const;
/**
 * Which recognizer outputs are emoji (index = output id, 0 the blank): 1 for a character that draws as a picture by default (🎶 🙌 ❗), 0 for the text symbols (♥ ☆ ‼
 * ♪) and every letter. The multilingual PP-OCR dictionaries hold ~750 of them, and a drawn glyph the recognizer has no letter for is read as the nearest, 🎶🙌, at
 * 0.64 and 0.67 with every real character under 0.03: a confident guess that went to the translator as text and came back as 'Ehehe🎶'. Manga and webtoon lettering
 * is never emoji, so none is ever read.
 */
export const emojiMask = (chars: string[], C: number) => Uint8Array.from({ length: C }, (_, c) => (c > 0 && /\p{Emoji_Presentation}/u.test(chars[c - 1] ?? " ") ? 1 : 0));
/** The output the CTC decode takes at the step whose probabilities start at `p[off]`: the likeliest of the blank (0) and the `allowed` characters that are not `banned`. A banned output keeps its probability out of the
 * reading (not renormalized into the others), so a step only emoji claimed reads as the blank or as a character with a low confidence, and the crop is `weak`. */
export function bestStep(p: Float32Array, off: number, C: number, allowed: Uint8Array | undefined, banned: Uint8Array): number {
  let best = 0;
  for (let c = 1; c < C; c++) if ((!allowed || allowed[c]) && !banned[c] && p[off + c]! > p[off + best]!) best = c;
  return best;
}
/** `base`: URL of the ocr/ dir holding det.onnx, rec-<model>.onnx and dict-<model>.txt (model: latin, cjk), and spotter.onnx with spotter.txt (Korean). */
export function createOcr(base: string) {
  const session = (f: string) => fetch(base + f).then((r) => r.arrayBuffer()).then((b) => ort.InferenceSession.create(new Uint8Array(b), { executionProviders: ["wasm"] }));
  // models are loaded once; a load that fails (offline, out of memory) is forgotten, so the next read tries again
  const loads = new Map<string, Promise<unknown>>();
  const load = <T>(key: string, make: () => Promise<T>) => keep(loads, Infinity, key, make);
  const det = () => load("det", () => session("det.onnx"));
  const emoji = new WeakMap<string[], Uint8Array>();
  const recOf = (lang: Lang) => {
    const model = cjk(lang) ? "cjk" : lang;
    return load(model, () => Promise.all([session(`rec-${model}.onnx`), fetch(`${base}dict-${model}.txt`).then((r) => r.text()).then((t) => t.replace(/\n$/, "").split("\n"))]));
  };

  // The pipeline reads one crop several times (its probe, then the page's language; a retry over the same strips): what the line finder or a recognizer made of an input
  // is kept, and the same input is not run again. ponytail: the last MEMO inputs, a page's crops are read within a few hundred runs of each other.
  const memos = new Map<string, Promise<unknown>>(), MEMO = 512; // not tuned: a cache size, not a decision
  const keep = <T>(kept: Map<string, Promise<unknown>>, most: number, key: string, make: () => Promise<T>): Promise<T> => {
    let got = kept.get(key) as Promise<T> | undefined;
    if (got) return got;
    if (kept.size >= most) kept.delete(kept.keys().next().value!);
    kept.set(key, (got = make()));
    got.catch(() => kept.get(key) === got && kept.delete(key)); // an evicted entry may fail after the key has a new one
    return got;
  };
  const memo = <T>(key: string, make: () => Promise<T>) => keep(memos, MEMO, key, make);

  // text lines of a crop, grouped into rows (words of one line come back as separate boxes) read left to right, plus
  // the median slant of the elongated lines (radians, y down)
  async function lines(img: Rgba, scale = 1): Promise<[Row[], number, Row]> {
    const d = await det();
    // short side → DET_SIDE.short (small bubbles), long side ≤ DET_SIDE.long, both multiples of DET_SIDE.stride
    const k = Math.min(DET_SIDE.long / Math.max(img.w, img.h), Math.max(1, DET_SIDE.short / Math.min(img.w, img.h))) * scale;
    const W = Math.max(DET_SIDE.stride, Math.round((img.w * k) / DET_SIDE.stride) * DET_SIDE.stride), H = Math.max(DET_SIDE.stride, Math.round((img.h * k) / DET_SIDE.stride) * DET_SIDE.stride);
    // keyed by the crop, and its tensor built when its turn comes: many crops wait in the queue, and their tensors would all be held at once
    const found = await memo(`det:${img.w}x${img.h}:${W}x${H}:${k}:${fingerprint(img.d)}`, async () => {
      const out = await exclusive(() => d.run({ [d.inputNames[0]!]: tensor(resize(img, W, H), [0.485, 0.456, 0.406], [0.229, 0.224, 0.225]) }));
      return textLines(out[d.outputNames[0]!]!.data as Float32Array, W, H, k, img.w, img.h);
    });
    return structuredClone(found); // the caller's own: rows and boxes are sorted and merged in place
  }

  function textLines(prob: Float32Array, W: number, H: number, k: number, w: number, h: number): [Row[], number, Row] {
    const { boxes, slants } = detections(prob, W, H, k, w, h);
    const rows: Row[] = [];
    for (const b of boxes.sort((a, c) => a[1] - c[1])) {
      const row = rows.find((r) => {
        const t = Math.max(...r.map((x) => x[1])), u = Math.min(...r.map((x) => x[3]));
        return Math.min(u, b[3]) - Math.max(t, b[1]) > ROW_OVERLAP * Math.min(u - t, b[3] - b[1]);
      });
      if (row) row.push(b); else rows.push([b]);
    }
    return [rows.sort((a, c) => a[0]![1] - c[0]![1]).map((r) => r.sort((a, c) => a[0] - c[0])), median(slants), boxes];
  }

  // --- Korean: our own net (spotter.ts) ---
  const spotterOf = () => load("spotter", () => Promise.all([session("spotter.onnx"), fetch(`${base}spotter.txt`).then((r) => r.text()).then((t) => [...t.replace(/\n$/, "")])]).then((both) => {
    // a net and the alphabet of another one would read every letter wrong, silently
    const out = both[0].outputMetadata.find((m) => m.name === "char_cls"), classes = out?.isTensor ? out.shape[1] : undefined;
    if (classes !== both[1].length) throw new Error(`${base}spotter.txt: ${both[1].length} letters for the ${classes} classes of spotter.onnx`);
    return both;
  }));
  async function spotted(img: Rgba): Promise<Spot[][]> {
    const [s, letters] = await spotterOf();
    // memoized by the crop, not run by run: the net's maps are 5 MB a run, the letters read off them a few hundred bytes
    const found = await memo(`ko:${img.w}x${img.h}:${fingerprint(img.d)}`, () => spot(img, async (input) => {
      const o = await exclusive(() => s.run({ image: new ort.Tensor("float32", input(), [1, 3, 384, 384]) })); // not tuned: the net's input
      const [, , rows, cols] = o.hm!.dims as number[];
      return { rows: rows!, cols: cols!, hm: o.hm!.data, geo: o.geo!.data, flags: o.flags!.data, char_cls: o.char_cls!.data, jamo: o.jamo!.data } as Out;
    }, letters));
    return structuredClone(found); // the caller's own: hearts are written into the rows
  }
  /** `spotted`, with hearts found by shape as on every other path (the net reads a drawn heart as », Y or nothing): blanked out of its sight and written back where they stood.
   * Only where the net is sure of no letter: shapes alone made hearts of a D and of an ellipsis. */
  async function hearted(img: Rgba): Promise<Spot[][]> {
    const first = await spotted(img), sizes = first.flat().map((s) => s.y2 - s.y1), sure = first.flat().filter((s) => s.p >= UNSURE_FLOOR);
    const hearts = heartBoxes(img, sizes.length ? median(sizes) : 0).filter(([x1, y1, x2, y2]) => !sure.some((s) => s.x1 + s.x2 >= 2 * x1 && s.x1 + s.x2 < 2 * x2 && s.y1 + s.y2 >= 2 * y1 && s.y1 + s.y2 < 2 * y2));
    if (!hearts.length) return first;
    const clean = { ...img, d: img.d.slice() }, bg = borderBg((x, y) => luma(img.d, y * img.w + x), 0, 0, img.w, img.h, false);
    for (const [x1, y1, x2, y2] of hearts) {
      const pad = Math.max(2, Math.round(HEART_GLOW * (y2 - y1)));
      for (let y = Math.max(0, y1 - pad); y < Math.min(img.h, y2 + pad); y++) for (let x = Math.max(0, x1 - pad); x < Math.min(img.w, x2 + pad); x++) clean.d.fill(bg, (y * img.w + x) * 4, (y * img.w + x) * 4 + 3);
    }
    const rows = await spotted(clean), alone: Spot[] = [], read = rows.map((r) => [...r]);
    for (const b of hearts.sort((a, b) => a[0] - b[0])) {
      const heart: Spot = { c: "♥", x1: b[0], y1: b[1], x2: b[2], y2: b[3], p: 1, peak: 1, space: false }, row = rows[letterRow(b, read)];
      if (!row) { if (!rows.length) alone.push(heart); continue; }
      const next = row.findIndex((s) => s.x1 + s.x2 > b[0] + b[2]), at = next < 0 ? row.length : next, before = row[at - 1];
      // a heart ends the word before it (the net, shown a blank, does not say whether a space follows)
      if (before) before.space = false;
      heart.space = /[\p{L}\p{N}]/u.test(row[at]?.c ?? "");
      row.splice(at, 0, heart);
    }
    return alone.length ? [alone] : rows;
  }
  /** The net's reading of a crop. A heart found by shape says nothing about how well the letters were read: no part of the confidence. */
  async function korean(img: Rgba): Promise<{ r: OcrResult; stat: Stat; line: number }> {
    const rows = await hearted(img), stat: Stat = { sum: 0, n: 0 };
    for (const s of rows.flat()) if (s.c !== "♥") tally(stat, s.c, s.p);
    const tilt = tiltOfLines(rows, false);
    return { r: flagged({ text: spelled(rows), ruby: [], ...(tilt !== undefined && { tilt }) }, stat, "korean", false), stat, line: koreanLine(rows) };
  }
  // --- end of the Korean reader ---

  /** Characters of one strip with their position across it (0–1), from the CTC timestep that emitted them. `only`: the characters the strip can hold (a furigana run is kana): no other is ever emitted, and a character's
   * confidence is its share of the probability the allowed characters hold at that step (a kana the recognizer reads as 主 is a kana it is sure of among kana). */
  async function recognize(img: Rgba, lang: Lang, stat?: Stat, only?: RegExp): Promise<[string, number, number][]> {
    const [s, chars] = await recOf(lang);
    const W = Math.min(REC_STRIP.maxWidth, Math.max(REC_STRIP.minWidth, Math.round((REC_STRIP.height * img.w) / img.h)));
    const text = await memo(`${cjk(lang) ? "cjk" : lang}:${img.w}x${img.h}:${W}:${only?.source ?? ""}:${fingerprint(img.d)}`, () => decodeStrip(s, chars, img, W, lang, only));
    if (stat) for (const [ch, , v] of text) tally(stat, ch, v);
    return text;
  }

  async function decodeStrip(s: ort.InferenceSession, chars: string[], img: Rgba, W: number, lang: Lang, only?: RegExp): Promise<[string, number, number][]> {
    const out = await exclusive(() => s.run({ [s.inputNames[0]!]: tensor((cjk(lang) ? cjkLine : resize)(img, W, REC_STRIP.height), [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]) }));
    const o = out[s.outputNames[0]!]!, [, T, C] = o.dims as number[], p = o.data as Float32Array;
    const noEmoji = emoji.get(chars) ?? emoji.set(chars, emojiMask(chars, C!)).get(chars)!;
    const allowed = only && Uint8Array.from({ length: C! }, (_, c) => (c > 0 && only.test(chars[c - 1] ?? " ") ? 1 : 0));
    // CTC greedy decode: index 0 is blank, the last extra index is a space
    const text: [string, number, number][] = [];
    let last = 0;
    for (let t = 0; t < T!; t++) {
      let best = bestStep(p, t * C!, C!, allowed, noEmoji), v = p[t * C! + best]!;
      if (allowed && best) { let z = 0; for (let c = 1; c < C!; c++) if (allowed[c]) z += p[t * C! + c]!; v /= z; }
      if (!best && !text.length && !allowed && cjk(lang) && t * W < REC_STRIP.height * T!) [best, v] = bulletAt(p.subarray(t * C!, (t + 1) * C!), chars);
      if (best && best !== last) {
        const ch = best - 1 < chars.length ? chars[best - 1]! : " ";
        text.push([ch, (t + 0.5) / T!, v]);
      }
      last = best;
    }
    return text;
  }

  const KANA = /^[\p{Script=Hiragana}\p{Script=Katakana}ー]$/u;
  /**
   * A furigana run read as an annotation: its glyphs (`bands`: where each lies along the run, `across`: where the run lies across it, `vertical`: a column) cut
   * out, each centred in a square cell, the cells side by side and read as one strip (the recognizer reads the thin strip of a ruby column or row worse than kana
   * set apart). `g`: the run's glyph size. The reading when it is annotation: every band one kana it is sure of (`rubySure`), nothing else; undefined otherwise.
   * `kanaOnly` (a row's furigana): the strip is decoded among kana and a glyph's confidence is its share of the kana's probability (the recognizer reads small
   * kana as 主人え人 at 0.57; among kana まんえん at 0.82 or more). The share is a test of this strip alone: it never reaches a crop's flags.
   */
  async function annotation(img: Rgba, bands: [number, number][], across: [number, number], g: number, bg: number, lang: Lang, vertical: boolean, kanaOnly = false): Promise<string | undefined> {
    const size = Math.ceil(1.05 * Math.max(g, ...bands.map(([a, b]) => b - a))), rgap = Math.ceil(0.3 * size), sw = (size + rgap) * bands.length + rgap; // not tuned: strip layout, 5% air round the largest band, a gap of 30% of it
    const strip = blank(sw, size, bg);
    for (const [i, [a, b]] of bands.entries()) {
      const glyph = vertical ? cut(img, across[0], a, across[1], b) : cut(img, a, across[0], b, across[1]), dx = rgap + i * (size + rgap) + ((size - glyph.w) >> 1), dy = (size - glyph.h) >> 1;
      for (let y = 0; y < glyph.h; y++) strip.d.set(glyph.d.subarray(y * glyph.w * 4, (y + 1) * glyph.w * 4), ((y + dy) * sw + dx) * 4);
    }
    const confidence: Stat = { sum: 0, n: 0 }, reading = (await recognize(strip, lang, confidence, kanaOnly ? KANA : undefined)).map(([t]) => t).join("");
    return confidence.n === bands.length && rubySure(confidence) && /^[\p{Script=Hiragana}\p{Script=Katakana}ー]+$/u.test(reading) ? reading : undefined;
  }

  /** Chinese and Japanese set vertically (self-published books, most manga): columns run top to bottom, right to left. Returns
   * undefined when the crop isn't vertical. Detector boxes that stack up (a column split in two, or one box per glyph
   * or per row of a few columns) form a block; a block much taller than wide is vertical text, and the ink splits it
   * into columns. Small kana immediately right of a main column are read separately and attached as ruby, never speech.
   * Each main column becomes a strip of upright glyph cells separated by blank gaps (CTC merges repeated glyphs that touch). */
  async function verticalPass(img: Rgba, boxes: Row, lang: Lang, stat: Stat, force: boolean, valleys: boolean, keep: ReadonlySet<string> | undefined, seen: Seen[], grid: Grid): Promise<OcrResult | undefined> {
    // the detector never boxes a heart: one stacked under a glyph is that glyph's column (っ♥♥ read as a single glyph of rows), so a crop not vertical by its boxes is asked again with its hearts as boxes
    const blocks = blocksOf(boxes, force) ?? (boxes.length ? blocksOf([...boxes, ...heartBoxes(img, median(boxes.map((b) => Math.min(boxW(b), boxH(b)))))], false) : undefined);
    if (!blocks) return undefined;
    const grey = (x: number, y: number) => luma(img.d, y * img.w + x);
    // ink touching the edge of a block is the bubble outline or art, not lettering (the blocks carry a margin of blank
    // paper): flood it from the border so it neither shifts the glyph grid nor ends up inside a glyph cell. Inflated boxes
    // of neighbouring columns overlap, so a border can cross the next column's glyphs: ink inside the interior of another
    // block (its box less the ≈¼ inflation margin) is that block's lettering and is never flooded.
    const dead = new Uint8Array(img.w * img.h);
    const cores = blocks.map((k) => { const m = CORE * Math.min(boxW(k.u), boxH(k.u)); return [k.u[0] + m, k.u[1] + m, k.u[2] - m, k.u[3] - m]; });
    // `sign`: which side of the surface the lettering is on (-1 darker, 1 lighter, 0 either). Black lettering with a thick
    // white halo on grey (narration boxes, free text over art) has both sides far from the surface; the halo merged the
    // glyphs of a column (no blank rows to fit the pitch on) and read as garbage, so the stronger side alone is the ink.
    const isInk = (x: number, y: number, bg: number, sign: number) => inked(grey(x, y), bg, sign);
    // columns of every block. The detector's boxes are inflated by the DB unclip (≈ ½ glyph on each side), so glyph
    // size comes from the ink itself: the x-projection of the block splits into runs at blank columns; the glyph size
    // is the median width of the wide runs; Japanese slivers are retained for spatial ruby association below.
    const cols: { x1: number; x2: number; y1: number; y2: number; bg: number; sign: number; g: number; hearts: Row; block: number }[] = [];
    const slivers: typeof cols = [], cut: ((typeof cols)[number] & { pixels: number[] })[] = [], spill: typeof cut = [];
    let dipCut = false; // a dip of an x-projection cut a run in two
    // once the region is vertical, its short columns (a two-glyph column's box is nearly square) count too
    for (const [ki, k] of blocks.entries()) {
      if ((boxH(k.u) < boxW(k.u) || flatBlock(k)) && !force) continue; // not tuned: taller than wide (ratio 1)
      const [x1, y1, x2, y2] = pixelBox(k.u, img.w, img.h);
      const excluded = (x: number, y: number) => dead[y * img.w + x] === 1;
      const foreign = (x: number, y: number) => cores.some((o, j) => j !== ki && x >= o[0]! && x < o[2]! && y >= o[1]! && y < o[3]!);
      const { bg, sign } = surfaceOf(grey, x1, y1, x2, y2);
      // the block's border, then every ink pixel 5×5-connected to it (JPEG leaves 1 px gaps in thin outline strokes)
      const bw = x2 - x1, bh = y2 - y1, ink = new Uint8Array(bw * bh);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) ink[y * bw + x] = isInk(x1 + x, y1 + y, bg, sign) && !dead[(y1 + y) * img.w + x1 + x] && !foreign(x1 + x, y1 + y) ? 1 : 0;
      // furigana the box cuts through: the flood below takes its ink for outline. Glyphs joined to the box's border that end inside a window EDGE_REACH of the block's short side wide round the box are lettering
      // (outline and art run on to the window's edge): kept per side as candidates (`cut`), ruby if one lies beside a column below, else they stay flooded
      if (lang === "japanese") {
        const m = Math.round(EDGE_REACH * Math.min(bw, bh)), sides = new Map<number, (typeof cut)[number]>();
        for (const pixels of cutInk((x, y) => isInk(x, y, bg, sign) && !dead[y * img.w + x] && !foreign(x, y), img.w, [x1, y1, x2, y2], [Math.max(0, x1 - m), Math.max(0, y1 - m), Math.min(img.w, x2 + m), Math.min(img.h, y2 + m)])) {
          let cx1 = Infinity, cx2 = 0, cy1 = Infinity, cy2 = 0;
          for (const p of pixels) { const x = p % img.w, y = (p - x) / img.w; cx1 = Math.min(cx1, x); cx2 = Math.max(cx2, x + 1); cy1 = Math.min(cy1, y); cy2 = Math.max(cy2, y + 1); }
          const piece = { x1: cx1, x2: cx2, y1: cy1, y2: cy2, bg, sign, g: cx2 - cx1, hearts: [] as Row, pixels, block: ki };
          const side = cx2 > x2 && cx1 >= x1 ? 1 : cx1 < x1 && cx2 <= x2 ? 0 : -1; // past the box's right side only, or its left side only; a piece that spans the box or stays in it is no furigana
          const group = sides.get(side);
          if (side < 0) spill.push(piece);
          else if (!group) sides.set(side, piece);
          else { group.x1 = Math.min(group.x1, cx1); group.x2 = Math.max(group.x2, cx2); group.y1 = Math.min(group.y1, cy1); group.y2 = Math.max(group.y2, cy2); group.g = group.x2 - group.x1; group.pixels = group.pixels.concat(pixels); }
        }
        cut.push(...sides.values());
      }
      const edge = edgeInk(ink, bw, bh);
      for (let p = 0; p < edge.length; p++) if (edge[p]) dead[(y1 + ((p / bw) | 0)) * img.w + x1 + (p % bw)] = 1;
      // x-projection of the block, cut into columns (see columnRuns)
      const proj: number[] = [];
      for (let x = x1; x < x2; x++) { let ink = 0; for (let y = y1; y < y2; y++) if (!excluded(x, y) && isInk(x, y, bg, sign)) ink++; proj.push(ink); }
      const runs = columnRuns(proj, x1, valleys);
      if (valleys && columnRuns(proj, x1, false).length < runs.length) dipCut = true;
      const widest = Math.max(0, ...runs.map(([a, b]) => b - a)), g = Math.max(8, median(runs.map(([a, b]) => b - a).filter((r) => r >= NARROW * widest))); // not tuned: 8 px, the narrowest glyph width taken for a block
      for (const [a, b] of runs) {
        const c = { x1: a, x2: b, y1, y2, bg, sign, g, hearts: [] as Row, block: ki };
        if (b - a >= NARROW * g) cols.push(c);
        else if (lang === "japanese") slivers.push({ ...c, g: b - a });
      }
    }
    if (!cols.length) return undefined;
    // OCR's line detector commonly leaves a terminal symbol outside its text box. Only attach a heart aligned with
    // a column and at normal glyph spacing; decorative hearts beside a balloon remain artwork.
    for (const b of heartBoxes(img, median(cols.map((c) => c.g))).sort((a, b) => a[1] - b[1])) {
      const c = cols[heartOwner(b, cols.map((k) => [k.x1, k.y1, k.x2, k.y2]), cols.map((k) => k.g), true)];
      if (!c) continue;
      c.hearts.push(b);
      c.y1 = Math.min(c.y1, b[1]); c.y2 = Math.max(c.y2, b[3]);
    }
    // a heart the detector's boxes cut through (or the flood took for outline) is lettering of its column
    const deadFor = (c: { hearts: Row }, x: number, y: number) => dead[y * img.w + x] === 1 && !c.hearts.some((b) => x >= b[0] && x < b[2] && y >= b[1] && y < b[3]);
    const rubies = new Map<(typeof cols)[number], (typeof cols)[number][]>();
    const ruby = new Set<(typeof cols)[number]>();
    // a sliver lying over another column's own width is that column's ink leaking into this block (the blocks' inflated boxes
    // overlap), not furigana: furigana sits in the gap between columns, and erasing the leak as lettering erased the column. A piece the box cut out of ink (`cut`) is that column's on any overlap: the
    // column's range was measured without the ink the flood took from it
    const leaked = (r: (typeof cols)[number]) => (slivers.includes(r) || cut.includes(r as (typeof cut)[number])) && cols.some((o) => Math.min(o.x2, r.x2) - Math.max(o.x1, r.x1) > (slivers.includes(r) ? LEAKED * (r.x2 - r.x1) : 0));
    // Cut ink is ruby only with at least two kana bands: one strand or stroke is not a column. The former band-height cap changed no ±10% reading;
    // removing it improves Chainsaw Man p1 腎藏 -> 腎臓 and adds ruby boxes without changing the other sent texts on the 40-page affected set.
    const kana = (r: (typeof cut)[number]) => {
      const rows = new Array<number>(r.y2 - r.y1).fill(0);
      for (const p of r.pixels) rows[Math.floor(p / img.w) - r.y1]!++;
      return rubyBands(rows, r.y1, r.g).length >= 2;
    };
    // a column of a block spans the rows of the whole block (its furigana column stands beside one glyph run of a taller neighbour, yet reaches as far down), so beside a base it is judged by the rows of its own kana (Spy p7's じにん beside 辞任, read '3…')
    const inkRows = (r: (typeof cols)[number]) => {
      const rows: number[] = [];
      for (let y = r.y1; y < r.y2; y++) { let n = 0; for (let x = r.x1; x < r.x2; x++) if (!dead[y * img.w + x] && isInk(x, y, r.bg, r.sign)) n++; rows.push(n); }
      const span = kanaSpan(rows, r.y1, r.g);
      return span ? { ...r, y1: span[0], y2: span[1] } : r;
    };
    if (lang === "japanese") for (const r of [...cols, ...slivers, ...cut]) {
      const own = leaked(r) || ("pixels" in r && !kana(r as (typeof cut)[number])) ? undefined : cols.includes(r as (typeof cols)[number]) ? inkRows(r as (typeof cols)[number]) : r;
      const base = own && cols.filter((b) => rubyBeside(own, b)).sort((a, b) => b.x2 - a.x2)[0];
      if (base) { ruby.add(r); const rs = rubies.get(base) ?? []; rs.push(r); rubies.set(base, rs); }
      if (base && "pixels" in r) for (const p of r.pixels as number[]) dead[p] = 0; // the flood took a furigana column the box cuts through: it is lettering
    }
    // the box of a block that held furigana also cuts through the lettering of the column it stands beside (the ruby's block box overlaps its base column): ink
    // joined to the border that ends inside the window and lies over such a column's own width is that column's lettering, not outline. Only over a column that
    // carries furigana: elsewhere the flood stays as it was. The ink is taken back tentatively, and a column whose furigana columns are then mostly specks (their
    // ink rows are mostly outside glyph bands, see RUBY_FILL) carries none: a stroke of art or a drawn effect beside a column is no ruby, and the ink it cut stays
    // flooded. The furigana of a block the box cut is itself flooded ink until its neighbours are taken back, so the test comes after.
    const specks = (r: (typeof cols)[number]) => {
      const rows: number[] = [];
      for (let y = r.y1; y < r.y2; y++) { let n = 0; for (let x = r.x1; x < r.x2; x++) if (!deadFor(r, x, y) && isInk(x, y, r.bg, r.sign)) n++; rows.push(n); }
      return speckColumn(rows, r.y1, r.g);
    };
    const rubyBlocks = new Set([...ruby].map((r) => r.block)), over = (r: (typeof cut)[number], o: (typeof cols)[number]) => Math.min(o.x2, r.x2) - Math.max(o.x1, r.x1) > LEAKED * (r.x2 - r.x1);
    const lettering = [...cut, ...spill].filter((r) => !ruby.has(r) && [...rubies.keys()].some((o) => over(r, o)));
    for (const r of lettering) for (const p of r.pixels) dead[p] = 0;
    const carrying = [...rubies].filter(([, rs]) => rs.some((r) => !specks(r))).map(([b]) => b);
    for (const r of lettering) if (!carrying.some((o) => over(r, o))) for (const p of r.pixels) dead[p] = 1;
    // each ruby column's own ink rows (its box spans the whole block it was split from)
    const rubyBoxes: Box[] = [];
    for (const r of ruby) {
      let top = r.y2, bottom = r.y1;
      for (let y = r.y1; y < r.y2; y++) for (let x = r.x1; x < r.x2; x++)
        if (!deadFor(r, x, y) && isInk(x, y, r.bg, r.sign)) { top = Math.min(top, y); bottom = y + 1; break; }
      if (top < bottom) rubyBoxes.push({ x1: r.x1, y1: top, x2: r.x2, y2: bottom });
    }
    // a column of a ruby's own block that lies inside a wider column's width and rows is that column's ink seen through this block's box (the ruby's block overlaps its base column), not a column of its own
    for (let i = cols.length - 1; i >= 0; i--) {
      const c = cols[i]!, within = (o: (typeof cols)[number]) => o.block !== c.block && o.x2 - o.x1 > c.x2 - c.x1 && Math.min(o.x2, c.x2) - Math.max(o.x1, c.x1) > LEAKED * (c.x2 - c.x1) && Math.min(o.y2, c.y2) - Math.max(o.y1, c.y1) > LEAKED * (c.y2 - c.y1);
      if (rubyBlocks.has(c.block) && !ruby.has(c) && !rubies.has(c) && cols.some(within)) cols.splice(i, 1);
    }
    // Polarity filtering may expose little isolated art/furigana blocks beside the actual lettering. Such slivers must
    // not outvote the glyph width when fitting the crop's common pitch (as within each DB block above).
    const widest = Math.max(...cols.map((c) => c.g));
    for (let i = cols.length - 1; i >= 0; i--) if (cols[i]!.sign && cols[i]!.g < NARROW * widest) cols.splice(i, 1);
    cols.sort((p, q) => q.x1 + q.x2 - p.x1 - p.x2);
    const gs = cols.filter((c) => !ruby.has(c)).map((c) => c.g).sort((p, q) => p - q), cw = Math.round(gs[gs.length >> 1]!);
    // ink profile down each column
    const infos = cols.map((c, order) => {
      const prof: number[] = [];
      for (let y = c.y1; y < c.y2; y++) {
        let ink = 0;
        for (let x = c.x1; x < c.x2; x++) if (!deadFor(c, x, y) && isInk(x, y, c.bg, c.sign)) ink++;
        prof.push(ink);
      }
      return { ...c, source: c, order, ruby: rubies.get(c) ?? [], sm: [] as number[], med: 1, cx: Math.round((c.x1 + c.x2) / 2), prof, first: prof.findIndex((p) => p >= MIN_INK), last: prof.findLastIndex((p) => p >= MIN_INK) };
    }).filter((c) => c.first >= 0);
    // glyph pitch (line spacing can exceed the glyph width) and where the cells start: the grid of cell boundaries that
    // falls on the least ink. Twice the pitch hits a subset of the same blank rows, so the smallest good pitch wins.
    const fit = (c: (typeof infos)[number], P: number): [number, number, number] => {
      let best: [number, number, number] = [c.first, Infinity, 0];
      for (let f = c.first; f >= c.first - Math.round(PITCH.phase * P); f--) {
        let t = 0, n = 0;
        for (let y = f + P; y <= c.last; y += P) { t += (c.sm[Math.round(y)] ?? 0) / c.med; n++; }
        if (n === 0 || t / n < best[1] - 1e-9) best = [f, n ? t / n : 0, t]; // not tuned: 1e-9 only breaks float ties
      }
      return best;
    };
    for (const c of infos) {
      c.sm = c.prof.map((_, y) => (c.prof[y - 1] ?? 0) + 2 * c.prof[y]! + (c.prof[y + 1] ?? 0));
      c.med = Math.max(1, median(c.sm.filter((v) => v > 0)));
    }
    const main = infos.filter((c) => !ruby.has(c.source)), pending = infos.filter((c) => ruby.has(c.source));
    const accepted = new Set<(typeof cols)[number]>();
    // the glyph pitch of some columns, of glyph width `w`: the smallest grid of cell boundaries that falls on the least ink
    const pitchFor = (cs: typeof main, w: number) => {
      const boundaries = (P: number) => cs.reduce((s, c) => s + Math.max(0, Math.floor((c.last - c.first) / P)), 0);
      const cands: [number, number][] = [];
      for (let P = Math.round(2 * PITCH.from * w) / 2; P <= PITCH.to * w; P += 0.5) cands.push([P, cs.reduce((s, c) => s + fit(c, P)[2], 0) / Math.max(1, boundaries(P))]);
      const lowest = Math.min(...cands.map((c) => c[1]));
      return boundaries(w) >= PITCH.boundaries ? cands.find((c) => c[1] <= lowest + PITCH.tol)![0] : w;
    };
    // a column of lettering BIG_COLUMN times the width of the others' (a shout beside a paragraph) is read at its own size and pitch when `grid.own`: the common grid cut its glyphs into thirds (see `vertical`)
    const big = main.length > 2 ? main.filter((c) => c.g >= BIG_COLUMN * median(main.filter((o) => o !== c).map((o) => o.g))) : [];
    if (big.length) grid.found = true;
    const bold = new Set(grid.own ? big : []);
    const cw0 = bold.size ? Math.round(median(main.filter((c) => !bold.has(c)).map((c) => c.g))) : cw, pitch0 = pitchFor(main.filter((c) => !bold.has(c)), cw0);
    if (dipCut && pitch0 > SQUARE * cw0) return vertical(img, boxes, lang, stat, force, false); // the dips were the gaps inside left-right glyphs: one column
    const out: string[] = Array(infos.length).fill(""), owns: Stat[] = [];
    // A geometrically small full column may be ordinary narrow kana. It is left out only once accepted as ruby annotation
    // or when it reads too weakly to be text (below).
    for (const c of [...main, ...pending]) {
      if (accepted.has(c.source)) continue;
      const cw = bold.has(c) ? Math.round(c.g) : cw0, pitch = bold.has(c) ? pitchFor([c], cw) : pitch0;
      const gap = Math.round(CELL.gap * pitch), cellW = Math.round(CELL.w * cw), cellH = Math.round(CELL.h * pitch);
      const phase = fit(c, pitch)[0], cuts: number[] = [];
      for (let i = 0; i <= Math.ceil((c.last + 1 - phase) / pitch - PITCH.tail); i++) cuts.push(Math.round(phase + i * pitch));
      // cells are wider than a glyph: a column set tight against this one reaches into them with its own ink
      const beside = infos.filter((o) => o !== c && o.y1 < c.y2 && o.y2 > c.y1);
      const lo = Math.min(c.x1, Math.max(-Infinity, ...beside.filter((o) => o.cx < c.cx).map((o) => o.x2))), hi = Math.max(c.x2, Math.min(Infinity, ...beside.filter((o) => o.cx > c.cx).map((o) => o.x1)));
      const n = cuts.length - 1, cells: Rgba[] = [], inks: number[] = [];
      // The recognizer reads what it was trained on: horizontal glyphs. Vertical lettering draws the prolonged-sound mark
      // ー (Chinese: the dash) as a thin bar and the ellipsis as a column of dots; those it reads as 1, l, |, : or nothing.
      const kinds: string[] = [], sizes: [number, number][] = [], drops: number[] = [], taken: number[] = [], shapes: Thirds[] = [];
      for (let i = 0; i < n; i++) {
        const cell = blank(cellW, cellH, c.bg);
        const top = c.y1 + cuts[i]!, rows = Math.min(cuts[i + 1]! - cuts[i]!, cellH), dy = (cellH - rows) >> 1, sx = c.cx - (cellW >> 1);
        const heart = c.hearts.some((b) => (b[1] + b[3]) / 2 >= top && (b[1] + b[3]) / 2 < top + rows); // not tuned: the heart's centre lies in the cell
        let ix1 = cellW, ix2 = -1, iy1 = rows, iy2 = -1, ink = 0, run = 0, longest = 0, flooded = 0;
        const spans: ([number, number, number] | undefined)[] = [];
        for (let y = 0; y < rows; y++) {
          let any = false;
          for (let x = 0; x < cellW; x++) {
            const px = sx + x, py = top + y;
            if (px < lo || px >= hi || px < 0 || py < 0 || px >= img.w || py >= img.h) continue;
            if (deadFor(c, px, py)) { if (isInk(px, py, c.bg, c.sign)) flooded++; continue; }
            // the other side of the surface (the halo round the lettering) stays blank: the recognizer reads plain glyphs better
            if ((!c.sign || (grey(px, py) - c.bg) * c.sign >= 0) && !c.hearts.some((b) => px >= b[0] && px < b[2] && py >= b[1] && py < b[3])) cell.d.set(img.d.subarray((py * img.w + px) * 4, (py * img.w + px) * 4 + 4), ((y + dy) * cellW + x) * 4);
            if (isInk(px, py, c.bg, c.sign)) { any = true; ink++; ix1 = Math.min(ix1, x); ix2 = Math.max(ix2, x); iy1 = Math.min(iy1, y); iy2 = Math.max(iy2, y); const s = spans[y]; spans[y] = s ? [Math.min(s[0], x), Math.max(s[1], x), s[2] + 1] : [x, x, 1]; }
          }
          run = any ? run + 1 : 0;
          longest = Math.max(longest, run);
        }
        const bw = ix2 - ix1 + 1, bh = iy2 - iy1 + 1;
        shapes.push(ink > 0 ? thirds(Array.from({ length: bh }, (_, k): [number, number, number] | undefined => { const s = spans[iy1 + k]; return s && [s[0] - ix1, s[1] - ix1, s[2]]; }), bw) : { bars: 0 });
        sizes.push([bw, bh]);
        drops.push(ink > 0 ? baselineDrop(bw, bh, iy2 + dy, cellH, Math.min(cw, pitch)) : 0); // cw can exceed the pitch (merged columns, art in the x-projection): a glyph is never wider than its pitch
        // a bar is one unbroken stroke (unlike ！, a bar and a dot); dots are short specks spread down the cell
        kinds.push(heart ? "heart" : ink > 0 && bw <= BAR.thin * cw && bh >= BAR.tall * pitch && ink >= BAR.fill * bw * bh && longest === bh ? "bar"
          : ink > 0 && bw <= DOTS.thin * cw && bh >= BAR.tall * pitch && longest <= DOTS.run * pitch ? "dots" : "");
        cells.push(cell);
        inks.push(ink);
        taken.push(flooded);
      }
      // a bar the recognizer reads as a digit with confidence (BAR_DIGIT) is a real 1 (the prolonged-sound mark has no flag: it reads as a bar, ｌ or Ｉ)
      const digit = new Set<number>();
      // the cells side by side, `g` px apart, read as one strip; each character belongs to the cell its CTC timestep falls in. `per`: each cell's confidences
      const decode = async (g: number, put = cells, only?: RegExp) => {
        const sw = n * (cellW + g) + g, strip = blank(sw, cellH, c.bg);
        for (const [i, cell] of put.entries()) for (let y = 0; y < cellH; y++) strip.d.set(cell.d.subarray(y * cellW * 4, (y + 1) * cellW * 4), (y * sw + g + i * (cellW + g)) * 4);
        const text = Array.from({ length: n }, () => ""), per: Stat[] = Array.from({ length: n }, () => ({ sum: 0, n: 0 })), dig = new Set<number>();
        for (const [ch, x, v] of await recognize(strip, lang, undefined, only)) {
          const i = Math.max(0, Math.min(n - 1, Math.floor((x * sw - g / 2) / (cellW + g))));
          text[i] += ch;
          if (kinds[i] === "heart") continue; // a heart is read by its shape: what the recognizer makes of its cell (a rim, a neighbour's edge) is no glyph and no confidence
          tally(per[i]!, ch, v);
          if (v >= BAR_DIGIT && /^[0-9０-９]$/.test(ch)) dig.add(i);
        }
        return { text, per, dig };
      };
      // only a reading that is kept says a bar is a digit (`dig`): a retry's guess for a cell whose first reading stands changes nothing
      let { text: cell, per, dig } = await decode(gap);
      for (const i of dig) digit.add(i);
      // Latin set sideways in a column (letters turned 90° clockwise, running down it: a band name) is read by upright cells as kana.
      // The column stood on its side is read by the Latin recognizer; a run of at least three letters it is sure of (not counting
      // plain strokes, which a turned 一, 二 or 三 also reads as) is a candidate. Whether it is Latin is decided below, by the
      // kana reading of its cells, read above.
      const sideRuns: { a: number; b: number; read: [number, string, number][] }[] = [], latin = new Map<number, string>(), latinStat: Stat = { sum: 0, n: 0 }, sides: [number, number][] = [];
      // a run stands only where its cells average at most SIDEWAYS_KANA (below), so some cell of it does: where every cell reads surer, no run can stand and the column is not turned
      if (n > 0 && !ruby.has(c.source) && per.some((p) => p.sum <= SIDEWAYS_KANA * p.n)) {
        const cw0 = c.x2 - c.x1, len = c.y2 - c.y1, pad = Math.ceil(0.1 * cw0), turned = blank(len, cw0 + 2 * pad, c.bg);
        for (let y = 0; y < cw0; y++) for (let x = 0; x < len; x++) {
          const px = c.x2 - 1 - y, py = c.y1 + x;
          if (!deadFor(c, px, py) && (!c.sign || (grey(px, py) - c.bg) * c.sign >= 0)) turned.d.set(img.d.subarray((py * img.w + px) * 4, (py * img.w + px) * 4 + 4), ((y + pad) * len + x) * 4);
        }
        const at = (y: number) => Math.max(0, Math.min(n - 1, cuts.findLastIndex((k) => k <= y - c.y1)));
        for (const run of sidewaysRuns(await recognize(turned, "latin"), len, cw0)) {
          const slot = (x: number) => at(c.y1 + x * len), first = run[0], last = run.at(-1) ?? first;
          sideRuns.push({ a: slot(first[1]), b: slot(last[1]), read: run.map(([ch, x, v]): [number, string, number] => [slot(x), ch, v]) });
        }
      }
      // A run is Latin only where the kana reading of its cells is unsure (mean confidence at most SIDEWAYS_KANA): sure kana are never turned into letters.
      for (const { a, b, read } of sideRuns) {
        const v = per.slice(a, b + 1);
        if (v.reduce((s, p) => s + p.sum, 0) > SIDEWAYS_KANA * v.reduce((s, p) => s + p.n, 0)) continue;
        for (let i = a; i <= b; i++) {
          latin.set(i, "");
          cells[i] = blank(cellW, cellH, c.bg);
          inks[i] = 0; kinds[i] = "";
        }
        for (const [i, ch, p] of read) { latin.set(i, latin.get(i) + ch); latinStat.sum += p; latinStat.n++; latinStat.min = Math.min(latinStat.min ?? 1, p); }
        sides.push([c.y1 + cuts[a]!, c.y1 + cuts[b + 1]!]);
      }
      if (latin.size) { // read again, now the cells of the Latin runs are blank: their kana confidences are no part of the reading's
        ({ text: cell, per, dig } = await decode(gap));
        for (const i of dig) digit.add(i);
        for (const [i, t] of latin) cell[i] = t;
        if (stat) stat.sideways = true;
      }
      // A small kana floats in its cell (see baselineDrop) and is misread as a kanji there (kanji fill their cell): a small cell read as kanji (Japanese only) is read again with its glyph on the baseline, and that reading
      // stands when it differs, has the same number of characters (else CTC cut the glyph differently) and a surer weakest one (the same text keeps its first confidence: the flags rest on it).
      const small = cells.flatMap((_, i) => (drops[i] && !kinds[i] && !latin.has(i) && per[i]!.n && kanjiRead(cell[i]!, lang) ? [i] : []));
      if (small.length) {
        const lowered = (k: Rgba, drop: number) => { const o = blank(cellW, cellH, c.bg); o.d.set(k.d.subarray(0, (cellH - drop) * cellW * 4), drop * cellW * 4); return o; };
        const again = await decode(gap, cells.map((k, i) => (small.includes(i) ? lowered(k, drops[i]!) : k)));
        for (const i of small) if (again.text[i] !== cell[i] && again.per[i]!.n === per[i]!.n && (again.per[i]!.min ?? 0) > (per[i]!.min ?? 1)) {
          cell[i] = again.text[i]!; per[i] = again.per[i]!;
          if (again.dig.has(i)) digit.add(i); else digit.delete(i);
        }
      }
      // a flat, cell-wide glyph the recognizer is unsure of whose shape is a vertical bracket's is that bracket (see BRACKET): its cell's reading is no glyph and
      // no confidence, as a heart's. An opening bracket never ends a column and a closing one never starts it (a line cannot break there). A column that reads
      // nothing else is no bracket (strokes of art: 'SW' became '「' and lost its faint flag). Only a bracket with its partner in the reading stands (`keep`, from
      // `vertical`'s first pass: see `pairedBrackets`).
      for (const [i, shape] of shapes.entries()) {
        const glyph = lang === "japanese" && !kinds[i] && !latin.has(i) && unsureCell(per[i]!.min) ? bracketOf(shape, sizes[i]![0], sizes[i]![1], cw) : undefined;
        if (glyph && bracketFits(glyph, i, n) && cell.some((t, j) => t && j !== i) && (!keep || keep.has(`${c.order}:${i}`))) { kinds[i] = glyph; cell[i] = ""; per[i] = { sum: 0, n: 0 }; }
      }
      // CTC drops a glyph now and then, depending on the exact strip width ("てめぇ" read "てえ" at a gap of 0.35 pitch, "てめえ"
      // at 0.5, 0.6 and 0.2): a cell with real ink and no character is taken from another reading with different spacing
      const recovered = new Map<number, Stat>();
      let lost = cell.flatMap((t, i) => (!t && !kinds[i] && inks[i]! >= LOST.ink * cw * pitch ? [i] : []));
      for (const g of LOST.gaps) {
        if (!lost.length) break;
        const again = await decode(Math.round(g * pitch));
        for (const i of lost) { cell[i] = again.text[i]!; if (cell[i]) recovered.set(i, again.per[i]!); }
        lost = lost.filter((i) => !cell[i]);
      }
      // a Latin S in a cell shaped like a bar or dots, thin and as tall as the pitch, is a drawn tilde (see `waveCell`): its reading and confidence are no glyph's, as a heart's
      for (const [i, t] of cell.entries()) if (lang === "japanese" && !kinds[i] && !latin.has(i) && waveCell(t, sizes[i]!, cw, pitch)) { kinds[i] = "wave"; cell[i] = ""; per[i] = { sum: 0, n: 0 }; recovered.delete(i); }
      const own = per.reduce((s, p) => (absorb(s, p), s), { sum: 0, n: 0 } as Stat);
      if (latin.size) absorb(own, latinStat);
      // what `unsure` counts is what the column finally says: not a cell a shape replaced (a bar's guess 'l', dots), a cell recovered with its own reading
      const settled = settledStat(per, kinds, latin, recovered, digit);
      own.ul = settled.ul; own.doubts = settled.doubts; own.own = settled.own;
      // the ink of this column's x-span that the border flood took in rows [a, b) (see `floodedInk`)
      const past = (a: number, b: number) => floodedInk(Array.from({ length: Math.max(0, b - a) }, (_, i) => {
        let n = 0, x1 = c.x2, x2 = c.x1;
        for (let x = c.x1; x < c.x2; x++) if (deadFor(c, x, c.y1 + a + i) && isInk(x, c.y1 + a + i, c.bg, c.sign)) { n++; x1 = Math.min(x1, x); x2 = Math.max(x2, x); }
        return { n, x1, x2 };
      }), THIN * cw, DASH.min * cw);
      if (stat && unread(cell, inks, taken, kinds, LOST.ink * cw * pitch, [past(0, cuts[0]!), past(cuts[n]!, c.y2 - c.y1)])) stat.cut = true;
      for (const r of c.ruby) {
        // ponytail: separated kana only; touching/ambiguous glyph groups stay unannotated rather than inventing a reading.
        const rowInk: number[] = [];
        for (let y = r.y1; y < r.y2; y++) {
          let ink = 0;
          for (let x = r.x1; x < r.x2; x++) if (!deadFor(r, x, y) && isInk(x, y, r.bg, r.sign)) ink++;
          rowInk.push(ink);
        }
        const bands = rubyBands(rowInk, r.y1, r.g);
        if (bands.length && sides.some(([a, b]) => Math.min(b, bands.at(-1)![1]) - Math.max(a, bands[0]![0]) >= RUBY_BAND.latin * (bands.at(-1)![1] - bands[0]![0]))) { accepted.add(r); continue; } // ruby of a Latin run: no reading to add it to
        if (!bands.length) continue;
        const first = Math.floor((bands[0]![0] - c.y1 - phase) / pitch), last = Math.floor((bands.at(-1)![1] - 1 - c.y1 - phase) / pitch);
        if (first < 0 || last >= cell.length || !cell.slice(first, last + 1).every((t) => /^\p{Script=Han}+$/u.test(t))) continue;
        const reading = rubyGlyphs(bands, r.g) ? await annotation(img, bands, [r.x1, r.x2], r.g, r.bg, lang, true) : undefined;
        if (reading) {
          cell[last] += `(${reading})`;
          accepted.add(r);
        }
      }
      // Ruby the annotation check above rejected is read here as a column of its own, and unclear furigana comes out as
      // unrelated kanji that was then translated as dialogue. Ordinary narrow kana reads as surely as an annotation must.
      if (ruby.has(c.source) && !rubySure(own)) continue;
      if (stat) absorb(stat, own);
      owns[c.order] = own;
      const written: string[] = [], read = kanjiTwins(cell, sizes, cw);
      for (const [i, t] of read.entries()) {
        const bar = kinds[i] === "bar" && !(digit.has(i) && digitBar(written.join(""), read[i + 1] ?? ""));
        written.push(kinds[i] === "heart" ? "♥" : kinds[i] === "wave" ? "〜" : kinds[i] && BRACKETS.includes(kinds[i]!) ? kinds[i]! : bar ? (lang === "chinese" ? "—" : barGlyph(written.join("").replace(/\([^)]*\)$/, ""), read[i + 1] ?? "")) : kinds[i] === "dots" ? "…" : t);
      }
      const text = written.join("").trim();
      if (text) {
        out[c.order] = text;
        for (const [i, t] of written.entries()) for (const ch of t) if (BRACKETS.includes(ch)) seen.push({ order: c.order, i, ch, shaped: !!kinds[i] && BRACKETS.includes(kinds[i]!) });
      }
    }
    // a `junkLine` beside lines of Han or kana is strokes or dots misread: no line of the text
    if (out.some((t) => HAN_KANA.test(t))) for (const [i, t] of out.entries()) if (t && junkLine(t, owns[i]!)) out[i] = "";
    // a dash ― ending the text (see trailingDash)
    const dash = trailingDash(img, main, cw0, pitch0);
    if (dash !== undefined && out[dash]) out[dash] += lang === "chinese" ? "—" : "―";
    return { text: out.filter(Boolean).join("\n"), ruby: rubyBoxes };
  }

  /** `verticalPass`, then again without the brackets drawn from a shape (see BRACKET) that have no partner in the reading (see `pairedBrackets`): the cell keeps the reading it had. */
  async function verticalBrackets(img: Rgba, boxes: Row, lang: Lang, stat: Stat | undefined, force: boolean, valleys: boolean, grid: Grid): Promise<OcrResult | undefined> {
    const first: Stat = { sum: 0, n: 0 }, seen: Seen[] = [], r = await verticalPass(img, boxes, lang, first, force, valleys, undefined, seen, grid);
    seen.sort((p, q) => p.order - q.order || p.i - q.i);
    const paired = pairedBrackets(seen.map((b) => b.ch));
    if (seen.some((b, k) => b.shaped && !paired[k])) return verticalPass(img, boxes, lang, stat ?? { sum: 0, n: 0 }, force, valleys, new Set(seen.flatMap((b, k) => (b.shaped && paired[k] ? [`${b.order}:${b.i}`] : []))), [], grid);
    if (stat) { absorb(stat, first); if (first.sideways) stat.sideways = true; }
    return r;
  }
  /** The vertical reading of the crop. A crop with a column of lettering BIG_COLUMN times the width of the others' (a bold shout beside a paragraph: the glyph pitch of the crop is the paragraph's, and the bold glyphs, three times as tall, were cut into thirds)
   * is read twice, the second time with that column on its own size and pitch, and the reading with more confidence mass and a higher mean confidence wins (as for a leaning column, `readLeaning`, but mass alone took in junk glyphs of a column beside a column of dots): where the common grid read the columns right the second reading has neither. */
  async function vertical(img: Rgba, boxes: Row, lang: Lang, stat?: Stat, force = false, valleys = true): Promise<OcrResult | undefined> {
    const grid: Grid = { own: false, found: false }, one: Stat = { sum: 0, n: 0 }, r = await verticalBrackets(img, boxes, lang, one, force, valleys, grid);
    let won = r, kept = one;
    if (grid.found) {
      const two: Stat = { sum: 0, n: 0 }, alt = await verticalBrackets(img, boxes, lang, two, force, valleys, { own: true, found: true });
      if (alt && two.sum > one.sum && two.sum / two.n > one.sum / one.n) { won = alt; kept = two; } // not tuned: the reading with more confidence mass and a higher mean wins (ratio 1, see TILT_GAIN)
    }
    if (stat) { absorb(stat, kept); if (kept.sideways) stat.sideways = true; }
    return won;
  }

  /** Readings made on the rows path whose direction can still be questioned (see `readRows`): the retry, if it wins, replaces them. */
  const rowsRead = new WeakMap<OcrResult, () => Promise<Reread | undefined>>();
  /** CJK reading of the crop. Columns that lean (see `columnTilt`) are read stood upright as well, and the more confident reading
   * wins: a leaning column's boxes stagger and its cells take in the neighbouring glyphs (a narration box set at an angle read
   * as nothing), while a lean that isn't there reads worse upright. `levelled`: the crop was already levelled for its slant. */
  async function readLeaning(img: Rgba, rows: Row[], boxes: Row, lang: Lang, scale: number, stat: Stat | undefined, levelled: boolean, clean = true): Promise<OcrResult> {
    const own: Stat = { sum: 0, n: 0 }, flat = await readRows(img, rows, boxes, lang, own), lean = levelled ? 0 : columnTilt(img, boxes);
    let won = flat, kept = own, redo = rowsRead.get(flat), turned: { tilt: number } | undefined; // a later reading of the same lettering is turned as much
    if (lean) {
      const lv = level(img, lean), [lrows, , lboxes] = await lines(lv, scale), s: Stat = { sum: 0, n: 0 }, r = await readRows(lv, lrows, lboxes, lang, s);
      if (s.sum > own.sum) { won = { ...r, ruby: r.ruby.map((b) => unlevel(b, img, lv, lean)) }; turned = { tilt: lean }; kept = s; redo = undefined; } // not tuned: the reading with more confidence mass wins (ratio 1, see TILT_GAIN)
    }
    // The end of a column holds ink and read nothing, or the border flood took glyphs past it (see `unread`): the detector's box stopped inside that glyph (huge lettering is boxed badly at the usual scale, and a
    // box can end a pixel short of a column's last glyph at any size), and the flood took the rest of it. The crop is detected again at the coarser scale, which boxes such lettering whole; that reading, with the junk it added taken out (`tidied`), stands only where it adds glyphs at the ends of columns (`extended`)
    if (kept.cut && scale === 1 && won.text) {
      const [rows2, , boxes2] = await lines(img, RETRY_SCALE), s: Stat = { sum: 0, n: 0 }, r = await readRows(img, rows2, boxes2, lang, s);
      const text = tidied(won.text, r.text);
      if (extended(won.text, text)) {
        kept = text === r.text ? s : trimmed(s, r.text, text); // the glyphs `tidied` took out are no part of the reading's letters or doubts
        const { doubt: _, ...rest } = r, doubt = r.doubt === undefined ? undefined : doubtOf(kept);
        won = { ...rest, text, ...(doubt !== undefined && { doubt }) }; redo = rowsRead.get(r);
      }
    }
    if (clean) {
      const again = await cleanRead(img, lang, scale, levelled, kept, latinOnly(won.text), redo);
      if (again) { won = again.r; kept = again.stat; }
    }
    if (stat) absorb(stat, kept);
    return turned ? { ...won, ...turned } : won;
  }

  /**
   * `cleanRead`'s results by crop and arguments: the language probe, its retry at RETRY_SCALE and the page-language read each reach it for the same crop, and the
   * reading is deterministic. ponytail: only the last CLEAN_MEMO crops are kept, a page's crops are read within a few calls of each other.
   */
  const cleanMemo = new Map<string, Promise<Reread | undefined>>(), CLEAN_MEMO = 64; // not tuned: a cache size, not a decision
  /** Outlined lettering (light faces in a thick dark outline, or the reverse, over busy art; black glyphs in a thick white halo) that reads as garbage (`kept`: the reading's
   * confidence, under CLEAN_TRIGGER on average; or `latin`: a `latinOnly` text, however sure) is read again from the faces alone, drawn dark on white: the binarized art around them is what the first reading choked on. The faces
   * come two ways, `outlinedFaces` and `enclosedFaces` (a halo the lettering is inside), and a reading wins when `cleanWins` over the kept reading and the one before it. The kept
   * reading is the better of its rows and its columns (`redo`, the forced column read that `read` does next when no faces win): a halo's faces read as rows are confident in any order,
   * and would beat a columns reading that is right. */
  async function cleanRead(img: Rgba, lang: Lang, scale: number, levelled: boolean, kept: Stat, latin: boolean, redo?: () => Promise<Reread | undefined>): Promise<Reread | undefined> {
    if (kept.n && kept.sum / kept.n >= CLEAN_TRIGGER && !latin) return undefined;
    let h = 2166136261; // FNV-1a over the crop's bytes
    for (let i = 0; i < img.d.length; i++) h = Math.imul(h ^ img.d[i]!, 16777619);
    const key = `${img.w}x${img.h}:${h >>> 0}:${lang}:${scale}:${levelled}:${kept.sum}/${kept.n}:${latin ? 1 : 0}:${redo ? 1 : 0}`;
    let once = cleanMemo.get(key);
    if (!once) {
      if (cleanMemo.size >= CLEAN_MEMO) cleanMemo.delete(cleanMemo.keys().next().value!);
      cleanMemo.set(key, (once = facesRead(img, lang, scale, levelled, kept, latin, redo)));
    }
    const got = await once;
    if (!got) return undefined;
    // a fresh copy for each caller, still registered for its forced column retry (`rowsRead` is keyed by the reading object)
    const r = { ...got.r }, retry = rowsRead.get(got.r);
    if (retry) rowsRead.set(r, retry);
    return { r, stat: { ...got.stat } };
  }
  async function facesRead(img: Rgba, lang: Lang, scale: number, levelled: boolean, kept: Stat, latin: boolean, redo?: () => Promise<Reread | undefined>): Promise<Reread | undefined> {
    // the columns retry (`redo`) can only raise the bar, so it is read for the first faces reading that passes the kept one: a crop whose faces all read under it never pays for it here
    let won: Reread | undefined, bar = kept.sum, floor = bar, barred = false;
    for (const faces of [outlinedFaces(img), enclosedFaces(img)]) {
      if (!faces) continue;
      const [rows, , boxes] = await lines(faces, scale), s: Stat = { sum: 0, n: 0 }, r = await readLeaning(faces, rows, boxes, lang, scale, s, levelled, false);
      const wins = () => cleanWins(s, r.text, latin && !won && count(r.text, HAN_KANA_ALL) >= ORDER_GLYPHS && s.sum * kept.n >= kept.sum * s.n ? 0 : bar, won && { stat: won.stat, floor });
      if (!wins()) continue;
      if (!barred) {
        barred = true;
        const columns = await redo?.();
        if (columns) latin = false; // the columns read lettering: the faces have its mass to beat
        bar = floor = Math.max(bar, columns?.stat.sum ?? 0);
      }
      if (wins()) { won = { r, stat: s }; bar = s.sum; }
    }
    return won;
  }
  /** The text lines of a crop, after rotating it level when its lines slant by more than LEVEL_SLANT (see `lines`): upright detection of slanted lines overlaps
   * their neighbours. `img` is the crop as read (the rotated one when `tilted`), `back` takes a reading's furigana boxes back to the original crop. */
  async function upright(source: Rgba, scale: number) {
    let img = source, [rows, slant, boxes] = await lines(img, scale);
    const tilted = Math.abs(slant) > LEVEL_SLANT, score = tilted ? sharpness(img, boxes, false) : undefined;
    // the ink must agree before the English is turned as well: dots that end a level line pull its component's axis down
    const turned = score && score(slant) > TILT_GAIN * score(0) ? { tilt: slant } : {};
    if (tilted) [rows, , boxes] = await lines((img = level(source, slant)), scale);
    const back = (r: OcrResult): OcrResult => (tilted ? { ...r, ...turned, ruby: r.ruby.map((b) => unlevel(b, source, img, slant)) } : r);
    return { img, rows, boxes, tilted, back };
  }

  /** Text of one crop (RGBA), lines joined with \n. Each row is recognized as one strip (words of a row come back as
   * separate boxes; one run per word made a many-line Spanish bubble ~20 recognizer runs). The Korean model rarely
   * emits spaces in tight lettering ("나 이동운" came out "나이동운", read as a name), so a space also goes wherever the
   * text crosses the gap between two of the row's word boxes (`wordGaps`: boxes that still overlap after the unclip are one word the detector split, and no space goes before closing
   * punctuation: it put "PREOCUP AN", "CUER DA", "ENTRENA DOR", "MOD E" and "VAYA. .." into Spanish and Latin readings; never in Chinese or Japanese). Tilted text (stream chat,
   * phone UI) is rotated level and detected again first: upright crops of slanted lines overlap their neighbours and
   * read as nothing. */
  async function read(img: Rgba, lang: Lang, stat?: Stat, scale = 1): Promise<OcrResult> {
    if (lang === "korean") {
      const got = await korean(img);
      // letters or digits without any Hangul are no Korean reading: the net never gives a page a text of another script. The Latin recognizer reads such a crop (a page
      // nothing voted on is read as Korean first, and it is from this reading that it turns out Latin), and only a word counts: off art it reads "6", "Im", ") o"
      if (/[\p{L}\p{N}]/u.test(got.r.text) && !/\p{Script=Hangul}/u.test(got.r.text)) {
        const own: Stat = { sum: 0, n: 0 }, r = await read(img, "latin", own, scale);
        if (!latinStands(r.text, got.r.text)) return { text: "", ruby: [] };
        if (stat) absorb(stat, own);
        return r;
      }
      if (stat) absorb(stat, got.stat);
      return got.r;
    }
    const { img: lv, rows, boxes, tilted, back } = await upright(img, scale);
    const first = cjk(lang) ? await readLeaning(lv, rows, boxes, lang, scale, stat, tilted) : await readRows(lv, rows, boxes, lang, stat);
    const again = await rowsRead.get(first)?.(), r = again?.r ?? first;
    // Tight vertical columns can merge into a wide blob at the detector's usual scale. Retry only an empty CJK read.
    return back(r.text || scale !== 1 || !cjk(lang) ? r : await read(lv, lang, stat, RETRY_SCALE));
  }
  async function readRows(img: Rgba, rows: Row[], boxes: Row, lang: Lang, stat?: Stat): Promise<OcrResult> {
    if (cjk(lang)) {
      const own: Stat = { sum: 0, n: 0 }, v = await vertical(img, boxes, lang, own);
      if (stat) absorb(stat, own);
      if (v !== undefined) return flagged(v, own, lang, true);
    }
    const out: string[] = [], own: Stat = { sum: 0, n: 0 };
    // The Latin and Korean dictionaries have no ♥ (a heart reads as O, or as nothing): hearts are found by shape, blanked out of
    // the line and written back where they stood. A heart belongs to the row it sits on (or ends).
    const spans = rows.map((row) => [Math.min(...row.map((b) => b[0])), Math.min(...row.map((b) => b[1])), Math.max(...row.map((b) => b[2])), Math.max(...row.map((b) => b[3]))].map(Math.round) as [number, number, number, number]);
    const hearts = cjk(lang) || !spans.length ? [] : heartBoxes(img, median(spans.map((s) => s[3] - s[1])));
    const owner = hearts.map((b) => heartOwner(b, spans, spans.map((s) => s[3] - s[1]), false));
    // Furigana over lettering (3804万円 with まんえん above 万円): a row that `rubyRow` finds over a larger one is a candidate, and is furigana only where its kana read as an annotation (`annotation`: every glyph one sure kana,
    // `rubyGlyphs`) over Han characters of the base row; then it is written after them (万円(まんえん)), its box is reported (erased with the lettering) and its row is no line and no part of the crop's confidence. A candidate
    // that does not pass is an ordinary row, read and counted as any other (a title over a subtitle, a sign line, a row of scribble).
    const cands = new Map<number, RubyRun & { base: number }>();
    if (lang === "japanese") for (const [ri, s] of spans.entries()) {
      for (const [base, b] of spans.entries()) { // the nearest larger row below it that it lies over
        const run = b[1] > s[1] && boxH(b) > boxH(s) ? rubyRow(img, s, b) : undefined;
        if (run) { cands.set(ri, { ...run, base }); break; }
      }
    }
    const texts: string[] = [], marks: { at: number; c: string; x: number }[][] = [], stats: Stat[] = [];
    /** Row `ri` read; `blanked`: furigana boxes over it that reach into its box (the detector's margin) and are not its ink. */
    const readRow = async (ri: number, blanked: Box[]) => {
      const row = rows[ri]!, st: Stat = { sum: 0, n: 0 }, ms: { at: number; c: string; x: number }[] = [];
      const [x1, y1, x2, y2] = spans[ri]!;
      if (x2 - x1 < 4 || y2 - y1 < 4) return { text: "", ms, st }; // not tuned: a row under 4 px a side is no line the recognizer can read (degenerate-size guard)
      const gaps = cjk(lang) ? [] : wordGaps(row, x1, x2);
      const line = cut(img, x1, y1, x2, y2), mine = hearts.filter((_, i) => owner[i] === ri), at: number[] = [];
      for (const box of blanked) {
        const bg = borderBg((x, y) => luma(line.d, y * line.w + x), 0, 0, line.w, line.h, false);
        for (let y = Math.max(0, box.y1 - y1 - 1); y < Math.min(line.h, box.y2 - y1 + 1); y++) for (let x = Math.max(0, box.x1 - x1 - 1); x < Math.min(line.w, box.x2 - x1 + 1); x++) line.d.fill(bg, (y * line.w + x) * 4, (y * line.w + x) * 4 + 3);
      }
      if (mine.length) {
        const bg = borderBg((x, y) => luma(line.d, y * line.w + x), 0, 0, line.w, line.h, false); // top and bottom edges only: a line's sides may be art
        for (const b of mine) {
          at.push(((b[0] + b[2]) / 2 - x1) / (x2 - x1));
          const pad = Math.max(2, Math.round(HEART_GLOW * (b[3] - b[1]))); // a glow round the heart reads as a letter too; not tuned: 2 px, the least pad
          for (let y = Math.max(0, b[1] - y1 - pad); y < Math.min(line.h, b[3] - y1 + pad); y++) for (let x = Math.max(0, b[0] - x1 - pad); x < Math.min(line.w, b[2] - x1 + pad); x++) line.d.fill(bg, (y * line.w + x) * 4, (y * line.w + x) * 4 + 3);
        }
        at.sort((a, b) => a - b);
      }
      let text = "", g = 0, h = 0;
      const heart = () => { text += "♥"; h++; };
      for (const [c, x] of await recognize(line, lang, st)) {
        while (h < at.length && at[h]! < x) heart();
        let crossed = false;
        while (g < gaps.length && x > gaps[g]!) { g++; crossed = true; }
        if (crossed && text && !text.endsWith(" ") && c !== " " && !CLOSING.test(c)) text += " "; // a space where the text crosses a gap between two word boxes
        text += c;
        ms.push({ at: text.length, c, x: x1 + x * (x2 - x1) });
      }
      while (h < at.length) heart();
      return { text, ms, st };
    };
    const boxesOver = (ri: number, only?: Set<number>) => [...cands].filter(([k, r]) => r.base === ri && (!only || only.has(k))).map(([, r]) => r.box);
    for (const ri of rows.keys()) {
      const r = await readRow(ri, boxesOver(ri));
      texts[ri] = r.text; marks[ri] = r.ms; stats[ri] = r.st;
    }
    const underRun = (run: RubyRun & { base: number }, ms: { at: number; c: string; x: number }[]) => {
      // the characters under the run: its span, widened to a glyph of the base row (the row's height) where it is narrower (a ruby of one or two kana over one character; the recognizer places a character only about)
      const [a, b] = [run.bands[0]?.[0] ?? 0, run.bands.at(-1)?.[1] ?? 0], half = Math.max(b - a, boxH(spans[run.base]!)) / 2;
      return ms.filter((m) => Math.abs(m.x - (a + b) / 2) < half);
    };
    const accepted = new Map<number, string>(); // candidate row -> its reading
    for (const [ri, run] of cands) {
      const under = underRun(run, marks[run.base]!);
      const reading = rubyGlyphs(run.bands, run.g) && under.length && under.every((m) => /^\p{Script=Han}$/u.test(m.c)) ? await annotation(img, run.bands, [run.box.y1, run.box.y2], run.g, run.bg, lang, false, true) : undefined;
      if (reading) accepted.set(ri, reading);
    }
    // a base row read with a candidate's ink blanked that was refused is read again with only the accepted furigana blanked (none: as any row)
    for (const base of new Set([...cands.values()].map((r) => r.base))) {
      if ([...cands].some(([k, r]) => r.base === base && !accepted.has(k))) {
        const r = await readRow(base, boxesOver(base, new Set(accepted.keys())));
        texts[base] = r.text; marks[base] = r.ms; stats[base] = r.st;
      }
    }
    const notes = new Map<number, [number, string][]>(); // where each annotation goes in its base row's text
    const rubyBoxes: Box[] = [], done = new Set<number>();
    for (const [ri, reading] of accepted) {
      const run = cands.get(ri)!, under = underRun(run, marks[run.base]!);
      if (!under.length) continue; // the re-read lost them: the furigana stays unannotated and unerased
      rubyBoxes.push(run.box); done.add(ri);
      notes.set(run.base, [...(notes.get(run.base) ?? []), [under.at(-1)!.at, `(${reading})`]]);
      texts[ri] = "";
    }
    // a refused candidate, or any other row, counts in the crop's confidence as read; accepted furigana is no part of it
    for (const ri of rows.keys()) if (!done.has(ri)) absorb(own, stats[ri]!);
    // in Chinese and Japanese a `junkLine` beside lines of Han or kana is no line either
    if (cjk(lang) && texts.some((t) => HAN_KANA.test(t))) for (const [ri, t] of texts.entries()) if (junkLine(t, stats[ri]!)) texts[ri] = "";
    for (const [ri, put] of notes) for (const [at, note] of put.sort((a, b) => b[0] - a[0])) texts[ri] = texts[ri]!.slice(0, at) + note + texts[ri]!.slice(at);
    for (const text of texts) if (text.trim()) out.push(text.trim());
    const result = flagged({ text: out.join("\n"), ruby: rubyBoxes }, own, lang, false);
    if (cjk(lang) && boxes.length) {
      let retry: Promise<Reread | undefined> | undefined; // read once: `cleanRead` asks for it too
      rowsRead.set(result, () => retry ??= (async () => {
        // Columns set so tight that the detector joined them into row-like boxes read as rows: right characters, transposed.
        // A reading is no evidence of its own direction (each glyph reads as confidently in the wrong order), so rows keep the
        // crop unless they read poorly and the columns clearly read better, with a column holding more than one glyph.
        // nor do `scraps` stand by confidence: they may be dots or strokes
        if (rowsStand(own) && !scraps(result.text)) return undefined;
        const alt: Stat = { sum: 0, n: 0 }, v = await vertical(img, boxes, lang, alt, true);
        if (!v?.text || !columnsWin(own, alt, v.text, result.text)) return undefined;
        return { r: flagged(v, alt, lang, true), stat: alt };
      })());
    }
    if (stat) absorb(stat, own);
    return result;
  }

  /** Which language a crop is in: all three recognizers read it (the line detector runs once) and the one whose
   * characters are read most confidently wins. A recognizer that doesn't know the script emits little, at low
   * confidence: on the fixtures a Korean crop scores 25 from the Korean model against 0.4 (CJK) and 1.3 (Latin), a
   * Chinese or Japanese one 20 against under 1, while Spanish is read well by all three (the Latin one best). The winner's
   * reading is the text `read` would return for that language, so it comes back with the id (`<lang>\n<text>`) and the
   * caller needn't read the crop again. Chinese is read with the Japanese settings here (the vertical-bar mark differs),
   * so it comes back as its bare id. */
  async function script(source: Rgba, scale = 1): Promise<OcrResult> {
    const { img, rows, boxes, tilted, back } = await upright(source, scale);
    const reads = {} as Record<"korean" | "latin" | "cjk", Reading & { ruby: Box[]; tilt?: number; weak?: true; garbled?: true; faint?: true; doubt?: number }>;
    let redo: (() => Promise<Reread | undefined>) | undefined, cjkStat: Stat = { sum: 0, n: 0 };
    // Korean is our own net's reading of the crop as given, and takes part only where Hangul are at least half its letters and digits: it reads other scripts too, and
    // its confidence in them is no evidence of any language
    // a Korean net that fails leaves Korean out: the other two still name the language
    let failed: { e: unknown } | undefined;
    const got = await korean(source).catch((e): Awaited<ReturnType<typeof korean>> => { failed = { e }; console.warn("korean reader failed", e); return { r: { text: "", ruby: [] }, stat: { sum: 0, n: 0 }, line: 0 }; }), hangul = count(got.r.text, /\p{Script=Hangul}/gu), others = count(got.r.text, /[\p{L}\p{N}]/gu) - hangul;
    for (const [model, lang] of [["latin", "latin"], ["cjk", "japanese"]] as const) {
      // only the CJK reading stands leaning columns upright: Latin keeps the crop as it is
      const stat: Stat = { sum: 0, n: 0 }, r = model === "cjk" ? await readLeaning(img, rows, boxes, lang, scale, stat, tilted, false) : await readRows(img, rows, boxes, lang, stat);
      if (model === "cjk") { redo = rowsRead.get(r); cjkStat = stat; }
      reads[model] = { ...r, score: stat.sum, min: stat.min };
    }
    // ...or where a line of it is surely Korean alone (an English word over a Korean sentence) and the CJK recognizer read less in its own scripts (it reads the English beside them too)
    const asKorean = (cjkRead: Stat) => (hangul && (hangul >= others || got.line > (cjkRead.own ?? 0)) ? { ...got.r, score: got.stat.sum, min: got.stat.min } : { text: "", ruby: [], score: 0 });
    reads.korean = asKorean(cjkStat);
    let lang = pickLang(reads), cleaned: Reread | undefined;
    // the faces-only reading (see `cleanRead`) is tried when the CJK reading is the one that could win: its lettering may be what
    // made the crop read as nothing, so the language is decided again with it
    if (lang === "" || lang === "japanese") {
      cleaned = await cleanRead(img, "japanese", scale, tilted, cjkStat, latinOnly(reads.cjk.text), redo);
      if (cleaned) { reads.cjk = { ...cleaned.r, ...(reads.cjk.tilt !== undefined && { tilt: reads.cjk.tilt }), score: cleaned.stat.sum, min: cleaned.stat.min }; reads.korean = asKorean(cleaned.stat); lang = pickLang(reads); }
    }
    if (!lang && scale === 1) return back(await script(img, RETRY_SCALE));
    // nothing named a language and Korean was never asked: an error, not an empty reading, which the page would keep
    if (!lang && failed) throw failed.e;
    if (lang === "" || lang === "chinese") return { text: lang, ruby: [], ...(lang && { mass: reads.cjk.score, letters: count(reads.cjk.text, /\p{L}/gu) }) };
    const r = reads[lang === "japanese" ? "cjk" : lang];
    const again = lang === "japanese" && !cleaned ? await redo?.() : undefined, { text, ruby, weak, garbled, faint: dim, doubt } = again?.r ?? r;
    return back({ text: `${lang}\n${text}`, ruby, ...(r.tilt !== undefined && { tilt: r.tilt }), mass: again?.stat.sum ?? r.score, ...(weak && { weak }), ...(garbled && { garbled }), ...(dim && { faint: dim }), ...(doubt !== undefined && { doubt }) });
  }

  /** Builds the line detector and `lang`'s recognizer now (a worker does it at boot), so the first crop doesn't wait for them.
   */
  const warm = (lang?: Lang) => Promise.all([det(), ...(lang === "korean" ? [spotterOf()] : lang ? [recOf(lang)] : [])]).then(() => undefined);
  /** `lang: "auto"` returns the language id of the crop's text (or "") with its reading, instead of just its text, see `script`. */
  return Object.assign((img: Rgba, lang: Lang | "auto"): Promise<OcrResult> => (lang === "auto" ? script(img) : read(img, lang)), { warm });
}

export type Reading = { text: string; score: number; min?: number };
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
/**
 * One clearly recognized glyph cannot reach the two-character mass floor (PICK_FLOOR): it names its script when its weakest glyph reads at least SINGLE_GLYPH_MIN
 * and every other model's mass is at most SINGLE_GLYPH_LEAD of its own (one-letter Latin/art guesses read unsure or are shared).
 */
const SINGLE_GLYPH_MIN = 0.83, SINGLE_GLYPH_LEAD = 0.25;
/**
 * Every other test is relative: a model wins the language when its mass is at least PICK_SHARE of the best model's, with at least PICK_LETTERS letters of its
 * script to show, and no model wins below the mass floor PICK_FLOOR (two characters' worth of probability).
 */
const PICK_SHARE = 0.8, PICK_FLOOR = 1.5, PICK_LETTERS = 2;
/** The least letters of a Latin reading that stands in for a Korean one (see `read`). */
const LATIN_WORD = 3;
/** Whether the Latin reading of a crop the Korean net found no Hangul in stands: it holds a word, or the two readers agree on two letters or digits or more (a bubble
 * that says "911"), or on its digits. */
export function latinStands(latin: string, ours: string): boolean {
  if (count(latin, /\p{L}/gu) >= LATIN_WORD) return true;
  return [/[^\p{L}\p{N}]/gu, /\P{N}/gu].some((drop) => {
    const a = latin.replace(drop, "").toLowerCase();
    return a.length >= 2 && a === ours.replace(drop, "").toLowerCase();
  });
}
/** A line of Hangul alone names a crop Korean beside more Latin letters (`koreanLine`) with this many whole syllables, read this surely on average: fewer or fainter are strokes of art. */
const KOREAN_LINE = { syllables: 3, sure: 0.8 };
/** The confidence mass of the surest line of `rows` that is Hangul alone, 0 without one. */
export const koreanLine = (rows: { c: string; p: number }[][]) => rows.reduce((most, r) => {
  const said = r.filter((s) => /[\p{L}\p{N}]/u.test(s.c)), mass = said.reduce((sum, s) => sum + s.p, 0);
  return said.length >= KOREAN_LINE.syllables && said.every((s) => /[가-힣]/u.test(s.c)) && mass >= said.length * KOREAN_LINE.sure ? Math.max(most, mass) : most;
}, 0);
/** Language from the three recognizers' readings of one crop (`score`: sum of the probabilities of its characters);
 * "" when none reads as anything. Hangul wins only if the Korean model reads it best, kana make Japanese, Han
 * characters alone Chinese, and Latin letters Latin: Han characters alone are no sign of Japanese (Korean crops read as
 * Han garbage in the CJK model: that is why confidence, not character counts, decides). */
export function pickLang(r: Record<"korean" | "latin" | "cjk", Reading>): Lang | "" {
  const best = Math.max(r.korean.score, r.latin.score, r.cjk.score);
  for (const [model, lang, script] of [
    ["korean", "korean", /\p{Script=Hangul}/u],
    ["cjk", "japanese", /[\p{Script=Hiragana}\p{Script=Katakana}]/u],
    ["cjk", "chinese", /\p{Script=Han}/u],
  ] as const) {
    const candidate = r[model];
    if (count(candidate.text, /\p{L}/gu) === 1 && script.test(candidate.text) && (candidate.min ?? candidate.score) >= SINGLE_GLYPH_MIN
      && Object.entries(r).every(([key, value]) => key === model || value.score <= candidate.score * SINGLE_GLYPH_LEAD)) return lang;
  }
  if (best < PICK_FLOOR) return "";
  // loose jamo (ㅎㅎㅎ) without one whole syllable are also what おおお looks like to the Korean net, at any score: they are Korean only where the kana do not read as well
  const hangul = count(r.korean.text, /\p{Script=Hangul}/gu) >= PICK_LETTERS && r.korean.score >= PICK_SHARE * best;
  if (hangul && /[가-힣]/u.test(r.korean.text)) return "korean";
  if (r.cjk.score >= PICK_SHARE * best && count(r.cjk.text, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu) >= PICK_LETTERS) return "japanese";
  if (hangul) return "korean";
  // a Latin screen with two Han names in it is no Chinese: where the Latin recognizer read more than the CJK one, Han must be half the letters
  const han = count(r.cjk.text, /\p{Script=Han}/gu);
  if (r.cjk.score >= PICK_SHARE * best && han >= PICK_LETTERS && (r.cjk.score > r.latin.score || 2 * han >= count(r.cjk.text, /\p{L}/gu))) return "chinese";
  if (r.latin.score >= PICK_SHARE * best && count(r.latin.text, /\p{L}/gu) >= PICK_LETTERS) return "latin";
  return "";
}
