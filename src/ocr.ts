// On-device OCR: PP-OCRv5 mobile (Apache-2.0) line detector + Korean, Latin (Spanish) or CJK (Chinese and Japanese: one
// recognizer for simplified, traditional and kana) recognizer, single-thread WASM inside detector-worker.ts. Replaced the vision-model reader: same accuracy on
// 60 bubbles (Korean 11.7% vs 12.4% character error, Spanish 11.8% vs 11.2%) in 0.15–0.25 s per bubble instead of a
// 1.1–3 s network round trip.
import * as ort from "onnxruntime-web/wasm";
import { exclusive } from "./ort-wasm";
import { components, exterior, filled, median, outlinedLetters, type Box } from "./pixels";
import { cjkLine, cut, level, resize, unlevel, type Rgba } from "./resample";
import { UNSURE_FLOOR } from "./unsure";

export type Lang = "korean" | "latin" | "japanese" | "chinese";
/** A furigana column's box in crop pixels and, when no annotation was made of it here, `base`: the kanji it stands beside (`withMangaOcr` reads the column and writes the reading after them). */
export type Furigana = Box & { base?: string };
/** `text`: lines joined with \n (with `"auto"`: the language id, then optionally \n and the text). `ruby`: the boxes, in
 * crop pixels, of small kana columns set beside a vertical base column (furigana), whether read as an annotation or not:
 * lettering the translation replaces, so its erase must take them too. `mass` (`"auto"` only, when a language was named): the confidence
 * mass of the winning reading, the sum of its characters' probabilities: how much was read, and how surely (the page language vote weighs probes by it).
 * `letters` (`"auto"`, a Chinese reading only): its letter count, since that reading comes back as the bare id without its text. `span`: a crop read in windows (`manga-ocr.ts` `windows`) took
 * its text from the windows from `span[0]` to `span[1]`, in crop pixels along the crop's long side: the rest of the crop (a logo, a date) was not read, so it is none of the reading's lettering. */
export type OcrResult = { text: string; ruby: Furigana[]; mass?: number; letters?: number; weak?: true; rows?: true; short?: true; garbled?: true; faint?: true; doubt?: number; span?: [number, number] };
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
/** Whether a bar the recognizer reads as a digit surely (`BAR_DIGIT`) is that digit: not when it follows kana and no digit or kanji (a counter: 1人) follows it in the column, where it is the prolonged-sound mark that ends a drawn-out
 * call (ん― read ん1: a numeral never ends a column after a kana). `before`: the column's text so far, `after`: the next cell's reading. The sweep holds no such bar (it reads no digit-bar after a kana), so no nearest pass or fail.
 * Tests: ocr.test.ts "a bar read as a 1 after kana ends the column as ー". */
export const digitBar = (before: string, after: string) => !/[\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(before.replace(/\([^)]*\)$/, "")) || /^[\p{Script=Han}0-9０-９]/u.test(after);
/** The recognizer reads カ for the kanji 力 whenever katakana follow it (全力フェラ → 全カフェラ: alone, or between kanji, it says 力 at
 * 0.99-1.0, so its scores and alternates cannot tell; its context decides). Fonts draw kana smaller than kanji: on the fixtures カ's ink
 * is 0.74–0.82 of the column width `cw` wide and 0.83–0.87 tall, 力's 0.91 and 0.96–1.0. So a カ right after a kanji, as large as the
 * column's em-sized kanji (`sizes`: ink width, height of each cell), is 力: at least KANJI_AS_LARGE of the widest kanji, which itself is em-sized.
 * KANJI_AS_LARGE 0.9 sits 2% under the nearest pass and about 6% over the nearest fail, inside the 10% the cut-offs should keep. The 512-page sweep holds
 * only two カ after a kanji (ja-fix p12 全力, ja-b1 p138 魔力: 0.92 and 0.955 of the widest kanji, both are 力; without the rule both read カ), and no real
 * カ after a kanji to measure the fail side. The next kana's size as the reference does not separate them either (one of the two 力 is 0.96 of the next kana, が).
 * ponytail: カ only; ロ/口, エ/工, ニ/二, ト/卜 show no such size gap on the fixtures (or no kanji twin occurs), add them when a case does.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * KANJI_AS_LARGE: ja-fix pass 6.1% / fail none from the cut, validation 2.2% / none; -10% / +10% change 0 / 2 pages' readings, off 2.
 * KANJI_AS_LARGE.column: ja-fix pass 6.3% / fail none from the cut, validation 16% / none; -10% / +10% change 0 / 1 pages' readings, off 0. */
const KANJI_AS_LARGE = 0.9;
export function kanjiTwins(cell: string[], sizes: [number, number][], cw: number): string[] {
  const han = (t: string | undefined) => /^\p{Script=Han}$/u.test(t ?? "");
  const ref = sizes.filter((_, i) => han(cell[i])), w = Math.max(0, ...ref.map((s) => s[0])), h = Math.max(0, ...ref.map((s) => s[1]));
  return cell.map((t, i) => (t === "カ" && han(cell[i - 1]) && w >= KANJI_AS_LARGE * cw && sizes[i]![0] >= KANJI_AS_LARGE * w && sizes[i]![1] >= KANJI_AS_LARGE * h ? "力" : t));
}
/** A Japanese reading by the vertical-column path is `weak` when its weakest glyph is below this probability (a rows reading of a tall crop is `weak` at any confidence, see `flagged`): background.ts re-reads `weak` crops with
 * manga-ocr (~27% of bubbles). Chosen on 35 hand-picked bubbles. On the 512-page OCR sweep (2381 vertical readings) 138 lie within ±10% of it, real
 * lettering on both sides (0.364 クッソがあああ…, 0.422 似合ってねーよ): the readings form a continuum, the cut only decides which bubbles pay for a re-read.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * WEAK: ja-fix pass 1.1% / fail 0.3% from the cut, validation 1.0% / 0.4%; -10% / +10% change 16 / 27 pages' readings, off 87. */
const WEAK = 0.4;
/** `garbled`: scribble, not lettering. At least GARBLED_LETTERS letters were recognized and none read at GARBLED_PEAK or more: even poor
 * handwriting has a letter the recognizer is sure of, while a bubble of overlapping hand-drawn strokes (a drawn sound effect read as
 * "像地「ができ。") never does. A reading by a non-Latin recognizer that also holds a Latin letter needs GARBLED_SURE sure letters instead of one: strokes misread as Latin letters are the
 * commonest scribble reading (see `stray`), and one lucky glyph then passes the test (ja-fix p39's ヒュルルルッ read "世定作y": 世 at 0.99 by chance, the other three at 0.29,
 * and manga-ocr read it as a fluent "いちほんとか" at 0.18; p72's strokes "MVレY", Y at 0.82; a drawing of meat "MWWN", ja-b2 p11's stick figure "に」|37八|こí").
 * A one-sure-letter reading without a Latin letter stays lettering: ja-b1 p105's bold あぁッ……!? read "ッミユン" (ミ at 0.92) is a real line, and ja-b2 p29's
 * "俺巴隆技處修" (俺 at 0.96, manga-ocr "俺のことをナメるなよ!" at 0.96) too; neither has a sure-letter or Latin-letter count that tells it from a scribble, so only the Latin letter does.
 * Fewer letters is no evidence: a one- or two-kana gasp in bold lettering reads as unsurely as a scribble. A weak
 * reading of fewer letters is `short`: manga-ocr's own doubt of its reading completes the evidence (manga-ocr.ts MANGA_DOUBT: ja-fix p22's balloon of
 * strokes read "正く", the surest letter 0.64, and manga-ocr "じゃ、" at 0.07).
 * Sweep (1946 readings with ≥4 letters): 14 within ±10% of 0.6, nearest below 0.579 "MF。ao", above 0.605 "，悉|電：影|菜洋·": all garbage, a continuum.
 * GARBLED_SURE 2: a count of letters, so no margin in percent. The 512-page survey (the 15 distinct Japanese-path readings of four letters or more with exactly one sure letter): the 7 with a Latin
 * letter are junk or already dropped (the four above, ja-b2 p13 "霓溫|ru" and "川碧宝清|r|2", where manga-ocr's 0.41 still replaces the first, ja-b1 p45 "cTa|只" by `unsureRows`, and a
 * Chinese page's reading that ends Chinese); the 8 without one hold the two real lines above. Nearest keep, two sure letters with a Latin letter: ja-b2 p13 "mg宝清|0|人て" (m 0.74, 宝 0.90).
 * Tuning: ja-fix p39 (the sound effect) and p72; the rest are validation.
 * `faint` (every recognizer; it was Japanese alone until a Korean guess kept a lone "공" at 0.27 for a hand-drawn ごぁ……, ja-b1 p4): the same scribble read smaller or recompressed, where the recognizer finds a stray glyph or two instead of five
 * ("之", "c", "VC2Y" at 0.5x): a letter, none above GARBLED_FAINT. That much is also what a bold gasp the recognizer cannot read looks like
 * (誰だテメー read "襲文" at 0.22), so it is only evidence together with the size of the crop (pipeline.ts FAINT_SCRIBBLE), or with a page whose language nothing voted (pipeline.ts `readPage`).
 * GARBLED_FAINT 0.35: tuned on ja-fix p69 (its scribble's best glyph "之" at 0.27) and shrunk copies of p68/p69. Sweep (2865 readings with a letter):
 * 52 within ±10%, nearest 0.346 "分'" and 0.35 "EE". At 0.4 a real "ふむ……" (0.39) and a drawn あぁぁ effect turn faint: kept at 0.35.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * GARBLED_LETTERS: ja-fix pass 0.0% / fail 25% from the cut, validation 0.0% / 25%; -10% / +10% change 0 / 0 pages' readings, off 59.
 * GARBLED_PEAK: ja-fix pass 1.4% / fail 8.5% from the cut, validation 1.3% / 0.4%; -10% / +10% change 2 / 5 pages' readings, off 6 (measured when it was the cut on the surest letter; now it only says which letters count as sure).
 * GARBLED_SURE: ja-fix pass 2 letters / fail 1 letter (whole counts), validation the same; -10% / +10% not applicable (a count). Only applies to readings with a Latin letter.
 * GARBLED_FAINT: ja-fix pass 1.4% / fail 3.7% from the cut, validation 0.8% / 0.0%; -10% / +10% change 5 / 1 pages' readings, off 25.
 * Other recognizers (Korean, Latin, Chinese rows readings; sweep, 803 distinct readings with a letter, probe trials included): 231 under the cut, nearest pass 0.348 "H" (-0.6%: ja-fix p12, a Latin reading of a 314x317 crop of drawn じゅぽ effects, junk)
 * and nearest fail 0.352 "E♥" (+0.6%: ja-b1 p98, a 181x188 crop, a Latin reading on a page of drawn ゲホッ/ゴホッ effects, junk): THIN, but neither is a reading that reaches the translator (the sweep reports no sent-text change for either); the cut itself is unchanged.
 * Mutation of the non-Japanese scope only (Japanese stays 0.35; sweep against the unmutated run): 0.315 (-10%) changes one flag and no text sent (kuaikan-853722 p5, a small Chinese crop read "-ntn" at 0.318, under FAINT_SCRIBBLE, so sent either way); 0.385 (+10%) changes nothing.
 * The other readings between 0.315 and 0.385 are probe readings of crops that never reach the translator as that reading.
 * Of the 3995 crops of the sweep, 12 non-Japanese readings turn faint and 5 texts stop reaching the translator, all junk (ja-b1 p4 "공" at 0.27, ja-fix p30 "렇", ja-fix p61 "C N" and "d", zh-b1 p61 "C"). */
const GARBLED_LETTERS = 4, GARBLED_PEAK = 0.6, GARBLED_SURE = 2, GARBLED_FAINT = 0.35;
export type Stat = { sum: number; n: number; min?: number; letters?: number; peak?: number; sure?: number; ul?: number; doubts?: [number, number][]; sideways?: true; cut?: true; ambiguous?: number }; // confidence mass, weakest emitted glyph; recognized letters, peak and sure count; ul: final letters; doubts: zero-based letter positions and probabilities under UNSURE_FLOOR; sideways Latin run; cut column end; ambiguous: kanji cells a kana-only reading contradicts (see `doubtedKanji`)
/** A second reading of a crop (the columns retry, the faces-only retry) with its confidence. */
type Reread = { r: OcrResult; stat: Stat };
/** One recognized character's confidence `v` into `stat`. */
export const tally = (stat: Stat, ch: string, v: number) => {
  stat.sum += v; stat.n++; stat.min = Math.min(stat.min ?? 1, v);
  if (/\p{L}/u.test(ch)) { stat.letters = (stat.letters ?? 0) + 1; stat.peak = Math.max(stat.peak ?? 0, v); if (v < UNSURE_FLOOR) (stat.doubts ??= []).push([stat.ul ?? 0, v]); stat.ul = (stat.ul ?? 0) + 1; if (v >= GARBLED_PEAK) stat.sure = (stat.sure ?? 0) + 1; }
};
const absorb = (to: Stat, from: Stat) => {
  to.sum += from.sum; to.n += from.n;
  if (from.cut) to.cut = true;
  if (from.ambiguous) to.ambiguous = (to.ambiguous ?? 0) + from.ambiguous;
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
/** A scribble read smaller or recompressed does not always come out unsure: strokes read as a few Latin letters and digits ("rc9", "yー2",
 * "VC2Y", "u", "12"), sometimes at 0.9. Japanese lettering reads as kana or kanji, so a reading (either path: ja-fix p39's balloon of a sign read "L" by the rows path, 0.67) of STRAY_GLYPHS glyphs or fewer with an ASCII
 * letter or digit and no kana or kanji is strokes misread (a sideways Latin run is the exception, see `flagged`). It is `faint` evidence: the
 * pipeline weighs it with the size of the crop, and manga-ocr must be sure (`SURE_P`) to replace it. Over 1563 vertical readings of three works it
 * matches 13, 2 of them in large crops. Phase 2 tried deleting it: no text sent to the translator changed on the sweep, but the sweep runs no
 * manga-ocr, and without `faint` a weak reading like "VC2Y" takes any manga-ocr reading, however unsure.
 * STRAY_GLYPHS 5: a count of whole glyphs, so no margin in percent. The sweep's 46 Japanese-language readings with ASCII letters or digits and no kana or kanji (vertical or not):
 * 41 hold up to 5 glyphs (20 of one, 14 of two, 2 of three, 3 of four, 2 of five: nearest pass "NEXCT", "………1：") and 5 more (nearest fail 6: "DC NEXT" and "cYawl d", Latin lettering
 * read by the rows path, which `stray` now sees too, and which the size test spares unless they fill a large crop; then 15, 17 and 51 glyphs). Tuned on ja-fix p68 ("rc9") and p69 ("u"); no ja-fix reading lies at 5 or 6 glyphs, and `stray` only
 * counts as evidence together with the size of the crop (pipeline FAINT_SCRIBBLE). */
const STRAY_GLYPHS = 5;
export const stray = (text: string) => !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(text) && /[A-Za-z0-9]/.test(text) && [...text.replace(/\s/g, "")].length <= STRAY_GLYPHS;
/** What small furigana kana must read like to count: as an annotation (every band one sure kana), or, rejected as one, as a column of its own: mean RUBY_MEAN and no
 * glyph under RUBY_MIN. Sweep: the one annotation accepted reads 0.957 (min 0.743); of 51 ruby columns read as their own, the nearest kept averages 0.816 (min 0.705),
 * the nearest dropped 0.774 (min 0.774) and 0.743 (min 0.51). Few cases, so the margin is under 10% on the mean (0.774 against 0.8): not tuned further.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * RUBY_MEAN: ja-fix pass 2.9% / fail 3.3% from the cut, validation 2.0% / 2.4%; -10% / +10% change 0 / 1 pages' readings, off 0.
 * RUBY_MIN: ja-fix pass 27% / fail none from the cut, validation 8.5% / none; -10% / +10% change 0 / 1 pages' readings, off 0. */
const RUBY_MEAN = 0.8, RUBY_MIN = 0.65;
export const rubySure = (st: Stat) => st.n > 0 && st.sum / st.n >= RUBY_MEAN && (st.min ?? 1) >= RUBY_MIN;
/** A bar cell the recognizer reads as a digit at least this surely is that digit (ja-fix p75 `1名の雌`, hand-read crop 75.0: without it the 1 is written 一, one more error
 * in the suite's OCR score). No page of the 512-page sweep has one, so the evidence is that single crop.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * BAR_DIGIT: ja-fix pass 0.0% / fail 0.0% from the cut, validation 0.0% / 0.0%; -10% / +10% change 3 / 0 pages' readings, off 0. */
const BAR_DIGIT = 0.7;
/** A sideways Latin run replaces the kana reading of its cells only where that reading averages at most this: the cells of "SICK HACK" read 0.1 to 0.46, real
 * kana the Latin recognizer also reads as letters 0.93 to 1.00 (sweep: the three runs that replaced kana read 0.14-0.26, the three that did not 0.96-1.0), the
 * block letters of the unit test 0.76. 0.6 is the middle of the nearest replaced (0.46, SICK HACK) and nearest kept (0.76): 23% and 27% away; 0.7 was 9% from 0.76.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * SIDEWAYS_KANA: ja-fix pass none / fail none from the cut, validation 60% / 53%; -10% / +10% change 0 / 0 pages' readings, off 1. */
const SIDEWAYS_KANA = 0.6;
/** The faces-only retry of outlined lettering (see cleanRead). CLEAN_TRIGGER: a first reading averaging this or more is kept without trying (the sweep's 545 retries
 * start under 0.597, the 2756 skipped at 0.601 and up; trying every outlined crop changed 173 of 4030 readings, in both directions). CLEAN_FLOOR: the faces' reading
 * must itself be this sure, or an empty first reading is replaced by junk (alt readings of mean 0.05-0.12 outweigh a kept sum of 0); the 115 sweep wins average 0.55-0.99.
 * With the halo faces as a second candidate (759 logged retries of the 512-page sweep, every candidate that holds more mass than the reading it would replace and is not `stray`):
 * CLEAN_FLOOR decides 17 on ja-fix (pass 0.557, +1.3%: p85 '地量'; fail 0.538, -2.2%: p30 'おぼ味') and 131 / 140 on validation (pass 0.550, 0.0%: ja-b1 p69 a quote mark; fail
 * 0.546, -0.7%: ja-b1 p136 '?'): a continuum, THIN on both sides, not tuned (-10% / +10% not re-run).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * CLEAN_TRIGGER: ja-fix pass 2.0% / fail 0.5% from the cut, validation 0.2% / 1.2%; -10% / +10% change 5 / 4 pages' readings, off 58.
 * CLEAN_FLOOR: ja-fix pass 4.5% / fail 2.2% from the cut, validation 0.1% / 0.8%; -10% / +10% change 13 / 10 pages' readings, off 56. */
const CLEAN_TRIGGER = 0.6, CLEAN_FLOOR = 0.55;
/** Whether a faces-only reading `text` (confidence `s`) replaces the reading that holds `bar` of confidence mass: more mass, at least CLEAN_FLOOR on average, and not `stray`
 * (digits and Latin letters alone in a CJK crop). Mass compares two readings of lettering well (the longer, surer one is the complete one); it cannot tell the recognizer's guess
 * at a ring or a bar from lettering, which reads as confidently ('0000' for the rings of a halo, over the real caption the first reading held at 0.3): script agreement does. Of
 * the sweep's 499 distinct retries it decides 13: 'NK', 'UE', 'L', 'E', "V'", '(an3', '49', '0', '0000' (twice, over a real caption read by the other candidate) and '1' are junk, two
 * '1?' stand for a '!?' (lost). No new cut-off: STRAY_GLYPHS is the count of `stray`.
 * Mass counts cells, and lettering cut at the wrong pitch makes more of them: a reading that is sure of every glyph (at least SINGLE_GLYPH_MIN, ORDER_GLYPHS glyphs or more) also replaces the `held` faces
 * reading when that has a glyph under SINGLE_GLYPH_MIN, whatever the held one's mass (it then only has to beat `floor`, the mass of the kept reading and of its forced columns). zh-b1 p119's 但是 over a
 * column of dots, outlined on art: the outlined faces were cut every 40 px, not 53, and read 伯旨正……· (weakest glyph 0.65) for 4.8 of mass; the halo faces read 但是 and … (weakest 0.94) for 2.9. No new
 * cut-off: both limits are the existing ones. Sweep, 30 crops whose two faces readings both pass and differ: this decides 1 (p119: replacing reading's weakest glyph 0.94, 13% over the cut; the held one's 0.65,
 * 22% under it). Nearest fails: a replacing reading at 0.63 (咕|噗 against 咕噗 at 1.0, -24%), a single sure glyph (三 at 0.94 for 見うー: one glyph, 50% under ORDER_GLYPHS, and it would drop ja-b2
 * p17's 見つけ), and zh-b1 p97's 嗯噗 (0.97 for 'R·噗' at 0.54), which loses to the forced columns reading by 1.6% of mass (1.97 against 2.00). Tuning (ja-fix): no pair; validation: p119 alone. */
export const cleanWins = (s: Stat, text: string, bar: number, held?: { stat: Stat; floor: number }) => {
  const surer = held !== undefined && s.n >= ORDER_GLYPHS && (s.min ?? 0) >= SINGLE_GLYPH_MIN && (held.stat.min ?? 1) < SINGLE_GLYPH_MIN;
  return s.sum > (surer ? held.floor : bar) && s.sum / Math.max(1, s.n) >= CLEAN_FLOOR && !stray(text);
};
/** The rows path reads a crop of Japanese that the vertical path could not (a sign or a caption in a frame, text the column finder gave up on). A rows reading of a tall crop is re-read by manga-ocr, which must be sure to replace
 * it (`rows`), but one that stays as read is never doubted again, and `scribble` wants a letter read at 0.6. Four or more letters (GARBLED_LETTERS, the least that is evidence of scribble) read this unsurely, on average
 * under ROWS_UNSURE, are strokes read as glyphs: ja-fix p39's upper sign ("人规|りめ想", a printed sign in a frame whose columns the reading could not follow: 5 glyphs, mean 0.47, surest 0.66; manga-ocr reads it at 0.12) went to the
 * translator as "Everyone's imagination". A reading nobody is sure of is left as drawn. Sweep (1935 Japanese readings, 206 by the rows path, 5 of them with 4 letters or more and a mean under 0.7): nearest dropped 0.47
 * (ja-fix p39), nearest kept 0.61 ("cYawl d", Latin lettering) and 0.62 ("余艮玉"): 13% under and 13% over the cut. Tuning: ja-fix p39; validation holds no other. */
const ROWS_UNSURE = 0.54;
export const unsureRows = (st: Stat) => (st.letters ?? 0) >= GARBLED_LETTERS && st.sum / Math.max(1, st.n) < ROWS_UNSURE;
/** `v`'s flags from its confidence `st`. Both paths: `garbled` (scribble), and `faint` (any language on the rows path; on the vertical path, and for `stray`, Japanese only). The vertical path (Japanese only; Chinese keeps its
 * reading as it is) also sets `weak`, and `short` when fewer than GARBLED_LETTERS letters were recognized. A sideways Latin run is read by the Latin recognizer, which manga-ocr can't match (it read a kanji for the H of a
 * band name): such a reading stays unflagged and is never re-read.
 * The rows path of Japanese is also `garbled` when it is `unsureRows`. The vertical path is also `weak` when a cell is `ambiguous` (`Stat.ambiguous`, see `doubtedKanji`): the line's own reading cannot tell a kanji from a kana there.
 * `tall`: the crop of a rows-path reading (`vertical` false) is at least as tall as wide. A Japanese rows reading of such a crop is `weak` whatever it scored, and `rows`
 * (manga-ocr must then be sure of its own reading to replace it, see `withMangaOcr` and SURE_P): columns set so tight that the detector joined them into rows read as the right glyphs in
 * the wrong order, as confidently as in the right one ("時見私|にえし|なか|い" at 0.87 for 私しか見えない時に), and a crop's glyph confidence cannot show it; manga-ocr reads the whole
 * crop, whatever the order. `tall` is ratio 1, not tuned: the shape vertical text has (the vertical path itself skips a block wider than tall, `vertical`), where a rows reading is the
 * suspect one. 512-page sweep, every rows reading re-read whatever its shape (205 crops, 3995 in all): the 59 tall ones (26 ja-fix, 33 validation) hold 27 readings manga-ocr is sure of, and every one is the
 * real text or better than PP-OCR's; of the 146 wide ones 47 distinct are sure and 21 of those differ from PP-OCR's, 15 for the better ("每月27日発売" read 毎月, "13" read "!?") and 4 for the worse
 * (a two-line caption loses a line at 0.86-0.999, a URL becomes dots, 雌 becomes 縦 at 0.49), so a wide crop's rows reading, the natural direction, stays as read. THIN on the wide side: the nearest wide crops
 * are ja-b1 p6 197x189 and 138x128 (h/w 0.96, 0.93, "13" read "!?" at 0.87 and 0.99, an improvement the cut leaves out) and p105 107x101 (0.94, "o" read あぁ); the nearest tall are 314x317 (1.01, manga-ocr 0.04)
 * and 150x152 (1.01, "!?" read "!?"). A cut of 0.9 would add those three and no other reading; one of 1.1 would drop ja-b1 p105 104x107 (1.03, "P" read あ!!) and ja-fix p80 119x126 (1.06, 戻れるものか♥♥♥).
 * The cut also decides what is paid for: +19% manga-ocr re-reads on the sweep (59 on 307). */
export function flagged(v: OcrResult, st: Stat, lang: Lang, vertical: boolean, tall = false): OcrResult {
  const japanese = lang === "japanese";
  if (!v.text || st.sideways) return v;
  const doubt = !japanese && doubtOf(st) !== undefined ? { doubt: doubtOf(st)! } : {};
  if (vertical && !japanese) return { ...v, ...doubt };
  return {
    ...v,
    ...doubt,
    ...(vertical && ((st.min ?? 1) < WEAK || st.ambiguous) ? { weak: true as const, ...((st.letters ?? 0) < GARBLED_LETTERS ? { short: true as const } : {}) } : japanese && !vertical && tall ? { weak: true as const, rows: true as const } : {}),
    ...(scribble(st, lang !== "latin" && /[A-Za-z\u00c0-\u024f]/.test(v.text)) || (japanese && !vertical && unsureRows(st)) ? { garbled: true as const } : faint(st) || (japanese && stray(v.text)) ? { faint: true as const } : {}),
  };
}
/** The least number of glyphs that has an order to scramble: a column of a forced column reading holds this many (`columnsWin`), and a sure rows reading is this long
 * (`rowsStand`). A single glyph reads as confidently in any direction, so the columns can only add a glyph to it, never correct an order. Sweep, 223 forced readings (78 win):
 * 101 hold a single glyph per column ("0", "▲", "日|■-": the cut at 2 glyphs a column, nearest pass 2, nearest fail 1: whole counts); in `rowsStand` one case in the sweep
 * (zh-soshiki-2 p26, rows `是` at 0.934, columns `是吧` at 1.0: the columns are right).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * ORDER_GLYPHS: ja-fix pass 0.0% / fail 25% from the cut, validation 0.0% / 14%; -10% / +10% change 0 / 0 pages' readings, off 19.
 * ORDER_GLYPHS.rows: ja-fix pass 100% / fail 0.0% from the cut, validation 100% / 0.0%; -10% / +10% change 0 / 0 pages' readings, off 1. */
const ORDER_GLYPHS = 2;
/** Whether a forced column reading (`alt`, `text`) replaces the rows reading `own`: columns carry at least the rows' confidence mass, read COLUMNS_MARGIN more
 * confidently on average, and hold at least ORDER_GLYPHS glyphs per column. A heart is read by its shape, never by the recognizer, so it adds no glyph to `alt`: counted
 * here as one sure glyph, else a letter above two hearts is one glyph and loses to the rows' reading of the hearts as "…". Rows against columns cannot be told by
 * confidence alone (each glyph reads as confidently in the wrong order), so all three clauses are needed. Sweep, 223 forced readings (78 win): 101 fail the glyph
 * count, 21 the mass (dropping it turns a kuaikan caption into transposed junk and cuts a five-line caption to "R18"), 23 the margin:
 * nearest below 0.038, nearest pass 0.057, against 0.05. The mass test compares two measured sums (ratio 1, not tuned).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * COLUMNS_MARGIN: ja-fix pass 31% / fail 23% from the cut, validation 15% / 36%; -10% / +10% change 0 / 0 pages' readings, off 18. */
const COLUMNS_MARGIN = 0.05;
export function columnsWin(own: Stat, alt: Stat, text: string): boolean {
  const hearts = (text.match(/♥/g) ?? []).length, n = alt.n + hearts, sum = alt.sum + hearts;
  return n >= ORDER_GLYPHS * text.split("\n").length && sum >= own.sum && sum / n >= own.sum / Math.max(1, own.n) + COLUMNS_MARGIN;
}
/** A rows reading of mean at least `ROWS_SURE` with its weakest glyph at least `ROWS_SURE_MIN` stands (see `rowsStand`): when columns set so tight
 * that the detector joined them into rows come out in the wrong order, every glyph still reads as confidently (rows 0.94 mean / 0.9 min, the forced
 * columns 0.995 on the same glyphs). Inherited (the first version's literals 0.93 and 0.5), not measured on the sweep.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * ROWS_SURE: ja-fix pass 0.0% / fail 0.2% from the cut, validation 0.1% / 0.1%; -10% / +10% change 2 / 0 pages' readings, off 2.
 * ROWS_SURE_MIN: ja-fix pass 26% / fail 12% from the cut, validation 7.5% / 0.6%; -10% / +10% change 0 / 0 pages' readings, off 0. */
const ROWS_SURE = 0.93, ROWS_SURE_MIN = 0.5;
/**
 * Whether the rows reading `own` is kept without a forced column reading (`readRows`): it averages above `1 - COLUMNS_MARGIN`, or it is a sure reading
 * (`ROWS_SURE`, `ROWS_SURE_MIN`) of ORDER_GLYPHS or more glyphs. The first half is no cut-off of its own and decides nothing `columnsWin` would not: a column reading averages at most 1
 * (hearts count as 1), so it can never beat a mean above `1 - COLUMNS_MARGIN` by the margin; the half only saves the forced column read of rows that are plainly right. A single glyph
 * has no order to scramble, so the columns can only add the glyph the rows lost: the sweep's one such case (zh-soshiki-2 p26, rows `是` at 0.934, columns `是吧` at 1.0) would be the only
 * reading the sure-reading half changed, for the worse. That half never fired on the 50-page suite; kept for the transposed caption. It is needed beside the first: a mean of 0.93 to
 * 0.95 is one the columns can beat (0.995 on the same glyphs), and ROWS_SURE_MIN keeps a weak glyph (rows 0.94 mean with one glyph at 0.4) from standing.
 */
export function rowsStand(own: Stat): boolean {
  if (!own.n) return false;
  const mean = own.sum / own.n;
  return mean > 1 - COLUMNS_MARGIN || (own.n >= ORDER_GLYPHS && mean >= ROWS_SURE && (own.min ?? 1) >= ROWS_SURE_MIN);
}
type Row = [number, number, number, number][];
const cjk = (lang: Lang) => lang === "japanese" || lang === "chinese";
/** Lettering is ink where a pixel's grey is further than INK from the surface `bg` (`sign`: -1 only darker, 1 only lighter, 0 either). One
 * cut for the heart search, the lean, the polarity and the columns. pixels.ts has its own.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * INK: ja-fix pass 0.0% / fail 0.0% from the cut, validation 0.0% / 0.0%; -10% / +10% change 117 / 122 pages' readings.
 * INK.polar: ja-fix pass 6.7% / fail 1.7% from the cut, validation 0.6% / 0.0%; -10% / +10% change 11 / 11 pages' readings, off 37. */
const INK = 60;
const luma = (d: ArrayLike<number>, p: number) => (d[p * 4]! + d[p * 4 + 1]! + d[p * 4 + 2]!) / 3;
const inked = (v: number, bg: number, sign = 0) => (sign ? (v - bg) * sign > INK : Math.abs(v - bg) > INK);
/** A w × h opaque image of the grey `bg`. */
const blank = (w: number, h: number, bg: number): Rgba => {
  const d = new Uint8ClampedArray(w * h * 4).fill(Math.round(bg));
  for (let p = 3; p < d.length; p += 4) d[p] = 255;
  return { d, w, h };
};
/** Slant (radians, the median axis of the line-shaped detector components of a crop, see `detections`) above which a crop is rotated level and detected again (stream chat, phone
 * UI, a tilted caption). Real slants form a continuum: of 4279 crops 86 lie above (nearest 0.0505, +1%) and the nearest below is 0.0496 (-1%, ja-fix 0.0456 -9%); the cut only has
 * to sit above the detector's jitter on level text (a rotation by under 3 degrees buys nothing). Mutation pass: 0.045 changes the readings of 4 pages (the four examples read closer: ¡OOOOH!, UWAAH,
 * 你的东西……; all on validation pages, none on ja-fix), 0.055 of 7, never levelling 49; the cut is not tuned and no ja-fix page supports moving it (ja-fix 20 holds a slant in the 10% band and reads the same
 * either way), so it stays at 0.05 (unit test: three lines turned 0.2 rad).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * LEVEL_SLANT: ja-fix pass 2.3% / fail 8.8% from the cut, validation 0.7% / 0.9%; -10% / +10% change 4 / 7 pages' readings, off 49. */
const LEVEL_SLANT = 0.05;
/** The detector scale (a share of the usual one) of both retries: an empty CJK reading (tight columns merge into one blob at the usual scale) and a crop no language
 * reads (`script`). Neither is a cut-off: they run only on a reading that came out empty. Deleting the first changed 41 readings on 104 pages, the second 25 (a name, a
 * "10歳", whole dialogue lines read where nothing was; a few junk readings of 1-2 glyphs go with them): both kept. A scale of 0.45 or 0.55 changes the readings of 39 and 47 pages (junk or worse
 * on sound effects and dialogue, one junk reading gone).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * RETRY_SCALE: a number in arithmetic (no pass or fail); -10% / +10% change 39 / 47 pages' readings. */
const RETRY_SCALE = 0.5;
/** PP-OCR's own DB post-processing numbers (its defaults `thresh` 0.3, `box_thresh` 0.6, `min_size` 3 and `unclip_ratio` 1.5; the model was trained with them, so they are not tuned here): a
 * detector pixel is text from DET_PROB, a component of them is a text box when its mean probability is at least DET_MEAN and it spans at least DET_MIN_SIZE px each way, and the box grows by
 * area·DET_UNCLIP/perimeter. Measured on the sweep (mutation pass): DET_MEAN moves the readings of 12 and 23 pages at -10% and +10% (a gain of 銀玉 for 金良玉 against a junk 网: noise either way),
 * DET_PROB of 86 and 75 pages (a continuum: nearest pass and fail both at the cut, 0.0%), DET_MIN_SIZE of 2 or 4 px of 26 and 16 pages for the height, 5 and 11 for the width (whole pixels).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * DET_PROB: ja-fix pass 0.0% / fail 0.0% from the cut, validation 0.0% / 0.0%; -10% / +10% change 86 / 75 pages' readings.
 * DET_MEAN: ja-fix pass 0.0% / fail 0.0% from the cut, validation 0.0% / 0.0%; -10% / +10% change 12 / 23 pages' readings, off 24.
 * DET_MIN_SIZE.w: ja-fix pass 33% / fail 0.0% from the cut, validation 33% / 0.0%; -10% / +10% change 0 / 0 pages' readings, off 11.
 * DET_MIN_SIZE.h: ja-fix pass 33% / fail 0.0% from the cut, validation 33% / 0.0%; -10% / +10% change 0 / 0 pages' readings, off 57. */
const DET_PROB = 0.3, DET_MEAN = 0.6, DET_MIN_SIZE = 3, DET_UNCLIP = 1.5;
/** Which detector components vote on a crop's slant (see `detections`): clearly line-shaped, their long axis at least `elongation` times the short one, and within `angle` radians of level.
 * Both only keep the median off boxes that are not text lines (a square blob has no axis, a vertical bar leans 1.57 rad); continua of whole-pixel boxes (nearest pass and fail at the cut,
 * 0.2% and 0.0% for the axis ratio, 0.3% and 0.1% for the angle). Not tuned: `elongation` moved by 10% changes the readings of 4 and 2 pages on the sweep (junk for junk, one 噫 lost), no
 * ratio limit at all 49; `angle` 1 and 0, no angle limit 15.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * SLANT_VOTE.elongation: ja-fix pass 0.4% / fail 0.4% from the cut, validation 0.2% / 0.0%; -10% / +10% change 4 / 2 pages' readings, off 49.
 * SLANT_VOTE.angle: ja-fix pass 5.0% / fail 18% from the cut, validation 0.3% / 0.1%; -10% / +10% change 1 / 0 pages' readings, off 15. */
const SLANT_VOTE = { elongation: 3, angle: 0.5 } as const;

/** Ruby is smaller lettering immediately right of a vertical base, not another dialogue column: at least `minWidth` px and `narrower` of the base's width, starting within `gap` base
 * widths right of it, and within `reach` base widths of its top and bottom. Sweep (n, nearest pass / nearest fail; ratios of integer pixel sizes, so many sit on the cut-off itself):
 * `minWidth` 14396 / 809, 5 px and 4 px (-20%, only whole pixels exist); `narrower` 751 / 13645, 0.55 and 0.5517 (+0.3%); `gap` 161 / 232, 0.6957 (ja-fix, -0.6%) and 0.7073 (+1%);
 * `reach` 157 / 4 and 143 / 14, nearest 0.17 and 0.2 (pass) against 0.43 and 0.36 (fail), 20-70% away. The geometry of a printed furigana column is a continuum
 * along `narrower` and `gap` (209 and 12 readings within 10%); what separates it from a dialogue column is the reading gate below (RUBY_MEAN / RUBY_MIN), not these.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * RUBY_BESIDE.minWidth: ja-fix pass 0.0% / fail 20% from the cut, validation 0.0% / 20%; -10% / +10% change 0 / 0 pages' readings, off 20.
 * RUBY_BESIDE.narrower: ja-fix pass 0.0% / fail 1.0% from the cut, validation 0.0% / 0.3%; -10% / +10% change 9 / 3 pages' readings, off 109.
 * RUBY_BESIDE.gap: ja-fix pass 0.6% / fail 2.0% from the cut, validation 2.6% / 1.0%; -10% / +10% change 2 / 0 pages' readings, off 2.
 * RUBY_BESIDE.reach: ja-fix pass 89% / fail 118% from the cut, validation 20% / 45%; -10% / +10% change 0 / 0 pages' readings, off 3. */
const RUBY_BESIDE = { minWidth: 5, narrower: 0.55, gap: 0.7, reach: 0.25 } as const;
/** The rows a furigana column's kana occupy, from the first kana's top to the last one's bottom (`rowInk`: its ink per row from `y0`, `g`: its glyph size), or undefined with fewer than two kana (`rubyBands`: one stroke, such as
 * the hatching of a balloon's edge, is no column). A column cut from a block spans the rows of the whole block: Spy p7's じにん beside 辞任 (read "3…" and lost) stands in the block of the taller column beside it, so its box reaches
 * 80 px past its base column, where `rubyBeside` allows `reach` (a quarter of the base's width); by its kana it ends within the base's rows. No cut-off of its own (RUBY_BESIDE's and the two-kana count of `kana`).
 * Tests: ocr-furigana.test.ts "a furigana column of a taller neighbour's block is judged by its kana's rows". */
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

/** Best overlap of a heart silhouette with the templates that counts as a heart. 739 blobs pass and 103383 fail; the IoUs form a continuum (5982 within 10%, nearest 0.7800 on both sides,
 * ja-fix 0.7802 / 0.7796), so the cut is placed by the two sides it can move to: 0.72 (-8%) turned kana (屈, 痙, 砂) and art into hearts on 10 of the first 80 pages, and 0.84 (+8%)
 * lost hearts in 186 readings of the 101 heart pages (none gained; ja-fix lines such as "でしょお?♥" fall to "でしょお?"). 0.78 is the bottom of the range where hearts still pass.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * HEART_IOU: ja-fix pass 0.0% / fail 0.1% from the cut, validation 0.0% / 0.0%; -10% / +10% change 127 / 39 pages' readings, off 41. */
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

/** A solid heart is opened by this fraction of the glyph size, to cut it loose from strokes it touches (see heartBoxes).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * HEART_OPEN: a number in arithmetic (no pass or fail); -10% / +10% change 0 / 0 pages' readings, off 3. */
const HEART_OPEN = 0.12;
/** What a blob must look like to be compared with the heart templates (heartBoxes): at least HEART_MIN px a side, width over height within HEART_ASPECT, and
 * HEART_FILL of its box inked (thin strokes are no heart). Not tuned: the template comparison (HEART_IOU) is the decision; these only keep it off kana strokes. HEART_FILL: 104122 blobs pass / 2928 fail, nearest 0.1500 and 0.1498 (1016 within 10%, a continuum, ja-fix 0.1503 / 0.1497).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * HEART_MIN (raised from 5 to 7): the wedge top stroke of こ in a 19 px column (Chainsaw Man p5 この7万, 9 x 5 px: IoU 0.79 against the cut 0.78) was a heart and read "♥の". Over the 111 pages that hold an accepted heart shape (575 shapes, 427 owned by a column),
 * the smallest side of an owned heart is 5 (that stroke, twice), then 9 (zh-b1 p94, a drip trail of art: a false heart the size lets through), then 12 (ja-fix p4, p79; every real heart): 5 -> 7 is 29% from both nearest sides. Tuning ja-fix: pass 12 px (+71%), no fail; validation: fail 5 px (-29%), art 9 px above the cut (+29%). A size in
 * pixels, so a stroke scaled up past the cut is again a heart by shape; no scale-free feature separated them (IoU, fill and symmetry of the stroke lie inside the hearts' range; the shorter side over the glyph size is 0.26 against ja-fix p57's real hearts at 0.31). Sweep: 0 readings change.
 * HEART_ASPECT.min: ja-fix pass 0.1% / fail 0.0% from the cut, validation 0.1% / 0.0%; -10% / +10% change 1 / 1 pages' readings, off 7.
 * HEART_ASPECT.max: ja-fix pass 0.5% / fail 0.0% from the cut, validation 0.1% / 0.0%; -10% / +10% change 0 / 3 pages' readings, off 7.
 * HEART_FILL: ja-fix pass 0.2% / fail 0.2% from the cut, validation 0.1% / 0.0%; -10% / +10% change 0 / 0 pages' readings, off 0. */
const HEART_MIN = 7, HEART_ASPECT = [0.65, 1.8] as const, HEART_FILL = 0.15;
/** Where a heart may sit on its line, in glyph sizes (see heartOwner): across the line (a row 0.6, a column 0.45), beyond its ends, and its width. Across, 800 row candidates (443 pass / 357
 * fail, nearest 0.5995 and 0.6031, ja-fix the same; 40 within 10%) and 1222 column candidates (478 / 744, nearest 0.4375, -2.8% on ja-fix 4, and 0.4518, +0.4%; 9 within 10%): continua of
 * heart offsets. Reach and width were not instrumented (the ownership rules are listed with their deletions in the REPORT).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * HEART_ON.column: ja-fix pass 2.8% / fail 22% from the cut, validation 3.4% / 0.4%; -10% / +10% change 0 / 0 pages' readings, off 5.
 * HEART_ON.row: ja-fix pass 0.1% / fail 0.5% from the cut, validation 5.9% / 3.5%; -10% / +10% change 0 / 0 pages' readings, off 0.
 * HEART_REACH: ja-fix pass 6.7% / fail 32% from the cut, validation 53% / 322%; -10% / +10% change 0 / 0 pages' readings, off 1.
 * HEART_WIDTH.min: ja-fix pass 15% / fail 9.1% from the cut, validation 2.3% / 12%; -10% / +10% change 1 / 0 pages' readings, off 8.
 * HEART_WIDTH.max: ja-fix pass 3.7% / fail 11% from the cut, validation 0.0% / 53%; -10% / +10% change 3 / 0 pages' readings, off 0. */
const HEART_ON = { row: 0.6, column: 0.45 }, HEART_REACH = 1.5, HEART_WIDTH = [0.4, 1.8] as const;
/** A heart of the opened mask is one flat tone: at least `share` of its pixels are at least `half` as strong (distance from the surface) as its core (the `core` percentile of its
 * strengths), where a dense kanji's thick junctions (聞) mix the strokes with paler gaps. Sweep: the test reaches 14 pages (blobs of the opened mask), a blob passes on 5 of them and fails on 9; nearest pass 0.93 (ja-fix
 * p47) and nearest fail 0.67 (ja-fix p16), 16% over and under the cut `share` 0.8 (tuning pages; no validation page holds one nearer). Without the test (off) the sweep turns a 聞 into
 * a false ♥ (mutation pass). `half` (half the core's strength) and `core` (its 90th percentile) are not tuned.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * FLAT_HEART.half: ja-fix pass 0.4% / fail 0.4% from the cut, validation 0.0% / 0.4%; -10% / +10% change 0 / 0 pages' readings, off 1.
 * FLAT_HEART.share: ja-fix pass 16% / fail 16% from the cut, validation 28% / 16%; -10% / +10% change 0 / 0 pages' readings, off 1. */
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

/** Hearts belong to a line of lettering. Of `lines` ([x1, y1, x2, y2] of each column, `vertical`, or row), the nearest one whose axis is within HEART_ON glyph
 * sizes of the heart's centre owns it, provided the centre lies no more than HEART_REACH glyph sizes beyond either end of the line (the detector commonly leaves
 * a terminal symbol outside its text box); a decorative heart beside a balloon stays artwork (-1). `sizes`: the glyph size of each line (a column's width, a row's
 * height). In a column the heart must also be about one glyph wide (HEART_WIDTH): without it 15 kana became hearts; a row's height is not a glyph width (it takes in
 * ascenders), the same bound dropped the hearts of three Spanish lines. Columns and rows used two rules (0.45 across, 1.5 beyond the end and 1 before the start;
 * 0.6 across, 1.5 beyond either end); the ends are now the row rule for both (identical readings on the 101 heart pages), but each keeps its own across bound:
 * the row's 0.6 for a column attached a decorative heart at 0.55 of a glyph. Never fired on the 50-page suite or the sweep; kept for that heart. */
export function heartOwner(b: Row[number], lines: Row, sizes: number[], vertical: boolean): number {
  const a = vertical ? 0 : 1, l = 1 - a, width = b[2] - b[0], mid = (r: Row[number], i: number) => (r[i]! + r[i + 2]!) / 2;
  let best = -1, near = Infinity;
  for (const [i, line] of lines.entries()) {
    const s = sizes[i]!, d = Math.abs(mid(b, a) - mid(line, a));
    if (d <= HEART_ON[vertical ? "column" : "row"] * s && d < near && (!vertical || (width >= HEART_WIDTH[0] * s && width <= HEART_WIDTH[1] * s)) && mid(b, l) >= line[l]! - HEART_REACH * s && mid(b, l) <= line[l + 2]! + HEART_REACH * s) { best = i; near = d; }
  }
  return best;
}
/** A heart's glow is blanked before its row is recognized (a glow reads as a letter): HEART_GLOW, the pad round the heart in heart heights (at least 2 px). The first version's literal, not
 * measured; with the glow gone a row that is nothing but its hearts reads as the hearts alone (unit test `a row of nothing but a heart`). */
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
/** `enclosedFaces` finds no glyphs when what the halo encloses is more than this share of the crop: glyphs are a small part of a crop (a halo caption's faces are 2% to 21% of it), while the
 * paper inside the frame of a sign or the outline of a balloon is most of it (the enclosed 'faces' are the paper, read as junk: ja-fix p39's slanted sign, 44%). Sweep (462 distinct crops with
 * a candidate, 37 of them won the retry): nearest pass 0.21 (ja-b1 p104 `はき`, 30% under the cut), nearest fail 0.44 (ja-fix p39 `9|果|稚卜内|な`, 32% over it); 25 candidates lie over the cut and
 * only p39's won (the rest read nothing or one glyph: 花, 节, S, P, 白). ja-fix pass 0.13 (p85) / fail 0.44 (p39); validation pass 0.21 / fail none. 0.30 is the geometric mean of the nearest pass and fail;
 * the quantiles of all 462 are 0.05 (median), 0.19 (90%), 0.35 (95%). Not mutated at ±10% (no winner lies between 0.21 and 0.44).
 * Test: ocr-halo.test.ts "the paper inside a frame is no face". */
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
/** TILT_MIN: the lean (radians, searched in 0.02 steps) from which it is tried at all: 690 leans pass / 3822 fail, nearest 0.10 and 0.08 (steps of 0.02: the next step down is -20%).
 * TILT_GAIN: the projection must be spikier than upright by this much: 622 pass / 68 fail, nearest 1.020 and 1.019 (356 of 690 within 10%: a continuum). It is the first of three decisions
 * on one question (is the lean real: gain, then the comparison of the two readings in `readLeaning`, then the language): deleting the gain changes 9 readings on 104 pages (mixed:
 * kuaikan 003 gains a line, zh-b1 96 loses a heart and tofu 047 gains a "1："), deleting the lean (no lean path) 64 on 177 pages, always taking the lean reading (no comparison) 134:
 * all three kept (the comparison decides 622 times: the leaning reading wins 218, the upright one 404).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * TILT_MIN: ja-fix pass 0.0% / fail 20% from the cut, validation 0.0% / 20%; -10% / +10% change 0 / 2 pages' readings, off 22.
 * TILT_GAIN: ja-fix pass 0.5% / fail 0.1% from the cut, validation 0.0% / 0.1%; -10% / +10% change 4 / 18 pages' readings, off 4. */
const TILT_MIN = 0.1, TILT_GAIN = 1.02;
/** How far the text's columns lean from vertical (radians, the angle `level` takes to stand them upright): 0 unless the lean is
 * clear (≥ TILT_MIN and the ink's projection across the columns measurably spikier, by TILT_GAIN, than for upright columns). The projection is
 * spikiest (blank gaps deepest) when taken square to the columns, so the lean is the angle that maximizes its sum of squares.
 * A candidate only: whether the lean is real is decided by reading the crop both ways. */
function columnTilt(img: Rgba, boxes: Row): number {
  const lum: number[] = [], at: number[] = [], seen = new Uint8Array(img.w * img.h);
  for (const b of boxes) for (let y = Math.max(0, Math.floor(b[1])); y < Math.min(img.h, Math.ceil(b[3])); y++) for (let x = Math.max(0, Math.floor(b[0])); x < Math.min(img.w, Math.ceil(b[2])); x++) {
    const p = y * img.w + x;
    if (!seen[p]) { seen[p] = 1; at.push(x, y); lum.push(luma(img.d, p)); }
  }
  // the surface is the median grey of the boxed pixels (the border median of surfaceOf changed 22 readings, mostly for the worse: the boxes are the text's own area)
  const bg = median([...lum]), xs: number[] = [], ys: number[] = [];
  for (const [i, v] of lum.entries()) if (inked(v, bg)) { xs.push(at[2 * i]!); ys.push(at[2 * i + 1]!); }
  const score = (a: number) => {
    const c = Math.cos(a), s = Math.sin(a), bins = new Float64Array(img.w + 2 * img.h + 2);
    for (let i = 0; i < xs.length; i++) bins[Math.round(xs[i]! * c + ys[i]! * s + img.h)]!++;
    return bins.reduce((t, v) => t + v * v, 0);
  };
  const upright = score(0);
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
/** Detector boxes that stack up form a block when they overlap across by more than `across` of the narrower and lie closer than `gap` of the smallest of their sizes (merge:
 * 4512 passes / 10382 fails, nearest 0.5 either side, ratios of integer sizes, 362 within 10%: a continuum). A block is a vertical block from `tall` (height over width: 6722 /
 * 2520, nearest 1.601 / 1.600). A few short horizontal lines also stack up: their boxes are flat (`flat`, width over height, a block is flat when over half its boxes are:
 * 3:1 is a line of text, a column's box is never flatter than 1:1; 12 sweep pages hold a flat box (nearest 3.0 pass at +0.5%, nearest fail +1.0% under it) and no reading depends on it (off: 0 changes, kept for nine lines of caption: see the unit test), but 2.7 (-10%) scrambles one correctly read bubble: the cut sits at the bottom of the safe range.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * BLOCK.across: ja-fix pass 0.1% / fail 0.2% from the cut, validation 0.0% / 0.0%; -10% / +10% change 17 / 21 pages' readings, off 131.
 * BLOCK.gap: ja-fix pass 0.4% / fail 2.2% from the cut, validation 0.9% / 0.4%; -10% / +10% change 3 / 3 pages' readings, off 131.
 * BLOCK.tall: ja-fix pass 0.2% / fail 0.2% from the cut, validation 0.1% / 0.0%; -10% / +10% change 28 / 36 pages' readings, off 181.
 * BLOCK.flat: ja-fix pass 0.5% / fail 1.7% from the cut, validation 0.8% / 7.4%; -10% / +10% change 1 / 0 pages' readings, off 0. */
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
/** A JPEG-compressed thin stroke can have 1 px gaps, so ink within GAP_PX px of ink is one stroke (the border flood of a block, the neighbour test of the polarity wrap). MIN_INK:
 * a pixel row or column holds lettering from this many ink pixels (a lone pixel is noise). Whole pixels, no measured margin; the border flood is tested by deleting it below.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * GAP_PX.flood: a number in arithmetic (no pass or fail); -10% / +10% change 0 / 0 pages' readings, off 72.
 * GAP_PX.wrap: a number in arithmetic (no pass or fail); -10% / +10% change 0 / 0 pages' readings, off 15.
 * MIN_INK: ja-fix pass 0.0% / fail 0.0% from the cut, validation 0.0% / 0.0%; -10% / +10% change 0 / 0 pages' readings.
 * MIN_INK.gap: ja-fix pass 0.0% / fail 50% from the cut, validation 0.0% / 50%; -10% / +10% change 0 / 0 pages' readings, off 33. */
const GAP_PX = 2, MIN_INK = 2;
/** Polarity: the side whose edge the other side wraps more, by more than this share of the edge, is the ink (else the stronger side). 268 blocks have both sides far from the surface,
 * 126 decide by the margin (nearest 0.2013, +0.6%) and 142 by the stronger side (nearest 0.2, -0.0%): a continuum (26 within 10%), ja-fix nearest 0.2099 / 0.1937 (+5% / -3%). Not tuned.
 * Mutation pass: 0.18 changes the readings of 3 pages (zh-soshiki-2 007 reads more lines, 003 emoji junk for nothing, ja-fix 22 junk "正く" for a stray "L": the one ja-fix page is junk for junk), 0.22
 * of 3, no margin (always the stronger side) of 15: no evidence on the tuning set for moving it.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * POLARITY_MARGIN: ja-fix pass 5.0% / fail 3.1% from the cut, validation 0.6% / 0.0%; -10% / +10% change 3 / 3 pages' readings, off 15. */
const POLARITY_MARGIN = 0.2;
/** A dip of the x-projection splits two touching columns when it is under `depth` of the lower peak and neither peak is under `balance` of the other. 386 candidates split (nearest
 * depth 0.0380, -5%) and 9504 do not (nearest 0.0417, +4%): within 10% of the cut on both sides, but only 13 of 9890 dips lie there (a dip is nearly blank or it is not; ja-fix 0.0370 / 0.0421);
 * `balance` 0.2: 330 pass (0.2, ja-fix 0.2078) / 56 fail (0.1765, -12%).
 * A single blank column also splits when the part right of it is `RUBY_BESIDE`-shaped (the constants are not repeated: a wider part is no ruby candidate, so the split would only drop its ink as a sliver): 6 splits in the
 * sweep, right/left widths 0.08 to 0.42 (p6, not in the sweep: 0.44; cut 0.55, -24%), against 245 balanced single-blank dips left whole, nearest fail 0.58 and 0.60 (7/12 and 12/20 px, +6% and +9%: within 10%, peaks of 6 to 9 ink
 * pixels; not separated by page set). Without the shape test the rule splits 286 dips in the sweep and changes 13 pages' readings or ruby boxes, most for the worse (a left-right glyph's halves, a '？' beside its column lost as a sliver).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * VALLEY.depth: ja-fix pass 7.4% / fail 5.3% from the cut, validation 5.1% / 4.2%; -10% / +10% change 3 / 4 pages' readings, off 49.
 * VALLEY.balance: ja-fix pass 3.9% / fail 80% from the cut, validation 0.0% / 12%; -10% / +10% change 0 / 1 pages' readings, off 14. */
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
/** The x-projection of a block (`proj`: ink per column, the block starting at x = `x0`) cut into runs at blank columns (< 2 ink), then each run at
 * its valleys: neighbouring columns set 1–2 px apart leave only a dip, which would merge them into one wide run (and a third column then reads
 * as a sliver). A dip splits only if it is nearly blank next to *both* sides' own peak, and neither side is a thin fringe of the other (the parts
 * of a left-right glyph such as 啊 dip to a few ink pixels, not to none). A single blank column splits too when what lies right of it is furigana-shaped (`RUBY_BESIDE`: at least minWidth px and `narrower`
 * of the width of what lies left of it): a ruby column of a few kana peaks at 20 ink pixels, so one stray pixel in its gap is over VALLEY.depth of it, and merged into its base column it was neither a ruby nor
 * a column (Spy x Family p6's せんそう beside 戦争 read bare; the base's own run was 27 px wide). `valleys` false: the runs at blank columns alone (see `SQUARE`). */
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
/** Which narrow runs are columns. `NARROW`: a run of the x-projection is a column from this share of the glyph width `g` of its block (g is the median of the runs from this share of the
 * widest run: one reference each, merging them into one changed 6 readings on 104 pages, all for the worse: more garbage columns), and a polarity-filtered column is kept from this share of
 * the widest (21 pruned / 273 kept; nearest 0.4828 pruned, 0.5 kept; deleting the prune changed 9 readings on 158 pages, 7 for the worse). Runs: 7406 columns / 2899 slivers, nearest 0.5
 * and 0.4884 (-2.3%): ratios of whole pixel widths, 133 of 10305 within 10%, a continuum. `LEAKED`: a sliver over this share of another column's width is that column's leaked ink, not
 * furigana (1494 / 2612, nearest 0.625 and 0.5; 3 within 10%): without it 43 spurious ruby boxes appear on 34 pages (the column is erased), readings unchanged.
 * `CORE`: the share of a block's short side its inflated box is trimmed by on each side: ink inside another block's trimmed box is that block's lettering, never border art. Deleting it
 * changes 31 readings on 150 pages (about 20 for the worse: single glyphs lost where a column's ink was flooded as the next block's border); not a decision between two values, so no nearest
 * pass or fail: the trim only has to clear the ≈¼ glyph margin the detector's unclip adds. Related deletions on 150 pages: the border flood itself 253 readings (essential), the halo blanking
 * of the opposite polarity 28 (mostly junk glyphs), the neighbour clip of the cells 8 (6 for the worse).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * NARROW.ref: ja-fix pass 0.0% / fail 2.9% from the cut, validation 0.0% / 2.3%; -10% / +10% change 5 / 3 pages' readings, off 73.
 * NARROW.run: ja-fix pass 0.0% / fail 2.9% from the cut, validation 0.0% / 2.3%; -10% / +10% change 14 / 15 pages' readings, off 139.
 * NARROW.prune: ja-fix pass 31% / fail 100% from the cut, validation 3.4% / 0.0%; -10% / +10% change 1 / 1 pages' readings, off 6.
 * LEAKED: ja-fix pass 64% / fail 101% from the cut, validation 25% / 0.0%; -10% / +10% change 1 / 0 pages' readings, off 63.
 * CORE: a number in arithmetic (no pass or fail); -10% / +10% change 36 / 38 pages' readings, off 87. */
const NARROW = 0.5, LEAKED = 0.5, CORE = 0.25;
/** The glyph pitch down a column (line spacing can exceed the glyph width) is searched from `from` to `to` glyph widths; the smallest pitch whose ink score is within `tol` of the best
 * wins (twice the pitch hits a subset of the same blank rows); the grid of cells may start up to `phase` pitches before the first ink; a trailing partial cell counts from `tail` of a
 * pitch. Sweep: `tol` 3517 pass / 107850 fail, nearest 0.1500 on both sides (scores are sums of pixel counts over a median: 977 of 111367 within 10%, a continuum, ja-fix the same);
 * `tail` 3931 / 3444, nearest 0.2000 on both sides (48 within 10%, ja-fix fail 0.1818, -9%). The range and `phase` are search windows, not decisions between readings. The pitch is only
 * fitted when the main columns hold at least `boundaries` cell boundaries between them (a whole count: nearest pass 2, nearest fail 1); with fewer there is nothing to fit it on and the
 * glyph width is the pitch: switching the test off changes 179 pages' readings (the truth gate: CER of the 1:1 matched readings +4.2 [0.5, 9.1], significantly worse).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * PITCH.tol: a number in arithmetic (no pass or fail); -10% / +10% change 53 / 40 pages' readings, off 148.
 * PITCH.tail: a number in arithmetic (no pass or fail); -10% / +10% change 5 / 4 pages' readings, off 101.
 * PITCH.boundaries: ja-fix pass 0.0% / fail 50% from the cut, validation 0.0% / 50%; -10% / +10% change 0 / 0 pages' readings, off 179. */
const PITCH = { from: 0.7, to: 1.8, tol: 0.15, phase: 0.6, tail: 0.2, boundaries: 2 } as const;
/** A column is as wide as its glyph pitch is tall, give or take line spacing: the glyph width `cw` is read off the ink runs of the x-projection, so a left-right glyph whose halves leave a blank dip (口|古 of 咕, 1 px
 * apart) comes out as two columns of half a glyph each, and the pitch (found from the blank rows between glyphs) is then far over `cw`. When a dip cut a run (`columnRuns`) and the pitch is over SQUARE times
 * the glyph width, the dips are not read: the block is cut at blank columns only, and the halves are one column. Sweep (512 pages, 210 calls cut at a dip outside the forced-columns retry): pitch / cw is 0.7 to 1.25 for the 200+ that keep their dips
 * (nearest pass 1.25, ja-fix p24: of its two readings 'ツ'->'ッ' better, 'して'->'て' worse at 1.15 so a mixed pass), and 1.33 to 1.77 for the 33 it merges: 咕 (zh-b1 p22, 1.66), 呵 / 喝 / 咦 / 噢 (1.40-1.72), the pair of ！ beside a column of dots
 * (ja-b1 p131, 1.56) and zh-b1 p131 (1.33: junk 'TC|nKP··.·..' -> '啊……|身体终于能|自由行动了……', the nearest fail): pass 4% under the cut, fail 2% over it, but no unforced crop lies between 1.25 and 1.33, so every cut from
 * 1.26 to 1.32 gives the same sweep. Per band (221 dip-cut crops; improved / worse / unchanged): 1.15-1.25 0/0/9, 1.25-1.33 ja-fix p24 mixed + 3 forced unchanged, 1.33-1.43 3/0/5, over 1.43 14/0/8.
 * ja-fix (tuning) pass 1.25 / no fail; validation fail 1.33. Cut at 1.15 changes 5 more crops (ja-fix p24 mixed, ja-b1 p44 '？'->'?', ja-b2 p11 ruby boxes only, ja-fix p38 flag only), at 1.43 it loses zh-b1 p5, p56, p127, p128, p111.
 * Tried without a ratio: the reading whose pitch/cw is nearer 1 merges real column pairs and flips on near ties; confidence mass is no judge, it grows with the glyph count (咕: 3.85 split, 4.24 merged). */
const SQUARE = 1.3;
/** A cell is `w` glyph widths wide by `h` pitches tall (room for a glyph that overhangs its column or its grid), and the cells of a column are read side by side `gap` pitches apart
 * (CTC merges glyphs that touch). Layout geometry, not a decision between readings: untuned; the retries of LOST read the same cells at other gaps. */
const CELL = { w: 1.2, h: 1.1, gap: 0.35 } as const;
/** `own`: the columns of BIG_COLUMN are read on their own size and pitch; `found`: the pass saw such a column (so a second pass with `own` is worth its time). */
type Grid = { own: boolean; found: boolean };
/** A column of lettering at least this many times the glyph width of the median of the other columns (with two or more others) is read a second time on its own size and pitch (`vertical`). It decides only whether the second reading is made: which reading stands
 * is decided by confidence (mass and mean), so a wrong cut costs time, not readings. Nearest pass 2.24 (lockbox ja-689426 p26: the bold shout 征くぞ!火山へ!! beside three columns of body text, common grid 'Z〈A〉', own grid 征くぞ！火山へ!!! at the 0.9 level; +12% over the
 * cut), nearest fail 1.94 among crops of three or more columns (4 crops of the 512 sweep at 1.9 and over: -3%). On the sweep 44 of the 3988 crops make the second reading (1.1%) and it stood in 28 of them on mass alone; with mass and mean the readings that change are 10 on 13 pages: junk for different junk on the margin ads of zh-soshiki-2 (005, 023, 026, 028, 034: 005, 026
 * and 028 now hold a real phrase, 大好評発売中), zh-b1 p7 better ('来到乐园啦' for '2年二0-一1三…'), ja-b1 p65 'うっ……・' -> '1|うっ……！' (mixed), ja-fix p87 and ja-b2 p11 (junk probe readings that change the page-language probe's text, neutral). Mass alone took in junk glyphs
 * beside a column of dots (zh-b1 p131 and p67: worse) and is why the mean is asked too. THIN (a continuum 1.9 to 2.3), validation evidence except ja-fix p87. */
const BIG_COLUMN = 2;
/** The thickness of a thin stroke over the glyph width: a bar (the prolonged-sound mark in a cell), a free-standing dash and a glyph too thin to be a small kana (`baselineDrop`: a stroke, a dot) share it (one decision, three places). Sweep: bar cells 2448 pass /
 * 34645 fail, dash candidates 4960 / 1930, nearest 0.300 pass and 0.301 fail (widths of whole pixels over a whole-pixel glyph width: 298 and 222 within 10%, a continuum; ja-fix 0.300 / 0.304).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * THIN: ja-fix pass 0.0% / fail 1.4% from the cut, validation 0.0% / 0.3%; -10% / +10% change 13 / 9 pages' readings, off 45. */
const THIN = 0.3;
/** A bar (ー, or the Chinese dash) in a cell is an unbroken stroke at most `thin` glyph widths wide, at least `tall` pitches tall and with `fill` of its box inked; dots (…) are specks at
 * most `thin` wide, at least `tall` tall, whose longest unbroken run is at most `run` pitches. Sweep: `tall` 2172 pass / 276 fail, nearest 0.500 and 0.4925 (-1.5%, ja-fix 0.484 -3%);
 * `fill` 1774 / 398, nearest 0.400 and 0.399 (521 of 2172 within 10%); dots `thin` 2918 / 33894, nearest 0.450 on both sides; `run` 1628 / 814, nearest 0.300 and 0.3008 (ja-fix fail
 * 0.3333, +11%). All ratios of whole pixels: continua, no gap exists to put the cut in; bar-versus-digit is decided by BAR_DIGIT below.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * BAR.tall: ja-fix pass 0.0% / fail 3.2% from the cut, validation 0.0% / 1.5%; -10% / +10% change 7 / 5 pages' readings, off 57.
 * BAR.fill: ja-fix pass 2.0% / fail 1.9% from the cut, validation 0.0% / 0.2%; -10% / +10% change 2 / 1 pages' readings, off 3.
 * DOTS.thin: ja-fix pass 0.0% / fail 0.4% from the cut, validation 0.0% / 0.2%; -10% / +10% change 5 / 2 pages' readings, off 123.
 * DOTS.run: ja-fix pass 2.4% / fail 11% from the cut, validation 0.0% / 0.3%; -10% / +10% change 7 / 2 pages' readings, off 122. */
const BAR = { thin: THIN, tall: 0.5, fill: 0.4 } as const, DOTS = { thin: 0.45, run: 0.3 } as const;
/** A tilde ～ drawn down a vertical column is a thin wave as tall as a cell, which the recognizer (trained on horizontal text, where S is the nearest glyph) reads as a Latin S, "あSSSSS♥♥". A cell read as S (or s) whose ink is shaped like
 * a bar or dots (at most `DOTS.thin` glyph widths wide, at least `BAR.tall` pitches tall: the cut-offs above, no new ones) is that tilde, written 〜 like the ones the recognizer does read. A Latin letter is never so narrow
 * and tall: the sweep's other Latin letters in such a cell are Y, L, A, C, D and i (6 cells), none S, and every S in a cell of this shape is a wave (the 11 of ja-689426 p17, p19, p21 and p24 are 0.33-0.375 wide
 * against the cut 0.45, 17-27% under it; the sweep's pages hold no S in such a cell, so there is no nearest fail). Japanese only, as the other cell shapes.
 * Tests: ocr.test.ts "a Latin S in a thin, tall cell is a drawn tilde". */
export const waveCell = (read: string, size: [number, number], cw: number, pitch: number) => /^[Ss]$/.test(read) && size[0] <= DOTS.thin * cw && size[1] >= BAR.tall * pitch;
/** Small kana (ぁぃぅぇぉっゃゅょ, ッ…) are at most `SMALL_KANA` of the em (the glyph width `cw`, at most the pitch: merged columns can make `cw` wider than a glyph, ja-b1 p95's 見 was 0.56 of a 41 px `cw`) wide and tall.
 * In a vertical column they float high in their cell (upper right of the em square); the recognizer was trained on horizontal lines, where they sit on the baseline, and reads a small ぇ floating mid-cell as 元
 * (ja-fix p16's ねぇ♥ read ね元♥), a っ as 可 (ja-fix p53), a の as 刀 (ja-b2 p14), a ぇ as 光 (ja-b1 p82). Kanji fill their cell in vertical text, so a cell of this size read as a kanji (`kanjiRead`:
 * Japanese only, no small kana on a Chinese page) is suspect, and only such a cell is read again: with its glyph (ink at least THIN of the em each way, so no stroke or dot) set down until its ink ends where an em
 * square's bottom edge is (`baselineDrop`: the rows to move it, 0 when it is not small; `bottom`: its last ink row in the cell, `cellH`: the cell's height, `cw`: the em). The second reading replaces the first only
 * where it differs, has as many characters and a surer weakest one. A small cell read as kana is left alone: the same read-again on every small cell changed 83 readings for these 4 and lost 4 (え for ぇ twice, 1 for い,
 * 日 for 口), most of the rest cosmetic (え/ぇ, ツ/ッ, ` for 、).
 * `SMALL_KANA` separates what is read again from the rest. The 71 ja-fix cells read as a kanji with ink of 0.3 to 0.9 em: two read again change, p16's ぇ 0.704 (17 x 19 of 27) and p53's っ 0.800 (16 x 12 of 20, on the cut);
 * the nearest cell over the cut whose baseline reading would be a surer kana is p37's エ read 工 at 0.87 (+8.7%; not changed in the 0.88 sweep either), the other Han-read cells stay Han or turn to junk. Validation: p82's
 * ぇ is 17 x 19 of 24 (0.79). Ratios of whole pixels, a continuum: no gap to put the cut in. Sweep (512 pages): 5 readings change (p16, p53, ja-b2 p14 and ja-b1 p82 better, ja-b2 p13's junk
 * 造 to 法 a tie), 0 worse. Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * SMALL_KANA: ja-fix pass 0.0% / fail 8.7% from the cut, validation 1.3% / none; -10% / +10% change 1 / 2 ja-fix pages' readings (0.72 loses p53's 可 to っ; 0.88 adds こ三こ to こここ and a junk 只 to 心), off 5 pages. */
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
/** Vertical text sets its brackets turned a quarter: 〈 〉 as ∧ ∨ (an apex in the middle of one third, the two arms across the other) and 「 」 as ㄱ ㄴ (a bar across one third, a leg at the end of the other: at the right under a
 * bar on top, at the left over a bar below), 『 』 the same with two bars. The recognizer reads such a flat, cell-wide glyph as 入, 一, - or nothing (Spy x Family p6's 〈黄昏〉 read '入黄昏…' and lost the 〉), but it
 * reads ヘ, へ, ハ, で and the like, which have these shapes, surely: the shape decides a cell the recognizer is not sure of (`sure`: its weakest glyph under it, or none). A bracket is wider than a small kana
 * (SMALL_KANA of the em) and at most `flat` as tall as wide; `narrow`: the narrow third is at most this share of the wide one; `span`: the wide third is at least this share of the box; `centre`: how far from the middle
 * (share of the box) the apex and the arms lie; `end`: how near an end of the bar the leg lies; `bar`: share of the box's width a row's ink must hold to be a bar's.
 * The 705-page census finds a useful paired-shape confidence plateau at 0.85 (was 0.5). Nearest accepted pair: ja-fix p14's 『 read as 』 at 0.704 (-17%); nearest rejected pair:
 * Spy p14's 一 and で at 0.976 (+15%), which otherwise become false 〈〉. Lone shaped cells cannot change text because `pairedBrackets` rejects them.
 * At 0.765, 0.85 and 0.935 the same four of 144 sure-shape pages change against 0.5: ja-fix p14 and Spy p31 get correct bracket pairs; soshiki p2 and Dandadan p15 remain junk.
 * This moves on one tuning case (ja-fix p14) with validation evidence; no other shape gate moves. Full mutation details and crops: ThinCut/REPORT.md and rules/BRACKET/.
 * BRACKET.flat (THIN): nearest pass 0.826 (ja-fix p39 『, -2.8%; Chainsaw Man p6's kana ヤ at 0.850 is shaped 〉 too: a lone bracket), nearest fail 0.931 (+9.5%: the 〉 of Spy p13's 〈黄昏〉, read 入…丫); ja-fix fail 0.857 (+0.8%, p79, not judged);
 * -10% / +10% (0.765 / 0.935) change 1 / 1 pages' readings (ja-fix p39's 『…』 lost, worse; Spy p13's 〈黄昏〉 read, better: a validation page, not a reason to move the cut).
 * BRACKET.narrow (THIN): accepted at 0.500 (whole pixels, 9 of 18: Spy p1, p31, p20), nearest fail 0.522 (+4.4%, Chainsaw Man p38, art); ja-fix accepted 0.418 (p66, -16%), refused 0.538 (+7.6%, p57); -10% / +10% change 1 / 0 pages' readings
 * (Spy p31's 「…」 read 」…「, worse). BRACKET.span, centre, end, bar: not tuned, whole-pixel shape geometry of ∧ ∨ ㄱ ㄴ: no pass or fail measured apart from the rest. */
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
/** Whether each bracket of `seq` (the brackets of a reading, in reading order) has its partner: an opening one a later closing one of its kind, a closing one an earlier opening one, each partner serving one. A bracket drawn from
 * a cell's shape (a cell the recognizer was unsure of) stands only paired: alone it is mostly art or a kana's stroke read as one (the sweep's 「ぐ, …「!, ♥〉, ば1〉か and 1一〉 against 〈黄昏〉 and 『…』 pairs). */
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
/** Hand-lettered kana of a vertical column share their strokes with kanji (ハ read 八, ん 九, 才 for オ, 口 for ロ), and a recognizer that sees one cell at a time cannot tell which the line means: 八ラ空かして (Chainsaw Man p29), 八メてくだひゃい
 * (ja-689426 p21). A single-glyph cell of `cell` read as a kanji is asked again with only kana allowed (decode `KANA`) when the recognizer is unsure of it (`rubySure` fails) or when its ink is no larger than a kana's (`small`: at most KANA_INK
 * times the median ink of the column's kana, at least two of them) and no kanji beside it is read surely (a word of kanji: 魔力, its 力 is no カ). The cell is ambiguous when `kanaWins`: the kana reading is sure and, against a kanji
 * the recognizer read surely, KANA_MARGIN surer. The reading is not replaced by the kana: a cell cannot say which is meant (吠 read げ at 0.96 in "もっと吠えてみろ", 口 read ロ in 口を離しも, both lines manga-ocr reads right), so the crop
 * is `weak` (see `flagged`) and manga-ocr, which reads the whole line, decides. `skip`: cells that read as a shape (bar, dots, heart, bracket, wave) or sideways Latin.
 * KANA_INK 1.2 and KANA_MARGIN 0.1: a kana's ink against a kanji's, and how much surer than the kanji's own reading the kana-only one must be to doubt a kanji read surely. Sweep (514 pages, PP-OCR only, 866 distinct kanji cells asked on 183 pages: 730 unsure, 136 kana-sized and sure): 49 unsure cells on 37 pages are ambiguous (入→へ ×4, 不→ふ ×3, 才→オ ×3, 卜→ト, 力→カ, 也→や, 促→に, 吠→げ, 口→ロ ×2 …;
 of the lines checked by eye, 吠 and 口 are real kanji, the rest kana or junk). The surety cut is RUBY_MEAN's, a continuum: nearest ambiguous 0.804 (韓→は), nearest not 0.794 (品→る) and 0.782 (光→ぇ). Of the sure cells, the kana
 reading beats the kanji's own in 3 or more by 0.01-0.034 (口→ロ 0.983 against 0.949, 工→エ, 下→で), none by KANA_MARGIN: nearest fail 0.034, 66% under the margin; the only pass is ja-689426 p21 (lockbox) 八→ハ, 0.946 against
 0.817: 0.129 over, 29% over the cut, THIN (one example, no ja-fix cell either way). A false doubt costs a manga-ocr re-read, no worse text (the crop is read whole).
 * Tests: ocr-lookalike.test.ts "a kanji the recognizer is unsure of or of a kana's size is asked again as a kana", ocr.test.ts "a crop with a cell a kana reading contradicts is weak". */
const KANA_INK = 1.2, KANA_MARGIN = 0.1;
export const doubtedKanji = (cell: string[], per: Stat[], skip: (i: number) => boolean, small: (i: number) => boolean): number[] =>
  cell.flatMap((t, i) => (!skip(i) && per[i]!.n === 1 && kanjiRead(t, "japanese") && (!rubySure(per[i]!) || small(i)) && ![i - 1, i + 1].some((j) => per[j] && kanjiRead(cell[j]!, "japanese") && rubySure(per[j]!)) ? [i] : []));
export const kanaWins = (kana: Stat, own: Stat) => kana.n === 1 && rubySure(kana) && (!rubySure(own) || (kana.min ?? 0) - (own.min ?? 1) >= KANA_MARGIN);
/** Whether cell `i`'s ink is a kana's: no more than KANA_INK times the median ink of the column's cells read as other than kanji (`inks`), of which there are at least two. */
export const kanaSized = (inks: number[], cell: string[], i: number) => {
  const ref = cell.flatMap((t, k) => (t && k !== i && !/\p{Script=Han}/u.test(t) && inks[k]! > 0 ? [inks[k]!] : [])).sort((a, b) => a - b);
  return ref.length >= 2 && inks[i]! <= KANA_INK * ref[ref.length >> 1]!;
};
/** CTC drops a glyph now and then, depending on the exact strip width: a cell with ink from `ink` of the glyph area (cw x pitch) and no character is read again with the cells set these
 * `gaps` (pitches) apart, in turn, until it reads. Sweep: 1795 cells asked (704 columns); `ink` 1795 pass / 1002 fail, nearest 0.0803 and 0.0798 (96 within 10%, a continuum, ja-fix fail
 * 0.0765, -4%); the three retries fill 173 (0.5), 72 (0.65) and 119 (0.2) cells. Keeping only [0.5, 0.2] / [0.5, 0.65] / [0.5] changes 22 / 44 / 66 readings on 211 pages, about half of
 * them dropping a junk last glyph and half a real one ("w", ー), and the 113 hand-read crops read 164 / 163 / 163 errors against 164: no clear gain, so the retries are kept as they were.
 * Mutation pass: `ink` 0.072 changes the readings of 6 pages, two of them ja-fix (39 gains a stray ">", 23 a stray "之": worse) and a real "/" and "！" picked up on validation pages; the last gap 0.18
 * changes 14 pages, one on ja-fix (43 "きべ" for "き二": junk for junk) and, on validation pages, a spurious … gone and a spurious イ added: neutral overall. Neither moved.
 * Also the ink of `unread` (the last cell of a column with ink and no reading triggers a second detection at RETRY_SCALE, see `readLeaning`); the flood's ink counts too. Sweep (6 readings extended): nearest pass 0.094 of the glyph area (くせえもの…, +17%), the next 0.24; nearest fail 0.058 (嗯……是啊, -27%): at half the cut (0.04)
 * four more readings change (殺して on ja-fix 23 and ぼく。 real, 是啊…… plausible, 見っけた` junk, the junk one at 0.044), so 0.08 stays. Tuning page ja-fix: pass 0.24 (33), validation 0.094 / 0.36 / 0.38 / 0.43 / 0.60.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * LOST.ink: ja-fix pass 0.8% / fail 4.4% from the cut, validation 0.3% / 0.1%; -10% / +10% change 6 / 1 pages' readings, off 62.
 * LOST.gap0: a number in arithmetic (no pass or fail); -10% / +10% change 24 / 32 pages' readings, off 27.
 * LOST.gap1: a number in arithmetic (no pass or fail); -10% / +10% change 14 / 14 pages' readings, off 11.
 * LOST.gap2: a number in arithmetic (no pass or fail); -10% / +10% change 14 / 12 pages' readings, off 26. */
const LOST = { ink: 0.08, gaps: [0.5, 0.65, 0.2] } as const;
/** Whether a column's box ended inside its first or last glyph and the border flood took the rest: the first or last cell holds ink (its own, `inks`, plus what the flood took, `taken`) of at least `ink` px and read
 * nothing (the cell grid, fitted to the ink, may stand a cell off, leaving the first one empty), or the flood took at least `ink` px past the grid's first or last cell (`ends`, in px, see `floodedInk`: the grid is fitted to the
 * ink that survived the flood, so a glyph taken whole has no cell at all: jump/ja-dandadan-1 p8's 金も無えし lost し and ヤれもしねえ女 its 女, and the え in front of the cut read 元). A cell in the middle of a column is no cut.
 * `kinds`: a cell read by its shape (bar, dots, heart) is read. Reuses LOST.ink, no cut-off of its own: it decides only whether the column is detected again at the coarser scale (a pass over the crop), never a
 * reading, which stands on `extended` alone. Sweep (512 pages, 3992 crops): `ends` alone asks for 291 more second readings (7.3% of the crops; 237 were asked before), 34 of them add glyphs. The three looked at
 * that add none were a balloon's outline crossing the column's end and a ～ the recognizer never reads. The amount of ink past the grid does not tell the two apart (0.08-0.12 of the glyph area: 11 accepted of 76, over 0.5: 7 of 40).
 * A flooded thin long stroke asks for none (see `floodedInk`): the dashes of ocr-traildash.test.ts came out as ーー. */
export const unread = (cell: string[], inks: number[], taken: number[], kinds: string[], ink: number, ends: [number, number] = [0, 0]): boolean =>
  ends.some((k) => k >= ink) || [0, cell.length - 1].some((i) => i >= 0 && !cell[i] && !kinds[i] && inks[i]! + taken[i]! >= ink);
/** The ink the border flood took from the stretch of a column past its grid's end, `rows` by row (`n` ink px, `x1`..`x2` their extent), as `unread` counts it: all of it, except a thin long stroke (under `thin` px wide, at
 * least `long` rows from its first ink row to its last: a dash or line hanging off the column, which `trailingDash` is there for; read again at the coarser scale it came out as two or more ー glyphs). A ！ is thin too, but a glyph
 * long: a ！'s stem is under a glyph long (0.59 on zh-b1 p54, whose ！ the thin-stroke rule alone lost) and counts, the dashes of ocr-traildash.test.ts are 1.76 (nearest pass and fail both far from `long`: 1.3 of a
 * glyph). `thin` is THIN and `long` DASH.min, no cut-off of their own. */
export const floodedInk = (rows: { n: number; x1: number; x2: number }[], thin: number, long: number): number => {
  const ink = rows.filter((r) => r.n), k = ink.reduce((s, r) => s + r.n, 0);
  const width = Math.max(...ink.map((r) => r.x2)) - Math.min(...ink.map((r) => r.x1)) + 1, length = rows.indexOf(ink.at(-1)!) - rows.indexOf(ink[0]!) + 1;
  return ink.length && width < thin && length >= long ? 0 : k;
};
/** A glyph no cut glyph is read as in a CJK line: a Latin letter, a digit or a modifier symbol (ü, 1, 8, a backtick). Sweep (3991 crops, 48 second readings that `extended` accepted): 5 added one (ja-b2 p2's `ü\``
 * for a drawn !!!, zh-b1 p120's `1` and `8` beside real marks, ja-b2 p34's 8 in a drawing's reading), all junk; none of the 43 others added one. */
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
/** Whether a second reading `b` of a crop only extends the first, `a`: the same lines, each unchanged or with glyphs added at its end (the glyph the box cut), nothing read differently, except the glyph
 * in front of the addition: it sits next to the cut, read without the right context its neighbour gives it (え read 元 where し had been taken, jump/ja-dandadan-1 p8 金も無元 -> 金も無えし), so the second reading may
 * read it differently when it keeps every glyph before it and a line has one at least (a one-glyph line has nothing to compare: the 12 sweep readings that differ only there, 劉 -> 營國, 酒 -> *オ, 才 -> 龙森, 0 -> 世2 and eight more, read one glyph as others).
 * A bracket the second reading has at a line's start (see BRACKET: a box that cut the column's end also stops short of the first glyph's shape, ゲリライベント with its 『サプライズ』 beside it) is no difference.
 * Structural, no cut-off: a reading's confidence cannot tell a cut glyph from a scribble (sweep, 300 retries: the 80 that read with more confidence mass held about 20 real corrections and 60
 * junk or scarcely different readings, at any confidence from 0.06 to 1.0). The readings that only add glyphs to a reading of ink: 6 pages added at the end of a line (采到咯！, 只有我, 似曾相识, 习惯了,
 * ゲリライベント, くせえもの……), all real; 3 at its start (a stray 三 twice, a stray '.'), all junk, so the start is left out. The changed glyph in front of the addition decides 3 of the 535 second readings of the sweep: ja-fix p19's
 * 弓 -> うッ♥ (real), zh-b1 p65's 「 -> ：：上 and ja-b2 p34's 个个人 -> 个个个8 (junk for junk, the second is a drawing). `tidied` takes the junk out of the additions first (the 8 goes). */
export const extended = (a: string, b: string): boolean => {
  const x = a.split("\n"), y = b.split("\n"), bare = (l: string, t: string) => (BRACKETS.includes(t[0] ?? "-") && !l.startsWith(t[0]!) ? t.slice(1) : t);
  return x.length === y.length && a !== b && x.every((l, i) => { const t = bare(l, y[i]!); return t === l || (t.length > l.length && (t.startsWith(l) || (l.length > 1 && t.startsWith(l.slice(0, -1))))); });
};
/** Latin set sideways in a column (a band name) is turned and read by the Latin recognizer; its letters must read `sure` or better (444 pass / 3722 fail, nearest 0.9000 and 0.8996: 677 within 10%,
 * a continuum, ja-fix 0.9 / 0.8987) and a run needs `letters` real letters (11 pass, all real runs; nearest fail 2 letters: two kana misread as letters passed as often as real words). A letter
 * more than `gap` glyph widths from the last starts a new run (37 passes / 300 fails, nearest 1.624 and 1.459, +8% and -3%): no sweep reading depends on it (0 changes on 170 pages) but it is not
 * dead: without it three isolated guesses far apart along a column merge into one run, pass the letter count, and the cells between them, real kana included, are blanked (unit test
 * `sidewaysRuns`). It fired on 33 pages. Whether a run replaces the kana is decided by SIDEWAYS_KANA. Few cases (11 runs in 512 pages, none on ja-fix). A three-letter word set sideways in a
 * column two glyphs long is read as Latin (unit test).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * SIDEWAYS.sure: ja-fix pass 0.0% / fail 0.1% from the cut, validation 0.0% / 0.0%; -10% / +10% change 0 / 1 pages' readings, off 12.
 * SIDEWAYS.gap: ja-fix pass 10% / fail 2.7% from the cut, validation 8.3% / 3.8%; -10% / +10% change 0 / 0 pages' readings, off 0.
 * SIDEWAYS.letters: ja-fix pass none / fail 33% from the cut, validation 0.0% / 33%; -10% / +10% change 0 / 0 pages' readings, off 192. */
const SIDEWAYS = { sure: 0.9, gap: 1.5, letters: 3 } as const;
/** The ink rows of a ruby column merge into glyph bands when the gap is at most `merge` of the ruby's glyph width (6757 pass / 179 fail, nearest 0.2500 and 0.2521, +0.8%: whole pixels,
 * a continuum); a ruby that overlaps a sideways Latin run by `latin` of its span is that run's furigana (1 page, 1 case: kept for it; no reading is added). A band from `min` to `max`
 * glyph widths is one glyph (`max`: 101 bands pass / 62 fail, nearest 1.556 and 1.636, ±3%; `min`: 163 / 29, nearest 0.4 and 0.345, +14% / -1.5%; 45 pages): touching or ambiguous groups stay unannotated. No
 * sweep reading depends on it (0 changes on 511 pages: the accept gate needs one sure kana per band) but it also bounds the recognizer strip: a candidate 8 px wide with a 1000 px band would
 * allocate 7 MB (4000 px: 113 MB) before the kana test runs.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * RUBY_BAND.merge: ja-fix pass 0.0% / fail 0.8% from the cut, validation 0.0% / 1.7%; -10% / +10% change 0 / 0 pages' readings, off 1.
 * RUBY_BAND.min: ja-fix pass 1.5% / fail 43% from the cut, validation 14% / 14%; -10% / +10% change 0 / 0 pages' readings, off 0.
 * RUBY_BAND.max: ja-fix pass 13% / fail 2.8% from the cut, validation 2.3% / 6.3%; -10% / +10% change 0 / 0 pages' readings.
 * RUBY_BAND.latin: ja-fix pass none / fail none from the cut, validation 100% / none; -10% / +10% change 0 / 0 pages' readings, off 0. */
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
/** A dash ― ending the text is `min` to `max` glyph widths long (21 dashes: nearest pass 1.300 and 3.303, -5.6%; of 4939 other strokes the nearest is 1.297: whole pixels; no fail at the long
 * end, the longest stroke in the sweep that is not a border is 3.3), with `fill` of its box inked (7 pass, nearest 0.98; 14 fail, nearest 0.7486, -6% on ja-fix 61: within 10% of the cut,
 * a curved line is that dense, a straight dash is 1.0, so the cut sits in the empty 0.75-0.98) and at least `thick` px thick (whole pixels: nearest pass 2, nearest fail 1 px; a hairline is
 * not a stroke); the search windows are `side` glyph widths either side of the column, `level` and `under`
 * (pitches) along it, `centred`: the centre within that of the column, `spacing`: the column spacing when there is one column. Windows, not decisions between readings: untuned.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * DASH.min: ja-fix pass 2.6% / fail 1.1% from the cut, validation 0.0% / 0.2%; -10% / +10% change 0 / 0 pages' readings, off 49.
 * DASH.max: ja-fix pass 38% / fail none from the cut, validation 5.6% / none; -10% / +10% change 0 / 0 pages' readings.
 * DASH.fill: ja-fix pass none / fail 6.4% from the cut, validation 23% / 42%; -10% / +10% change 0 / 0 pages' readings, off 4.
 * DASH.thick: ja-fix pass 0.0% / fail 50% from the cut, validation 0.0% / 50%; -10% / +10% change 0 / 0 pages' readings, off 0. */
const DASH = { min: 1.3, max: 3.5, fill: 0.8, thick: 2, side: 0.6, level: 0.5, under: 1.1, centred: 0.3, spacing: 1.4 } as const;
type Letter = [string, number, number];
type Run = [Letter, ...Letter[]];
/** The runs of Latin letters in the reading `items` ([character, position across the strip 0 to 1, probability]) of a column stood on its side (`len` px long, `cw0` px wide): letters
 * the recognizer is sure of (SIDEWAYS.sure) in a row, spaces inside the row allowed, and a letter more than SIDEWAYS.gap glyph widths from the last one starts a new run (isolated guesses far
 * apart along a column are not a word, and a run would blank every cell between them, real kana included). A run needs SIDEWAYS.letters real letters (not counting plain strokes, which a
 * turned 一, 二 or 三 also reads as). ponytail: a sideways two-letter word stays kana: two kana misread as letters passed as often as real words (sweep).
 * A run is never empty (the type says so): it starts at a letter, and the letters it needs are counted in it, so with SIDEWAYS.letters at 3 an empty one could not pass; the type keeps the
 * reader (`vertical`, which takes the first and last letter) safe for any value of the constant (at 0 the run built from nothing used to crash it). */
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
/** A bullet is one symbol the dictionary holds under several characters (· ・ • ● ∙ …), and the recognizer splits its probability among them: ja-fix p26's second list item has 0.36 of
 * the mass over them (0.14 ・, 0.12 ·, 0.07 •, 0.03 ●) against 0.44 for the blank, and lost its bullet while its neighbours (0.93, 0.73 over the same classes) kept theirs. Before a line's
 * first glyph (within its first em: `recognize`) a blank that wins is read as the bullet when the bullet characters together hold at least BULLET_LEAD of the step and more than any
 * other character: [index, mass], or [0, blank's] where no bullet is written. Only at the line's start: anywhere in the strip it put "●·" before "-【" on ja-b1 p33 and zh-b1 p33
 * (the same crop, 35% into a strip of 80 steps, mass 0.26).
 * BULLET_LEAD: tuned on ja-fix p26 alone (the one list in the sweep with a missed bullet). Nearest pass 0.28 (the same bullet read from a tighter crop: 12% above the cut, just clear of the 10% guard
 * and resting on that single bullet; 0.36 in the page read). Nearest fail 0.15 (40% below): at that cut a false "●" starts "-【" and "●" on ja-b1 p33,
 * the sweep's only other changes. At 0.25 the 512-page sweep changes one reading (p26's, which gains its bullet) and the 40-page truth set shows 0 differences on every metric.
 * Test: ocr.test.ts "a bullet the recognizer splits over its look-alikes…". */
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
/** The share of a ruby candidate's inked rows (first to last row holding any ink) that lie in glyph bands (`rubyBands`): furigana is kana one after another, a drawn effect's strand or a fringe of art beside a column is a
 * few specks of rows far apart. A column whose ruby candidates all fall under it carries no furigana: the ink the box cuts out beside it stays flooded (ja-fix p68, ja-b1 p105: the effect's ink, un-flooded, was read as lettering).
 * Cut-off table (fixtures/regress/cutoffs-P9.md; crops in fixtures/regress/rules/<name>/):
 * RUBY_FILL: sweep and 193 Jump pages, the 325 columns it decided (cut ink lay over them): 32 stay flooded, 293 are un-flooded; a continuum with no gap (THIN): nearest pass 0.205 (Spy p49, real furigana of 写真: +2.5%) and 0.212 (ja-b1 p65,
 * a lettering column), nearest fail 0.198 (Spy p46, real furigana whose kana lie far apart: -1%), 0.193 (Spy p45) and 0.171 (ja-b1 p104, art). Real furigana and non-furigana lie on both sides, 0.09 to 0.29: real furigana fails down to 0.09
 * (Spy p14), art passes at 0.256 (zh-b1 p121) and 0.286 (the speck column of ja-b1 p92, as before). Tuning ja-fix: fail 0.069 (p61) and 0.10 (p68), drawn effects (-65%, -50%); pass 0.524 (p22, +162%); the rest is validation.
 * -10% / +10% (0.18 / 0.22) change 0 / 2 pages' readings (0.22 loses 写真 on Spy p49, worse; ja-b1 p65 ? -> ？).
 * Removal improves three readings but newly sends junk on ja-fix p68 ('で') and ja-b1 p105 ('こっえ'), whose previous readings were dropped: rejected for the alpha. */
const RUBY_FILL = 0.2;
// CHW float in BGR order (PaddleOCR trains on cv2 images)
function tensor(s: Rgba, mean: number[], std: number[]): ort.Tensor {
  const f = new Float32Array(3 * s.w * s.h), n = s.w * s.h;
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) f[c * n + i] = (s.d[i * 4 + (2 - c)]! / 255 - mean[c]!) / std[c]!; // not tuned: 3 colour channels, B first
  return new ort.Tensor("float32", f, [1, 3, s.h, s.w]);
}

/** The detector's input size: a crop is scaled so its short side reaches `short` px (a small bubble is enlarged, a larger crop is not shrunk for this) and its long side stays within `long`,
 * then both are rounded to a multiple of `stride` (the model's downsampling, not tuned) and never under one stride. Where the first version took 320 and 960 is not recorded (not tuned on
 * ja-fix). Mutation pass on the sweep: `short` 288 or 352 changes the readings of 197 and 195 pages (the examples gain 是, 的, 吧 and HARÉ and lose one 경→정), and the truth gate
 * (40 validation pages) finds 288 significantly worse (CER, confident readings +0.8 [0.1, 1.7]) and 352 changes 9 pages without a significant difference; `long` 864 or 1056 changes 117 and 105
 * pages (Spanish lines read better, Japanese strips worse). A continuum of whole-pixel crop sizes, no nearest pass or fail.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * DET_SIDE.short: a number in arithmetic (no pass or fail); -10% / +10% change 197 / 195 pages' readings.
 * DET_SIDE.long: a number in arithmetic (no pass or fail); -10% / +10% change 117 / 105 pages' readings. */
const DET_SIDE = { short: 320, long: 960, stride: 32 } as const;
/** Detector boxes are on one row of text when their vertical overlap is more than this share of the shorter box's height (the words of a line come back as separate boxes, `lines`). Ratios of
 * whole pixels, a continuum (nearest pass 0.0%, nearest fail 0.4% from the cut); the mutation pass: 0.45 or 0.55 changes the readings of 5 and 7 pages, switching the test off those of 93,
 * and the truth gate finds that significantly worse (end-to-end CER +2.0 [0.2, 5.2]: garbled Spanish chat and staff lines).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * ROW_OVERLAP: ja-fix pass 0.3% / fail 0.5% from the cut, validation 0.1% / 0.4%; -10% / +10% change 5 / 7 pages' readings, off 93. */
const ROW_OVERLAP = 0.5;
/** The recognizer's input strip: `height` px high (the models' input) and as wide as the crop's aspect ratio makes it, within `minWidth` and `maxWidth` px (a bound on the allocation and the
 * time of a very long strip). Model input, not tuned. */
const REC_STRIP = { height: 48, minWidth: 16, maxWidth: 3200 } as const;
/** Which recognizer outputs are emoji (index = output id, 0 the blank): 1 for a character that draws as a picture by default (🎶 🙌 ❗), 0 for the text symbols (♥ ☆ ‼ ♪) and every letter. The
 * multilingual PP-OCR dictionaries hold ~750 of them, and a drawn glyph the recognizer has no letter for (ja-b3 p1's bold "!?" pair set side by side in one cell) is read as the nearest, 🎶🙌, at 0.64 and 0.67
 * with every real character under 0.03: a confident guess that went to the translator as text and came back as 'Ehehe🎶'. Manga and webtoon lettering is never emoji, so none is ever read. */
export const emojiMask = (chars: string[], C: number) => Uint8Array.from({ length: C }, (_, c) => (c > 0 && /\p{Emoji_Presentation}/u.test(chars[c - 1] ?? " ") ? 1 : 0));
/** The output the CTC decode takes at the step whose probabilities start at `p[off]`: the likeliest of the blank (0) and the `allowed` characters that are not `banned`. A banned output keeps its probability out of the
 * reading (not renormalized into the others), so a step only emoji claimed reads as the blank or as a character with a low confidence, and the crop is weak (`flagged`): manga-ocr, which reads the whole line, decides. */
export function bestStep(p: Float32Array, off: number, C: number, allowed: Uint8Array | undefined, banned: Uint8Array): number {
  let best = 0;
  for (let c = 1; c < C; c++) if ((!allowed || allowed[c]) && !banned[c] && p[off + c]! > p[off + best]!) best = c;
  return best;
}
/** `base`: URL of the ocr/ dir holding det.onnx, rec-<model>.onnx and dict-<model>.txt (model: korean, latin, cjk). */
export function createOcr(base: string) {
  const session = (f: string) => fetch(base + f).then((r) => r.arrayBuffer()).then((b) => ort.InferenceSession.create(new Uint8Array(b), { executionProviders: ["wasm"] }));
  let det: Promise<ort.InferenceSession> | undefined;
  const rec: Record<string, Promise<[ort.InferenceSession, string[]]>> = {};
  const emoji = new WeakMap<string[], Uint8Array>();
  const recOf = (lang: Lang) => {
    const model = cjk(lang) ? "cjk" : lang;
    return (rec[model] ??= Promise.all([session(`rec-${model}.onnx`), fetch(`${base}dict-${model}.txt`).then((r) => r.text()).then((t) => t.replace(/\n$/, "").split("\n"))]));
  };

  // text lines of a crop, grouped into rows (words of one line come back as separate boxes) read left to right, plus
  // the median slant of the elongated lines (radians, y down)
  async function lines(img: Rgba, scale = 1): Promise<[Row[], number, Row]> {
    const d = await (det ??= session("det.onnx"));
    // short side → DET_SIDE.short (small bubbles), long side ≤ DET_SIDE.long, both multiples of DET_SIDE.stride
    const k = Math.min(DET_SIDE.long / Math.max(img.w, img.h), Math.max(1, DET_SIDE.short / Math.min(img.w, img.h))) * scale;
    const W = Math.max(DET_SIDE.stride, Math.round((img.w * k) / DET_SIDE.stride) * DET_SIDE.stride), H = Math.max(DET_SIDE.stride, Math.round((img.h * k) / DET_SIDE.stride) * DET_SIDE.stride);
    const out = await exclusive(() => d.run({ [d.inputNames[0]!]: tensor(resize(img, W, H), [0.485, 0.456, 0.406], [0.229, 0.224, 0.225]) }));
    const prob = out[d.outputNames[0]!]!.data as Float32Array;
    const { boxes, slants } = detections(prob, W, H, k, img.w, img.h);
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

  /** Characters of one strip with their position across it (0–1), from the CTC timestep that emitted them. `only`: the characters the strip can hold (a furigana run is kana): no other is ever emitted, and a character's
   * confidence is its share of the probability the allowed characters hold at that step (a kana the recognizer reads as 主 is a kana it is sure of among kana). */
  async function recognize(img: Rgba, lang: Lang, stat?: Stat, only?: RegExp): Promise<[string, number, number][]> {
    const [s, chars] = await recOf(lang);
    const W = Math.min(REC_STRIP.maxWidth, Math.max(REC_STRIP.minWidth, Math.round((REC_STRIP.height * img.w) / img.h)));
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
        if (stat) tally(stat, ch, v);
      }
      last = best;
    }
    return text;
  }

  const KANA = /^[\p{Script=Hiragana}\p{Script=Katakana}ー]$/u;
  /** A furigana run read as an annotation: its glyphs (`bands`: where each lies along the run, `across`: where the run lies across it, `vertical`: a column) cut out, each centred in a square cell, the cells
   * side by side and read as one strip (the recognizer reads the thin strip of a ruby column or row worse than kana set apart). `g`: the run's glyph size. The reading when it is annotation: every band one kana it is
   * sure of (`rubySure`), nothing else; undefined otherwise. `kanaOnly` (a row's furigana): the strip is decoded among kana and a glyph's confidence is its share of the kana's probability (the recognizer reads small kana as
   * 主人え人 at 0.57; among kana まんえん at 0.82 or more); a column's furigana keeps the plain reading, so RUBY_MEAN / RUBY_MIN stay what they were measured on. The share is a test of this strip alone: it never reaches a crop's flags. */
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
    // the box of a block that held furigana also cuts through the lettering of the column it stands beside (the ruby's block box overlaps its base column): ink joined to the border that ends inside the window
    // and lies over such a column's own width is that column's lettering, not outline. Only over a column that carries furigana: elsewhere the flood stays as it was. The ink is taken back tentatively, and a column
    // whose furigana columns are then mostly specks (their ink rows are mostly outside glyph bands, see RUBY_FILL) carries none: a stroke of art or a drawn effect beside a column is no ruby, and the ink it cut stays flooded
    // (ja-fix p68, ja-b1 p105: the effect's ink, un-flooded, was read as lettering). The furigana of a block the box cut is itself flooded ink until its neighbours are taken back, so the test comes after.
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
    const rubyBoxes: Furigana[] = [], boxOf = new Map<(typeof cols)[number], Furigana>();
    for (const r of ruby) {
      let top = r.y2, bottom = r.y1;
      for (let y = r.y1; y < r.y2; y++) for (let x = r.x1; x < r.x2; x++)
        if (!deadFor(r, x, y) && isInk(x, y, r.bg, r.sign)) { top = Math.min(top, y); bottom = y + 1; break; }
      if (top < bottom) { const box = { x1: r.x1, y1: top, x2: r.x2, y2: bottom }; rubyBoxes.push(box); boxOf.set(r, box); }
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
    const out: string[] = Array(infos.length).fill("");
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
      // Latin set sideways in a column (letters turned 90° clockwise, running down it: a band name) is read by upright cells as kana.
      // The column stood on its side is read by the Latin recognizer; a run of at least three letters it is sure of (not counting
      // plain strokes, which a turned 一, 二 or 三 also reads as) is a candidate. Whether it is Latin is decided below, by the
      // kana reading of its cells.
      const sideRuns: { a: number; b: number; read: [number, string, number][] }[] = [], latin = new Map<number, string>(), latinStat: Stat = { sum: 0, n: 0 }, sides: [number, number][] = [];
      if (n > 0 && !ruby.has(c.source)) {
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
      // A kanji the recognizer reads in a cell that, with only kana allowed, reads as a kana as surely as furigana must (see `doubtedKanji`) is a glyph it cannot place: the crop is `weak` and manga-ocr, which reads the whole line, decides
      const doubted = lang === "japanese" ? doubtedKanji(cell, per, (i) => !!kinds[i] || latin.has(i), (i) => kanaSized(inks, cell, i)) : [];
      let ambiguous = 0;
      if (doubted.length) {
        const kana = await decode(gap, cells, KANA);
        for (const i of doubted) if (kanaWins(kana.per[i]!, per[i]!)) ambiguous++; // the cell keeps its reading and its confidence: the kana-only share is no part of the flags
      }
      // a flat, cell-wide glyph the recognizer is unsure of whose shape is a vertical bracket's is that bracket (see BRACKET): its cell's reading is no glyph and no confidence, as a heart's. Japanese only: the
      // sweep's Chinese readings gained a stray 〈 or 〉 more often than a real 「. An opening bracket never ends a column and a closing one never starts it (a line cannot break there): the sweep's へ, 。 and ！ read as one.
      // A column that reads nothing else is no bracket (strokes of art: 'SW' became '「' and lost its faint flag). Only a bracket with its partner in the reading stands (`keep`, from `vertical`'s first pass: see `pairedBrackets`).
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
      own.ambiguous = ambiguous;
      // what `unsure` counts is what the column finally says: not a cell a shape replaced (a bar's guess 'l', dots), a cell recovered with its own reading
      const settled = settledStat(per, kinds, latin, recovered, digit);
      own.ul = settled.ul; own.doubts = settled.doubts;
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
        } else { const box = boxOf.get(r); if (box) box.base = cell.slice(first, last + 1).join(""); }
      }
      // Ruby the annotation check above rejected is read here as a column of its own, and unclear furigana comes out as
      // unrelated kanji that was then translated as dialogue. Ordinary narrow kana reads as surely as an annotation must.
      if (ruby.has(c.source) && !rubySure(own)) continue;
      if (stat) absorb(stat, own);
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
    let won = flat, kept = own, redo = rowsRead.get(flat);
    if (lean) {
      const lv = level(img, lean), [lrows, , lboxes] = await lines(lv, scale), s: Stat = { sum: 0, n: 0 }, r = await readRows(lv, lrows, lboxes, lang, s);
      if (s.sum > own.sum) { won = { ...r, ruby: r.ruby.map((b) => ({ ...unlevel(b, img, lv, lean), ...(b.base && { base: b.base }) })) }; kept = s; redo = undefined; } // not tuned: the reading with more confidence mass wins (ratio 1, see TILT_GAIN)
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
      const again = await cleanRead(img, lang, scale, levelled, kept, redo);
      if (again) { won = again.r; kept = again.stat; }
    }
    if (stat) absorb(stat, kept);
    return won;
  }

  /** `cleanRead`'s results by crop and arguments: the language probe, its retry at RETRY_SCALE and the page-language read each reach it for the same crop, and the
   * reading is deterministic (P9Speed: ja-fix p22 read 38 faces for 19 distinct crops). ponytail: only the last CLEAN_MEMO crops are kept, a page's crops are read within a few calls of each other. */
  const cleanMemo = new Map<string, Promise<Reread | undefined>>(), CLEAN_MEMO = 64; // not tuned: a cache size, not a decision
  /** Outlined lettering (light faces in a thick dark outline, or the reverse, over busy art; black glyphs in a thick white halo) that reads as garbage (`kept`: the reading's
   * confidence, under CLEAN_TRIGGER on average) is read again from the faces alone, drawn dark on white: the binarized art around them is what the first reading choked on. The faces
   * come two ways, `outlinedFaces` and `enclosedFaces` (a halo the lettering is inside), and a reading wins when `cleanWins` over the kept reading and the one before it. The kept
   * reading is the better of its rows and its columns (`redo`, the forced column read that `read` does next when no faces win): a halo's faces read as rows are confident in any order,
   * and would beat a columns reading that is right. */
  async function cleanRead(img: Rgba, lang: Lang, scale: number, levelled: boolean, kept: Stat, redo?: () => Promise<Reread | undefined>): Promise<Reread | undefined> {
    if (kept.n && kept.sum / kept.n >= CLEAN_TRIGGER) return undefined;
    let h = 2166136261; // FNV-1a over the crop's bytes
    for (let i = 0; i < img.d.length; i++) h = Math.imul(h ^ img.d[i]!, 16777619);
    const key = `${img.w}x${img.h}:${h >>> 0}:${lang}:${scale}:${levelled}:${kept.sum}/${kept.n}:${redo ? 1 : 0}`;
    let once = cleanMemo.get(key);
    if (!once) {
      if (cleanMemo.size >= CLEAN_MEMO) cleanMemo.delete(cleanMemo.keys().next().value!);
      cleanMemo.set(key, (once = facesRead(img, lang, scale, levelled, kept, redo)));
    }
    const got = await once;
    if (!got) return undefined;
    // a fresh copy for each caller, still registered for its forced column retry (`rowsRead` is keyed by the reading object)
    const r = { ...got.r }, retry = rowsRead.get(got.r);
    if (retry) rowsRead.set(r, retry);
    return { r, stat: { ...got.stat } };
  }
  async function facesRead(img: Rgba, lang: Lang, scale: number, levelled: boolean, kept: Stat, redo?: () => Promise<Reread | undefined>): Promise<Reread | undefined> {
    // the columns retry (`redo`) can only raise the bar, so it is read for the first faces reading that passes the kept one: a crop whose faces all read under it never pays for it here
    let won: Reread | undefined, bar = kept.sum, floor = bar, barred = false;
    for (const faces of [outlinedFaces(img), enclosedFaces(img)]) {
      if (!faces) continue;
      const [rows, , boxes] = await lines(faces, scale), s: Stat = { sum: 0, n: 0 }, r = await readLeaning(faces, rows, boxes, lang, scale, s, levelled, false);
      const wins = () => cleanWins(s, r.text, bar, won && { stat: won.stat, floor });
      if (!wins()) continue;
      if (!barred) { barred = true; bar = floor = Math.max(bar, (await redo?.())?.stat.sum ?? 0); }
      if (wins()) { won = { r, stat: s }; bar = s.sum; }
    }
    return won;
  }
  /** The text lines of a crop, after rotating it level when its lines slant by more than LEVEL_SLANT (see `lines`): upright detection of slanted lines overlaps
   * their neighbours. `img` is the crop as read (the rotated one when `tilted`), `back` takes a reading's furigana boxes back to the original crop. */
  async function upright(source: Rgba, scale: number) {
    let img = source, [rows, slant, boxes] = await lines(img, scale);
    const tilted = Math.abs(slant) > LEVEL_SLANT;
    if (tilted) [rows, , boxes] = await lines((img = level(source, slant)), scale);
    const back = (r: OcrResult): OcrResult => (tilted ? { ...r, ruby: r.ruby.map((b) => ({ ...unlevel(b, source, img, slant), ...(b.base && { base: b.base }) })) } : r);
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
    const { img: lv, rows, boxes, tilted, back } = await upright(img, scale);
    const first = cjk(lang) ? await readLeaning(lv, rows, boxes, lang, scale, stat, tilted) : await readRows(lv, rows, boxes, lang, stat);
    const again = await rowsRead.get(first)?.(), r = again?.r ?? first;
    // Tight vertical columns can merge into a wide blob at the detector's usual scale. Retry only an empty CJK read.
    return back(r.text || scale !== 1 || !cjk(lang) ? r : await read(lv, lang, stat, RETRY_SCALE));
  }
  // the Korean and Latin readings of one crop (language probe) look for the same hearts
  const heartMemo = new WeakMap<Rgba, [number, Row]>();
  const heartsOf = (img: Rgba, size: number): Row => {
    const known = heartMemo.get(img);
    if (known && known[0] === size) return known[1];
    const found = heartBoxes(img, size);
    heartMemo.set(img, [size, found]);
    return found;
  };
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
    const hearts = cjk(lang) || !spans.length ? [] : heartsOf(img, median(spans.map((s) => s[3] - s[1])));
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
    for (const [ri, put] of notes) for (const [at, note] of put.sort((a, b) => b[0] - a[0])) texts[ri] = texts[ri]!.slice(0, at) + note + texts[ri]!.slice(at);
    for (const text of texts) if (text.trim()) out.push(text.trim());
    const result = flagged({ text: out.join("\n"), ruby: rubyBoxes }, own, lang, false, img.h >= img.w);
    if (cjk(lang) && boxes.length) {
      let retry: Promise<Reread | undefined> | undefined; // read once: `cleanRead` asks for it too
      rowsRead.set(result, () => retry ??= (async () => {
        // Columns set so tight that the detector joined them into row-like boxes read as rows: right characters, transposed.
        // A reading is no evidence of its own direction (each glyph reads as confidently in the wrong order), so rows keep the
        // crop unless they read poorly and the columns clearly read better, with a column holding more than one glyph.
        if (rowsStand(own)) return undefined;
        const alt: Stat = { sum: 0, n: 0 }, v = await vertical(img, boxes, lang, alt, true);
        if (!v?.text || !columnsWin(own, alt, v.text)) return undefined;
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
    const reads = {} as Record<"korean" | "latin" | "cjk", Reading & { ruby: Box[]; weak?: true; rows?: true; short?: true; garbled?: true; faint?: true; doubt?: number }>;
    let redo: (() => Promise<Reread | undefined>) | undefined, cjkStat: Stat = { sum: 0, n: 0 };
    for (const [model, lang] of [["korean", "korean"], ["latin", "latin"], ["cjk", "japanese"]] as const) {
      // only the CJK reading stands leaning columns upright: Korean and Latin keep the crop as it is
      const stat: Stat = { sum: 0, n: 0 }, r = model === "cjk" ? await readLeaning(img, rows, boxes, lang, scale, stat, tilted, false) : await readRows(img, rows, boxes, lang, stat);
      if (model === "cjk") { redo = rowsRead.get(r); cjkStat = stat; }
      reads[model] = { ...r, score: stat.sum, min: stat.min };
    }
    let lang = pickLang(reads), cleaned: Reread | undefined;
    // the faces-only reading (see `cleanRead`) is tried when the CJK reading is the one that could win: its lettering may be what
    // made the crop read as nothing, so the language is decided again with it
    if (lang === "" || lang === "japanese") {
      cleaned = await cleanRead(img, "japanese", scale, tilted, cjkStat, redo);
      if (cleaned) { reads.cjk = { ...cleaned.r, score: cleaned.stat.sum, min: cleaned.stat.min }; lang = pickLang(reads); }
    }
    if (!lang && scale === 1) return back(await script(img, RETRY_SCALE));
    if (lang === "" || lang === "chinese") return { text: lang, ruby: [], ...(lang && { mass: reads.cjk.score, letters: count(reads.cjk.text, /\p{L}/gu) }) };
    const r = reads[lang === "japanese" ? "cjk" : lang];
    const again = lang === "japanese" && !cleaned ? await redo?.() : undefined, { text, ruby, weak, rows: byRows, short, garbled, faint: dim, doubt } = again?.r ?? r;
    return back({ text: `${lang}\n${text}`, ruby, mass: again?.stat.sum ?? r.score, ...(weak && { weak }), ...(byRows && { rows: byRows }), ...(short && { short }), ...(garbled && { garbled }), ...(dim && { faint: dim }), ...(doubt !== undefined && { doubt }) });
  }

  /** Builds the line detector and `lang`'s recognizer now (a worker does it at boot), so the first crop doesn't wait for them.
   * A session that fails to build is dropped from the caches, so the first real read builds it again instead of replaying
   * the boot-time failure. */
  const warm = (lang?: Lang) => Promise.all([
    (det ??= session("det.onnx")).catch((e) => { det = undefined; throw e; }),
    ...(lang ? [recOf(lang).catch((e) => { delete rec[cjk(lang) ? "cjk" : lang]; throw e; })] : []),
  ]).then(() => undefined);
  /** `lang: "auto"` returns the language id of the crop's text (or "") with its reading, instead of just its text, see `script`. */
  return Object.assign((img: Rgba, lang: Lang | "auto"): Promise<OcrResult> => (lang === "auto" ? script(img) : read(img, lang)), { warm });
}

export type Reading = { text: string; score: number; min?: number };
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
/** One clearly recognized glyph cannot reach the two-character mass floor (PICK_FLOOR): it names its script when its weakest glyph reads at least
 * SINGLE_GLYPH_MIN and every other model's mass is at most SINGLE_GLYPH_LEAD of its own (one-letter Latin/art guesses read unsure or are shared). Sweep, 56 single-glyph
 * candidates: the six that pass read 0.94-1.0 with the other models at 0; where only the weakest-glyph cut decides, the nearest fail is 0.73 (元), and the rest
 * fail the lead (0.54 and more of the candidate's mass). SINGLE_GLYPH_MIN was 0.9, 4% under the nearest pass; 0.83 is 13% from both sides, no sweep reading lies between.
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * SINGLE_GLYPH_MIN: ja-fix pass 15% / fail 13% from the cut, validation 1.1% / 2.6%; -10% / +10% change 0 / 0 pages' readings, off 6.
 * SINGLE_GLYPH_LEAD: ja-fix pass none / fail 410% from the cut, validation 4.6% / 116%; -10% / +10% change 1 / 0 pages' readings, off 4. */
const SINGLE_GLYPH_MIN = 0.83, SINGLE_GLYPH_LEAD = 0.25;
/** Every other test is relative: a model wins the language when its mass is at least PICK_SHARE of the best model's, with at least PICK_LETTERS letters of its script to show (two kana or
 * Han characters, two Hangul, two Latin letters: one is the single-glyph rule above; whole numbers, nearest pass 2 letters, nearest fail 1), and no model wins below the mass floor PICK_FLOOR
 * (two characters' worth of probability). Mutation pass, sweep: PICK_FLOOR 1.35 / 1.65 changes the readings of 5 and 5 pages (hallucinated Latin on SFX against dropped junk), none at all 28;
 * PICK_LETTERS 1 / 3 changes 19 and 35 pages, none at all 137 (truth gate: 5 of 40 pages change, none significantly); PICK_SHARE 0.72 / 0.88 changes 3 and 2 pages, none at all 16 (mostly readings
 * of text that was missed, of mixed accuracy: the four examples judged better are on two validation pages, none on ja-fix).
 * Cut-off table (fixtures/regress/cutoffs-P7Ocr.md; crops in fixtures/regress/rules/<name>/):
 * PICK_SHARE: ja-fix pass 14% / fail 3.4% from the cut, validation 0.0% / 0.5%; -10% / +10% change 3 / 2 pages' readings, off 16.
 * PICK_FLOOR: ja-fix pass 2.9% / fail 8.3% from the cut, validation 1.2% / 0.2%; -10% / +10% change 5 / 5 pages' readings, off 28.
 * PICK_LETTERS: ja-fix pass 0.0% / fail 50% from the cut, validation 0.0% / 50%; -10% / +10% change 0 / 0 pages' readings, off 137. */
const PICK_SHARE = 0.8, PICK_FLOOR = 1.5, PICK_LETTERS = 2;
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
  if (count(r.korean.text, /\p{Script=Hangul}/gu) >= PICK_LETTERS && r.korean.score >= PICK_SHARE * best) return "korean";
  if (r.cjk.score >= PICK_SHARE * best && count(r.cjk.text, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu) >= PICK_LETTERS) return "japanese";
  if (r.cjk.score >= PICK_SHARE * best && count(r.cjk.text, /\p{Script=Han}/gu) >= PICK_LETTERS) return "chinese";
  if (r.latin.score >= PICK_SHARE * best && count(r.latin.text, /\p{L}/gu) >= PICK_LETTERS) return "latin";
  return "";
}
