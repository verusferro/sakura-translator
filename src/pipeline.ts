// Image → translated text units. Environment-agnostic: runs in the extension background page and under Bun.
// detect (on-device model) → drop watermarks → read crops with on-device OCR → translate and label with the chosen
// provider (rolling context; drops credits, watermarks, sound effects and OCR noise) → colors + cleaned patches.
import { gutterRows, planCuts, quietRow } from "./strip";
import { cleaner as makeCleaner, type Cleaned, type Interior, type Job, type Plan } from "./clean";
import { apart, balloonParts, without, type Rows } from "./typeset";
import { components, dilate, growBlock, median, ringStats, type Box, type Mask, type Rgb } from "./pixels";
import type { Inpainter } from "./inpaint";
import type { LetterStyle } from "./style";
import { complete } from "./providers";
import type { Settings } from "./settings";
import type { Lang, OcrResult } from "./ocr";
import { mergeGlossary, SENT_LINES, type Pins } from "./glossary";

export type Img = { data: Uint8ClampedArray | Uint8Array; width: number; height: number };
/** Story so far for the translator: original-language lines of earlier pages (available as soon as they are read, so
 * pages translate in parallel) and the series glossary. */
export type Context = { previous: string[]; glossary: Record<string, string>; pinned?: Pins; lang?: Lang };
/** A detected and read image: its original text, and the step that translates it and builds the overlay units.
 * `regions` are the detector's text boxes (image px) with what OCR read in each, before merging into parts. */
export type Analysis = {
  lang: Lang; sources: string[]; regions: { box: Box; src: string }[];
  /** the units, cleaned except those marked `pending` (text over art, still being inpainted) */
  translate(ctx: Context): Promise<Unit[]>;
  /** after `translate`: the patch of each pending unit by index (data URL), or null where inpainting failed (draw a solid box) */
  patches(): Promise<Record<number, string | null>>;
};
/**
 * One piece of translated text, in image pixels. `box` covers what was painted over: draw `patch` there (flat-filled
 * bubble interior, painted-out flat surface or inpainted art) or, without one, a solid `bg` box. `area` is where the
 * English goes, in `fg` (`contained`: a validated caption container bounds it; otherwise it is only the source's column and a guess). For a flat-filled bubble `interior` gives the room for lettering row by row (absent: use
 * `area`). `pending`: the patch isn't ready yet (see `Analysis.patches`). `glyphH`: median source line height (a cap for the English font size). `stroke`: the surface is rebuilt art,
 * so English needs an outline in `bg`.
 */
export type Unit = { box: Box; area: Box; contained?: true; bg: Rgb; fg: Rgb; patch?: string; pending?: boolean; en: string; parts?: { en: string; room: Rows }[]; spread?: true; rooms?: { en: string; box: Box; src: string; room: Rows }[]; src: string; text?: Box; kind: string; chat: boolean; interior?: Rows; glyphH?: number; stroke?: boolean; style?: LetterStyle };
/** `u` moved `dy` px down: a window of a taller image is analysed in its own coordinates. */
export const shifted = (u: Unit, dy: number): Unit => {
  const down = (b: Box): Box => ({ ...b, y1: b.y1 + dy, y2: b.y2 + dy }), rows = (r: Rows): Rows => ({ ...r, y0: r.y0 + dy }), each = (l: { en: string; room: Rows }[]) => l.map((p) => ({ ...p, room: rows(p.room) }));
  return { ...u, box: down(u.box), area: down(u.area), ...(u.text && { text: down(u.text) }), ...(u.interior && { interior: rows(u.interior) }), ...(u.parts && { parts: each(u.parts) }), ...(u.rooms && { rooms: u.rooms.map((p) => ({ ...p, box: down(p.box), room: rows(p.room) })) }) };
};
export type DetectFn = (chw: Float32Array, w: number, h: number) => Promise<{ labels: ArrayLike<number | bigint>; boxes: ArrayLike<number>; scores: ArrayLike<number> }>;
export interface Env {
  detect: DetectFn;
  /** Language of the previous pages of this series: used when a page has nothing readable to tell from */
  lang?: Lang;
  /** `text`: the crop's text (lines joined with \n); `"auto"` instead returns the language of its text ("" when unreadable),
   * optionally followed by `\n` and the text as that language reads it (what `ocr(img, lang)` would return). `ruby`:
   * furigana columns beside it, in crop pixels. `garbled`: scribble, no text to translate (see ocr.ts). The image's pixels may be transferred away */
  ocr(img: Img, lang: Lang | "auto"): Promise<OcrResult>;
  /** base64 lossless PNG (no data: prefix), opaque only where the cleaning painted */
  patch(img: Img, box: Box, masks: Mask[]): Promise<string>;
  /** AOT inpainting for text over art; absent: such text gets a solid box */
  inpaint?: Inpainter;
  /** diagnostics: receives every mask the cleaning paints */
  trace?: Mask[];
  settings: Settings;
  /** sampling temperature of this page's translation request (absent: 0); "translate again" asks with a higher one */
  temperature?: number;
  log(msg: string): void;
}

type Det = { box: Box; cls: number; score: number }; // cls 0 bubble, 1 text_bubble, 2 text_free
/** `ruby`: furigana boxes (page px) beside the part's lettering, erased with it. `garbled`: every box read into it is scribble. */
type Part = { id: number; kind: string; src: string; text: Box; layout: Box; free: boolean; ruby: Box[]; en?: string; continues?: boolean; caption?: boolean; garbled: boolean; balloon?: Balloon; members?: Set<number> };
/** A drawn balloon, decided once per page: the detector bubbles that are one balloon, each with its box and every lettering box in it.
 * Its translated parts (one per utterance, see `analyzeImage`) are erased and lettered together, over the members they sit in. */
type Balloon = { members: Map<number, { box: Box; owned: Box[] }> };
/** A `faint` reading (no sure letter, see ocr.ts) is scribble when its crop is a large balloon: at least this share of the page width squared,
 * which stays the same at any resolution of the page. Over 1746 Japanese readings of three works (445 pages) 42 were faint and 13 stray: the
 * 12 in crops of 3.5% or more are 11 drawn effects, scribbles and art and one notice board read as "要"; the 38 below (0.3% to 2.5%) are bold
 * gasps the recognizer cannot read and small art, which still go to the translator. Nearest dropped 3.5%, nearest kept 2.5% (both about
 * 17% from the cut-off). Tuning: ja-fix p68/p69 (fixture size and 0.4x to 0.9x copies). Held-out (ja-b1, ja-b2, zh, kuaikan,
 * 0.4.2 sweep of 512 pages): 8 texts no longer sent, all drawn effects; the notice board is not among them in the final sweep. */
const FAINT_SCRIBBLE = 0.03;
/** Ink is grown by this many px into the walls of the paper test of `sharePaper`: the narrowest neck that still joins two lettering boxes
 * is a little over twice that wide. `SENTENCE_WALL`: two columns of one sentence join into one part (a hole in a printed line or two
 * outlines touching must not join two sentences); phase-0 value, not retuned. The widest wall each of the 76 aligned, unframed column pairs of
 * the 512 sweep pages still connects through (capped at 8): 0 px 1 pair, 2 px 1, 3 px 1, 4 px 2, 5 px 4, 6 px 4, 7 px 8, 8 px or more 55. Nearest
 * pass 3 (ja-b1 p93 '安心しろ' beside 'これからは/男に虐げられ'), nearest fail 2 (ja-fix p37 'これこれ!!' beside 'その時の/気持ち/まんまw', a
 * jagged balloon): one px either side, within 10%, and by eye both are one balloon of consecutive sentences that either part count translates
 * fine; 73 pairs join at 4 px or more and one fails at 0. Kept: nothing on the suite or the sweep decides between 3 and 2 by what the English
 * needs. `BALLOON_WALL`: bubbles are one balloon (a layout and erase decision). Of the 64 overlapping pairs of lettering the suite
 * logged, the 14 that stop connecting at a wall of 1 to 3 (6 + 6 + 2) are all two balloons touching, by eye: speech bubbles whose tail or
 * edge meets the next (es-120 p2 'Repair?' and its neighbour, es-121 p1-p3, korean-116 p1 and p3), joined by a sliver of paper between
 * their outlines. Every pair that connects at 4 or more (one pair at 4, the kuaikan p3 cloud; the rest at 5 or more: every ja-fix column
 * pair, the stepped captions) is one balloon. Nearest pass 4 (1 pair), nearest fail 3 (2 pairs): one px of the cut-off, within 10%,
 * needs more evidence; the classes do not overlap on the suite. */
const SENTENCE_WALL = 3, BALLOON_WALL = 4;
/** A page taller than this many widths is a webtoon strip: its edge stamps are dropped (`watermarks`, `inEdgeStrip`). Was written twice as
 * `3 * W`. Over the 640 source pages of the corpus: nearest strip 3.47 widths (korean raw-review p2), nearest page 2.13 (es-112 p31; book
 * pages 1.3-1.9), 16% above and 29% below the cut-off. Not tuned: inherited. */
const STRIP = 3;
/** Where a caption run stops: a box whose reading ends in one of these ends its sentence, and the next box starts a new run (`runsOf`).
 * `COLUMN_END`: where the column read first in one balloon ends an utterance, so the next column is a new utterance and not the rest of
 * the sentence (`balloonSets`). They disagree on `！ ! . … ‥ " ” ．` (a run closes there, a column does not) and on `）)` (a column closes
 * there, a run does not), and are kept apart: with the column class replaced by the run class, 22 of the 76 aligned column pairs of the 512
 * sweep pages (on 18 pages) go from one part to two; by reading the Japanese and Chinese, 19 of the 22 are two utterances ('はっははは！' then a
 * new sentence, '申し訳ありません！' then another) and 3 are one speaker's sentence or garbage. Rendered live (RunInfra, 3 calls) the balloon of
 * ja-fix p12 ('ちょ!!' beside '待ッ', then 'また…出る') goes from one block at normal size to much smaller lettering (the erase cannot
 * flood it as one room, so each utterance is lettered alone) and ja-fix p16 breaks 'FE-MALE' at a smaller size; ja-b1 p37 is equal.
 * Not shipped: the flip waits for the phase 4 lettering of a balloon that is erased one utterance at a time. A `）)` end closes no run
 * on any sweep page. */
const RUN_END = /[。．.!?！？…‥」』"”~～♥♡]\s*$/u, COLUMN_END = /[。？?♥♡~～」』）)]$/;
/** Share of the ring round a free text box within 40 levels of its median colour (`ringStats`) from which the surface is flat: a caption, which
 * may start a run and be continued by the line below. The same question as pixels.ts `FLAT_SURROUND` (0.8, units sent to LaMa) but not the same
 * number, and the corpus does not separate them: of the 457 free parts of the 512 sweep pages the shares run 0.60 to 1.00 without a gap (7 parts
 * in each 0.02 step from 0.80 to 0.85, 4 in 0.86, 11 in 0.88, 15 in 0.90), and of the 35 line pairs one flat test sees 2, 3 and 2 at 0.80, 0.82
 * and 0.84. The cut-off sits inside the continuum, not on a gap (parts on both sides within 0.02 of it: flagged, inherited, not tuned);
 * moving it to 0.8 would flip about 14 captions (3%), whose request only a live render can judge. Kept at the inherited 0.85; unifying
 * with `FLAT_SURROUND` is for blind judging (phase 7). */
const CAPTION_FLAT = 0.85;
type TlItem = { id: number; kind?: string; en: string; same_as?: number | null };

const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
const area = (a: Box) => (a.x2 - a.x1) * (a.y2 - a.y1);
const iou = (a: Box, b: Box) => overlap(a, b) / (area(a) + area(b) - overlap(a, b) || 1);
/** Two parts' boxes are the same text when the smaller is covered at least this much by the other: two boxes of one bubble that read the same line
 * (`add`), two readings of one block (`sameBlock`). One constant for the two, which were two 0.6s. Share of the smaller box covered, over the 512 sweep
 * pages: `add` pairs (overlapping boxes of one bubble) 0.00, 0.20, 0.25 fail, 0.90, 0.95, 1.00 pass; `sameBlock` pairs 0.00-0.30 fail (26) and 0.55 to
 * under 0.60 fail (6 pairs on ja-fix p1, zh-soshiki-2 p32, p34), 0.75 (ja-fix p87), 0.95, 1.00 pass: nothing lies between 0.60 and 0.75, so the nearest fail
 * is within 8% of the cut-off (flagged: any value in 0.60-0.75 gives the same result on every page, phase 7 may move it). The detector's own duplicate suppression
 * (`detectChunk`: IoU 0.4, containment 0.8, 0.7 between the two text classes) and block growth (`growFree`: 25% of the other box) are not folded into
 * it: with the detector's three rules replaced by this one, an OCR sweep over the 20 pages that changed lost real lines (ja-b2 p11
 * '僕が参加したらの話ね、', zh-b1 p63 '你这种混蛋') to boxes kept before; growth by this rule re-split a paragraph on b2 p9. */
const SAME_BOX = 0.6;
const sameBox = (a: Box, b: Box) => overlap(a, b) >= SAME_BOX * Math.min(area(a), area(b));
const union = (a: Box, b: Box): Box => ({ x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) });
const round = (b: Box): Box => ({ x1: Math.round(b.x1), y1: Math.round(b.y1), x2: Math.round(b.x2), y2: Math.round(b.y2) });
const centre = (b: Box): [number, number] => [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];
/** `b` shrunk by the share `f` of its size on every side. */
const inset = (b: Box, f: number): Box => ({ x1: b.x1 + (b.x2 - b.x1) * f, y1: b.y1 + (b.y2 - b.y1) * f, x2: b.x2 - (b.x2 - b.x1) * f, y2: b.y2 - (b.y2 - b.y1) * f });
const LANGS = ["korean", "latin", "japanese", "chinese"]; // what env.ocr(…, "auto") may answer
const cjk = (l: Lang) => l === "japanese" || l === "chinese";
// the translator sometimes writes HTML line breaks inside strings ("time to <br/>be brave!") or follows its object
// with more text: parse the longest prefix that is valid JSON
function json(s: string) {
  const t = s.replace(/<br\s*\/?>/gi, "\\n"), start = t.indexOf("{");
  for (let end = t.lastIndexOf("}"); start >= 0 && end > start; end = t.lastIndexOf("}", end - 1)) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch { /* try a shorter prefix */ }
  }
  throw new Error(`no JSON object in: ${s.slice(0, 80)}`);
}
// A credit/site stamp, never plain dialogue: a URL, a whole-line single-case domain ("Mira.To", "basta.Me voy" are
// speech), a "read first at"/"visit" marker, or a credits label followed by a handle, domain, group word or name.
const TLD = "com|net|org|co|io|me|xyz|gg|to|cc|site|online";
const DOMAIN = new RegExp(`^\\W*(?:www\\.)?[a-z0-9-]{3,}(?:\\.[a-z0-9-]+)*\\.(?:${TLD})(?:/\\S*)?\\W*$`, "i");
const MARKER = /https?:\/\/|www\.|discord\.gg\/|\b(?:lee(?:lo)? (?:antes|primero) en|read (?:it )?(?:first|earlier|ahead) at)\b|\b(?:link|enlace)\b.{0,40}\b(?:navegador|browser)\b|\b(?:visit|visita|lee|read)\b.{0,30}\b(?:mejor calidad|best quality)\b/iu;
const LABEL = /^\W*(?:translation|translator|traduc(?:ción|ido|tor)|scanlation|typeset|cleaner|proofread|raw provider)\s*:\s*(.+)$/iu;
const CREDITED = new RegExp(`^@\\S|\\.(?:${TLD})\\b|\\b(?:scans?|scanlations?|team|group|fansubs?|studios?|comics?)\\b`, "i");
export const isCredit = (s: string) => MARKER.test(s) || s.split("\n").some((l) => {
  l = l.trim();
  const v = LABEL.exec(l)?.[1]?.trim();
  return (/^[^\p{Ll}]*$|^[^\p{Lu}]*$/u.test(l) && DOMAIN.test(l)) || (v !== undefined && (CREDITED.test(v) || /^(?:\p{Lu}[\p{L}\d]*\s*){1,3}$/u.test(v)));
});
// Text entirely inside the outer 15% of the page width is a vertical site stamp (webtoon lettering is horizontal and
// sits inward); stamps cut by a chunk edge slipped past the repeat check. Inherited, not tuned, and no sweep page reaches it: on the
// 7 strips among the 512 sweep pages (korean raw-review, ko-strip-116) not one lettering box lies wholly inside the outer 30% of the width,
// so there is no nearest pass or fail; the synthetic test in pipeline-steps.test.ts is its evidence. It is a different question from `atEdge` of
// `watermarks` (12%: a box that touches the edge band and repeats, three times, or is a tall thin line): that band moves the repeat count
// the stamp must reach and the width it may have, this one drops a lone box, so the two bands are not merged. Corpus gap: no strip with a
// single cut stamp (phase 7: lockbox).
const inEdgeStrip = (b: Box, W: number) => b.x2 <= W * 0.15 || b.x1 >= W * 0.85;

// --- detection: square tiles (the model trained on 640×640 resizes of vertically split webtoons), then suppression.
// All tiles are submitted at once: the environment runs them in parallel (background: a pool of workers).
async function detectChunk(env: Env, img: Img, y0: number, y1: number): Promise<Det[]> {
  const W = img.width, H = y1 - y0, step = Math.round(W * 0.75), th = Math.min(W, H), tops: number[] = [];
  for (let top = 0; ; top += step) {
    const t = Math.min(top, Math.max(0, H - W));
    tops.push(t);
    if (t + th >= H) break;
  }
  const raw: Det[] = [];
  await Promise.all(tops.map(async (t) => {
    const chw = new Float32Array(3 * 640 * 640);
    for (let py = 0; py < 640; py++) {
      const row = (y0 + t + Math.floor((py * th) / 640)) * W;
      for (let px = 0; px < 640; px++) {
        const i = (row + Math.floor((px * W) / 640)) * 4, o = py * 640 + px;
        chw[o] = img.data[i]! / 255; chw[640 * 640 + o] = img.data[i + 1]! / 255; chw[2 * 640 * 640 + o] = img.data[i + 2]! / 255;
      }
    }
    const r = await env.detect(chw, W, th);
    for (let i = 0; i < r.scores.length; i++)
      raw.push({ box: { x1: r.boxes[i * 4]!, y1: r.boxes[i * 4 + 1]! + t + y0, x2: r.boxes[i * 4 + 2]!, y2: r.boxes[i * 4 + 3]! + t + y0 }, cls: Number(r.labels[i]), score: r.scores[i]! });
  }));
  // floors: 0.5 for bubbles (a 0.44 false bubble swallowed narration), 0.4 for text (real narration scored 0.47).
  // A box cut by an internal tile seam (t or t + th) can score higher than the full box from the neighbouring tile
  // (the full box was dropped as a duplicate, leaving half a bubble or column): such a pair is unioned. The seam is
  // horizontal, so the pair shares its x-extent; a duplicate that doesn't (a box spanning two joined lobes) is only
  // dropped, as before: unioned, it made the upper lobe's box cover both lobes.
  const seams = tops.flatMap((t) => [y0 + t, y0 + t + th]).filter((y) => y > y0 && y < y1);
  const atSeam = (b: Box) => seams.some((s) => Math.abs(b.y1 - s) <= 4 || Math.abs(b.y2 - s) <= 4);
  const clipPair = (a: Box, b: Box) => (atSeam(a) || atSeam(b)) && Math.abs(a.x1 - b.x1) + Math.abs(a.x2 - b.x2) <= 0.25 * Math.max(a.x2 - a.x1, b.x2 - b.x1);
  const kept: Det[] = [];
  for (const d of raw.filter((d) => d.score >= (d.cls === 0 ? 0.5 : 0.4)).sort((a, b) => b.score - a.score)) {
    // a seam-cut pair shares its x-extent and overlaps in y: two halves of one box, whatever share of each overlaps
    const same = kept.find((k) => k.cls === d.cls && (iou(k.box, d.box) > 0.4 || (clipPair(k.box, d.box) ? overlap(k.box, d.box) > 0 : overlap(k.box, d.box) >= 0.8 * Math.min(area(k.box), area(d.box)))));
    if (same) { if (clipPair(same.box, d.box)) same.box = union(same.box, d.box); continue; }
    if (d.cls !== 0 && kept.some((k) => k.cls !== 0 && iou(k.box, d.box) > 0.7)) continue; // same line as both text_bubble and text_free
    kept.push(d);
  }
  return kept;
}

/** Kinds that get no lettering. A bubble holds dialogue even when it is a lone sound ("아!", "아흣♥"): only a drawn sfx is junk. */
const blank = (kind: string, free: boolean) => kind === "credit" || kind === "watermark" || kind === "noise" || (kind === "sfx" && free);
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const KANA = "あa いi うu えe おo かka きki くku けke こko さsa しshi すsu せse そso たta ちchi つtsu てte とto なna にni ぬnu ねne のno はha ひhi ふfu へhe ほho まma みmi むmu めme もmo やya ゆyu よyo らra りri るru れre ろro わwa をo んn がga ぎgi ぐgu げge ごgo ざza じji ずzu ぜze ぞzo だda ぢji づzu でde どdo ばba びbi ぶbu べbe ぼbo ぱpa ぴpi ぷpu ぺpe ぽpo ゔvu ぁa ぃi ぅu ぇe ぉo";
const kanaRoman = new Map(KANA.split(" ").map((s) => [s[0]!, s.slice(1)]));
/** Hepburn spelling of kana-only text (marks, sokuon and long marks ignored); null when src holds anything else. */
const romajiOf = (src: string) => {
  const out: string[] = [];
  for (const c of src.normalize("NFKC")) {
    const h = c >= "ァ" && c <= "ヶ" ? String.fromCharCode(c.charCodeAt(0) - 0x60) : c, small = "ゃゅょ".indexOf(h), last = out.pop();
    if (small >= 0 && last) out.push(/(sh|ch|j)i$/.test(last) ? last.slice(0, -1) + "aou"[small] : last.replace(/i$/, "y") + "aou"[small]);
    else {
      if (last) out.push(last);
      if (kanaRoman.has(h)) out.push(kanaRoman.get(h)!);
      else if (!/[っー\s\p{P}\p{S}]/u.test(h)) return null;
    }
  }
  return out.join("");
};
/**
 * English that is only the Hepburn spelling of its own kana ("ルツ" → "Rutsu") is a drawn sound effect that was
 * romanized, not translated. Spellings made only of voiced-interjection letters (h a e i o u n m: Ha, Haa, Nn, Hehe)
 * are kept: those are real laughs and gasps.
 */
const romanized = (src: string, en: string) => {
  const flat = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "").replace(/(.)\1+/g, "$1"), r = flat(romajiOf(src) ?? "");
  return r.length >= 2 && r === flat(en) && /[^haeionum]/.test(r);
};
/**
 * A source line cut off by a small ッ/っ (optionally followed by ! ? and a closing quote or bracket) ends in a dash, not an
 * ellipsis: the trailing "…" / "..." / "‥" of its English (with any ! ? after it) becomes "—". English without a trailing
 * ellipsis, and sources whose ッ is followed by a heart (a gasp), are left alone, and so are lines made only of vocal
 * sounds (はぁッ, んっ, おおおっ): a breath or gasp is not a broken sentence, only a kanji or a non-vocal kana is words.
 */
export const cutOffDash = (src: string, en: string) =>
  /[ッっ][!?！？]*[」』"”’）)\]]*$/u.test(src.trimEnd()) && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(src.replace(/[あいうえおぁぃぅぇぉアイウエオァィゥェォんンはひふへほハヒフヘホっッゃゅょャュョーｰ〜～]/gu, ""))
    ? en.replace(/\s*(?:…|‥|\.{3,})+(?=[!?！？]*\s*$)/u, "—") : en;
/**
 * A rectangular frame (a caption box) fills its detector box into the corners; an elliptical balloon leaves them to the
 * panel (an ellipse covers at most π/4 of its box), and a tilted frame leaves them too. True when all four corner
 * squares are mostly the box's median luminance.
 */
const boxy = (px: Uint8Array | Uint8ClampedArray, W: number, b: Box) => {
  const { x1, y1, x2, y2 } = round(b), side = Math.min(x2 - x1, y2 - y1), s = Math.max(2, Math.round(0.1 * side)), gap = Math.max(3, Math.round(0.06 * side));
  const lum = (x: number, y: number) => { const i = (y * W + x) * 4; return (px[i]! + px[i + 1]! + px[i + 2]!) / 3; };
  if (side < 12) return false;
  const inner: number[] = [];
  for (let y = y1 + gap; y < y2 - gap; y += 3) for (let x = x1 + gap; x < x2 - gap; x += 3) inner.push(lum(x, y));
  const bg = median(inner);
  return [[x1 + gap, y1 + gap], [x2 - gap - s, y1 + gap], [x1 + gap, y2 - gap - s], [x2 - gap - s, y2 - gap - s]].every(([cx, cy]) => {
    let near = 0;
    for (let y = cy!; y < cy! + s; y++) for (let x = cx!; x < cx! + s; x++) near += +(Math.abs(lum(x, y) - bg) <= 40);
    return near >= 0.9 * s * s;
  });
};
/**
 * Runs: consecutive caption/narration boxes (rectangular frames or free text on a flat surface; never balloons, never
 * fragments under 4 letters) in reading order whose src does not end a sentence flow into the next one, so a sentence
 * spread over several boxes is translated and split as one. Maps item id → id of the run's first item; singletons absent.
 */
const runsOf = (parts: Part[]) => {
  const run: Record<number, number> = {};
  let q: Part | undefined;
  for (const p of parts) {
    if (!p.caption || (p.src.match(/\p{L}/gu) ?? []).length < 4) continue;
    if (q && q.free === p.free && !RUN_END.test(q.src)) run[p.id] = run[q.id] ??= q.id;
    q = p;
  }
  return run;
};
/**
 * A new glossary name is believed only when it is written in two separate source blocks (this page's non-chat text plus
 * every earlier line kept in `previous`: HISTORY lines, though the model is sent only SENT_LINES). One garbled occurrence
 * is how invented names entered the series glossary and then biased every later page; a real name recurs, and the
 * translator proposes it again on the page where it does. A key may carry a title or suffix in another script around the
 * name (女帝ヴェグナリア): when the whole key is not written twice, its longest single-script run (3+ characters) is
 * tried, since the same name is often written bare elsewhere.
 */
const attested = (key: string, previous: string[], parts: Part[]) => {
  const flat = (s: string) => s.toLowerCase().replace(/\s+/g, ""), k = flat(key);
  const blocks = [...previous, ...parts.filter((p) => p.kind !== "chat").map((p) => p.src)].map(flat);
  const twice = (s: string) => blocks.filter((b) => b.includes(s)).length >= 2;
  const core = k.match(/[\p{Script=Katakana}ー]+|\p{Script=Hiragana}+|\p{Script=Han}+|\p{Script=Hangul}+|[\p{Script=Latin}\p{N}]+/gu)?.reduce((a, b) => (b.length > a.length ? b : a), "");
  return !!k && (twice(k) || (!!core && core.length >= 3 && twice(core)));
};

async function translate(env: Env, parts: Part[], ctx: Context, redo: string[] = []): Promise<{ items: TlItem[]; glossary_add: Record<string, string> }> {
  const system = `You translate manga and webtoon text (Korean, Japanese, Chinese including simplified/traditional, or Spanish) into natural, concise English, like a good scanlation.
- Sentence case, never ALL CAPS (interjections excepted). Preserve names and address terms, including unnie/eonni, hyung/hyeong, noona/nuna, oppa, sunbae, senpai and honorific suffixes (-ssi, -san, -kun, -chan, -sama). Never replace an uncertain address term with a guessed name, referent or exclamation. Keep its source spelling when the story does not establish a referent; genuine exclamations still translate normally.
- Japanese manga/book dialogue: preserve each speaker's register (rough, teasing, hesitant, formal) consistently. Sentence-final particles express attitude, not extra literal words; avoid stiff literal syntax and invented subjects. Translate meaningful onomatopoeia spoken inside bubbles naturally; drawn sound effects outside bubbles remain sfx. Read vertical columns top-to-bottom, right-to-left (OCR has already ordered them).
- Sexual and body terms keep the vulgarity of the source word, in any language: never soften, censor or upgrade. Clinical words stay clinical (肛門 → "anus", 性器 → "genitals"), crude slang stays crude (ちんぽ → "cock", ケツの穴 in dirty talk → "asshole"), filthy coinages stay filthy (ケツマンコ → "ass-pussy").
- A bare duration (N秒, N分, N時間) says how long something lasts ("next round: 5 seconds"); write "in N seconds" only when the source has an after/within word (後, で, 以内, 経ったら).
- Chinese names normally use pinyin, surname first, unless the glossary or a Japanese work's established names indicate otherwise. Chinese book scanlations may retain Japanese names/honorifics: preserve that setting, not an invented Chinese relocation. Do not invent explanatory translation notes or missing story details.
- Chat messages: one message per line (separate lines with \n). Keep usernames, @handles and emotes unchanged; translate only the message.
- Never add chat usernames, handles, groups, sites, or credits to the glossary.
- Narration must be especially concise so it fits the original line.
- Keep it short enough to fit the original space.
- Moans, gasps, laughs and other voiced sounds, in any language (아앙, 흐읏, 헉, あっ, んっ, はぁ, ¡HNNG!…), become short English interjections (Ah!, AHN♥, HAAH…, NGH!, Ugh), keeping the stretch of the original. Laughs become English laughs, whatever the source sounds like: うふ…♥ / うふふ / ふふ / JUJU → "Hehe…♥", ははは / JAJA → "Haha", ㅋㅋ → "Heh heh", and a trailing w / ww / ｗ / 草 after Japanese text → "lol" (or "haha"), never a kept letter w. Never words, never romanized syllables ("Yah-hae Aeng", "Ufu", "Haing" are wrong), never the original letters. A sound you cannot clearly read as a click, hum or other specific noise is a plain gasp (Ah, Hah, Ngh), never Tch, Mmm or Bow. Hearts (♥ ♡) mark pleasure or affection: a bare ッ/っ or other cut-off sound beside a heart is a gasp or gasp ("Ah♥", "Hah♥", "Ngh♥"), never annoyance like "Tch"; keep the hearts. Only meaningless sounds are interjections: short names, address terms and real words stay words (아니 is "No", 네/응 "Yes/Yeah", 비다 "It's raining").
- Output English. Only names and honorifics stay romanized (김민수 → Kim Min-su, 田中 → Tanaka; Japanese family name first) when their reading is supported by the source or glossary; if it is uncertain keep the source lettering. Slang, loanwords and mimetic words are translated, never romanized (ざまあ → "Serves you right", マゾ → "masochist"). A word is a name only if the glossary or the story uses it as one and it is clearly readable: never turn an ordinary word or garbled OCR into a name or guessed reading (translate around the fragment), and never silently assign a plausible different name. glossary_add: only names clearly written in src.
- Korean and Japanese often omit the subject: for the speaker's own feelings, thoughts and reactions it is "I" (살아 있길 잘했어 → "Glad I'm alive"), not "you".
- Don't guess a gender: Korean, Japanese and Spanish often leave it out. Use he/she only when the glossary, the context or the text itself (Spanish endings like cansada/cansado) gives it; otherwise rephrase without a pronoun.
- "src" comes from OCR and may hold misread characters or stray symbols (^, •, V): read it charitably. Real decorative symbols (♪ ♫ ☆ ★ ♡ ♥ ※ ~) are part of the line: keep each in the English at the matching place (usually the end), and never add one the src lacks. Letters the OCR separated by spaces, dots or ・ belong to one word (S・E X is "SEX"): never copy the separators.
- Cut-off or interrupted speech (broken mid-word or mid-phrase, an abrupt stop, often ッ or a dash in the src, or the next speaker cutting in) ends with an em dash ("Wai—", "I'm gonna—"). A src ending in a small ッ/っ, even after …, with or without a following ! or ?, is a cut-off: "But—", "But—!", never "…" or "…!". "…" only for trailing off, hesitation or silence: never at line breaks or on every line end. One "…" is the only ellipsis mark: a src "……" or "‥" is one pause, so write "then…", never "then……" or "then...". A line starts with "…" only when its src starts with …, ‥ or ・・: never add a leading "…".
- Label every item's "kind": speech|thought|shout|whisper|narration|sign|chat|sfx|credit|watermark|noise.
  Text "where":"bubble" is always dialogue (speech/thought/shout/whisper) and always gets English, even a lone sound like 아! or 쿵. If its src is garbled or damaged, give your best reading from the story; if it cannot be recovered, a short interjection matching its length and punctuation (NGH!, AHN♥, HAAH…, Hm?).
  sfx: a sound effect drawn in the art outside bubbles, never translated or romanized (not "Rutsu", "Genko"). credit: scanlation group credits, recruiting, donation or site ads, series promos. watermark: a site name or URL stamped on the page.
  noise: OCR garbage with no text of the page's language: stray marks, digits, a stray 1-2 letter fragment (oL, u, %). A bubble whose src has any words, kana, hanzi or hangul is never noise, however garbled.
  sfx, credit, watermark and noise get "en": "".
- Items marked "continues": true sit directly below the previous item, as the next line(s) of the same text block. Only when such an item continues the previous item's sentence, put the whole translation on the first id and give the continuing items "en": "" and "same_as": <that first id>. Every other item (each bubble, each separate box) keeps its own English and "same_as": null, even when a sentence runs from one box into the next: split it between them, each box translating only its own text, never repeating another's.
- Items sharing a "run" id are consecutive caption boxes of one sentence: each box still translates only its own words, so a part may be a fragment that continues in the next box.
Input JSON: {"glossary":{...},"previous":["<original OCR of earlier pages, context only>"],"items":[{"id","where","src","continues"?,"run"?}],"redo"?:[problems]}. If "redo" is present your previous reply broke those rules: answer all items again and fix them.
Output JSON only: {"items":[{"id":1,"kind":"speech","en":"...","same_as":null}],"glossary_add":{"<name exactly as written in src>":"<English spelling; gender; how others address them>"}}`;
  const run = runsOf(parts);
  const user = JSON.stringify({ glossary: ctx.glossary, previous: ctx.previous.slice(-SENT_LINES), items: parts.map(({ id, free, src, continues }) => ({ id, where: free ? "free" : "bubble", src, ...(continues ? { continues } : {}), ...(run[id] != null ? { run: run[id] } : {}) })), ...(redo.length ? { redo } : {}) });
  // the provider layer (hedging, retries, fallback) lives in providers.ts; an unusable reply is retried like a network error
  const out = await complete(env.settings, system, user, json, env.log, env.temperature);
  return { items: (out.items ?? []) as TlItem[], glossary_add: (out.glossary_add ?? {}) as Record<string, string> };
}

/** The page cut into full-width chunks at gutters (or quiet rows), so a chunk never slices a bubble. */
const chunksOf = (img: Img): Box[] => {
  const cuts = planCuts(gutterRows(img.data, img.width, img.height), img.height, undefined, undefined, (from, to, want) => quietRow(img.data, img.width, from, to, want));
  return cuts.slice(0, -1).map((y1, k) => ({ x1: 0, y1, x2: img.width, y2: cuts[k + 1]! }));
};

/**
 * Repeated narrow text is a watermark. A tall vertical line hugging the page edge is one on its own (webtoon
 * dialogue is horizontal; left/right stamps differ in size, so they never matched); other edge stamps need three
 * matches; middle-page stamps need four to avoid mistaking similarly sized dialogue boxes for credits. Keep exact
 * middle boxes; edge columns are ignored full-height (stamps cut by chunk boundaries go undetected) except on rows of
 * detected text reaching past the column, whose glyphs can cross it. A cut stamp stays inside its column, so it never
 * opens a gap. `ignore`: the boxes growth and erasing skip; `texts`: every non-stamp text box of the page.
 */
export function watermarks(dets: Det[], W: number, H: number) {
  const sig = (b: Box) => `${Math.round((b.x1 / W) * 20)},${Math.round((b.x2 / W) * 20)},${Math.round(((b.y2 - b.y1) / W) * 5)}`;
  // Inherited 12%, not tuned. Stamps found on the sweep's 7 strips sit 2-5% from an edge (nearest pass 5%, korean-116 p4); the nearest narrow
  // lettering box that stayed lettering starts at 10-11% (korean-116 p3/p4) and the next 13-14% (p4): within 10-15% of the cut-off on both sides
  // (what the band moves is the count a repeat needs, 3 against 4, and the width a stamp may have, 0.4 W against 0.25 W): flagged for phase 7.
  const atEdge = (b: Box) => b.x1 < W * 0.12 || b.x2 > W * 0.88;
  const stampShape = (b: Box) => b.x2 - b.x1 < W * (atEdge(b) ? 0.4 : 0.25);
  const sigCount: Record<string, number> = {};
  for (const d of dets) if (d.cls !== 0 && stampShape(d.box)) sigCount[sig(d.box)] = (sigCount[sig(d.box)] ?? 0) + 1;
  const isWatermark = (d: Det) =>
    H > STRIP * W && d.cls !== 0 && stampShape(d.box) && sigCount[sig(d.box)]! >= (!atEdge(d.box) ? 4 : d.box.y2 - d.box.y1 > 3 * (d.box.x2 - d.box.x1) ? 1 : 3);
  const wm = dets.filter(isWatermark).map((d) => d.box);
  const ignore: Box[] = wm.map(round);
  const texts = dets.filter((d) => d.cls !== 0 && !isWatermark(d)).map((d) => d.box);
  for (const side of [wm.filter((b) => b.x1 < W * 0.12), wm.filter((b) => b.x2 > W * 0.88)]) {
    if (!side.length) continue;
    const x1 = Math.max(0, Math.round(Math.min(...side.map((b) => b.x1)) - 4)), x2 = Math.min(W, Math.round(Math.max(...side.map((b) => b.x2)) + 4));
    let y1 = 0;
    // carve only rows of wide text whose own detected box enters the column; nearby text leaves the stamps alone
    const reach = texts.filter((t) => t.x2 - t.x1 > x2 - x1 + 20 && t.x1 < x2 && t.x2 > x1);
    for (const t of reach.sort((a, b) => a.y1 - b.y1)) {
      if (t.y1 - 8 > y1) ignore.push({ x1, y1, x2, y2: Math.round(t.y1 - 8) });
      y1 = Math.max(y1, Math.round(t.y2 + 8));
    }
    if (y1 < H) ignore.push({ x1, y1, x2, y2: H });
  }
  return { isWatermark, ignore, texts };
}

const inside = (t: Box, b: Box) => { const [x, y] = centre(t); return x > b.x1 && x < b.x2 && y > b.y1 && y < b.y2; };
// Joined lobes' boxes overlap: pick the bubble covering the largest share of `t` (ties: smaller bubble)
const bubbleOf = (t: Box, bs: Det[]) =>
  bs.filter((b) => inside(t, b.box)).sort((a, b) => overlap(t, b.box) / area(t) - overlap(t, a.box) / area(t) || area(a.box) - area(b.box))[0];
/** A chunk's text boxes in reading order, plus a detected bubble with no text box in it read whole (inset past its outline): the detector
 * missed the lettering of short shouts in jagged bubbles ("¡KYAAT...!"), which then stayed untranslated. */
const regionsOf = (ds: Det[], isWatermark: (d: Det) => boolean) => {
  const texts = ds.filter((d) => d.cls !== 0 && !isWatermark(d)), bubbles = ds.filter((d) => d.cls === 0);
  const empty = bubbles.filter((d) => !texts.some((t) => bubbleOf(t.box, bubbles) === d)).map((d): Det => ({ box: inset(d.box, 0.1), cls: 1, score: d.score }));
  return [...texts, ...empty].sort((a, b) => a.box.y1 - b.box.y1 || a.box.x1 - b.box.x1);
};

/** The pixels of `b` plus a margin, for OCR, and the margin's origin. The detector's box can stop a few px short of the lettering, and the
 * OCR takes ink touching the crop's edge for outline: the margin is 15% of the box's short side (a fixed 6 px read two clean vertical
 * bubbles as 2-3 stray glyphs). */
const crop = (img: Img, b: Box): [Img, number, number] => {
  const W = img.width, H = img.height, pad = Math.max(6, Math.round(0.15 * Math.min(b.x2 - b.x1, b.y2 - b.y1)));
  const x1 = Math.max(0, Math.round(b.x1) - pad), y1 = Math.max(0, Math.round(b.y1) - pad);
  const x2 = Math.min(W, Math.round(b.x2) + pad), y2 = Math.min(H, Math.round(b.y2) + pad), w = x2 - x1, h = y2 - y1;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) data.set(img.data.subarray(((y1 + y) * W + x1) * 4, ((y1 + y) * W + x2) * 4), y * w * 4);
  return [{ data, width: w, height: h }, x1, y1];
};
/** A wide box of CJK text is horizontal lines (an afterword, a caption), but the recognizer reads a block of tight
 * lines as stacked vertical columns and returns garbage for it. Its lines are cut at the blank rows between them and
 * each read alone. Returns nothing unless the box holds ≥2 lines of alike height. */
export const lineStrips = (img: Img, d: Det): Det[] => {
  const W = img.width, H = img.height, x1 = Math.max(0, Math.round(d.box.x1)), y1 = Math.max(0, Math.round(d.box.y1)), x2 = Math.min(W, Math.round(d.box.x2)), y2 = Math.min(H, Math.round(d.box.y2));
  if (x2 - x1 < 2 * (y2 - y1)) return [];
  const grey = (x: number, y: number) => { const i = (y * W + x) * 4; return (img.data[i]! + img.data[i + 1]! + img.data[i + 2]!) / 3; };
  const sample: number[] = [];
  for (let y = y1; y < y2; y += 2) for (let x = x1; x < x2; x += 2) sample.push(grey(x, y));
  const bg = median(sample), runs: [number, number][] = [];
  let start = -1;
  for (let y = y1; y <= y2; y++) {
    let ink = 0;
    if (y < y2) for (let x = x1; x < x2; x++) if (Math.abs(grey(x, y) - bg) > 100) ink++;
    if (ink >= 3 && start < 0) start = y;
    else if (ink < 3 && start >= 0) { if (y - start >= 8) runs.push([start, y]); start = -1; }
  }
  const med = median(runs.map(([a, b]) => b - a));
  return runs.length >= 2 && runs.every(([a, b]) => b - a >= 0.5 * med && b - a <= 2 * med) ? runs.map(([a, b]): Det => ({ box: { x1, y1: a, x2, y2: b }, cls: d.cls, score: d.score })) : [];
};

const letters = (s: string) => (s.match(/\p{L}/gu) ?? []).length;
const hangul = (s: string) => (s.match(/\p{Script=Hangul}/gu) ?? []).length;
const latinLooking = (s: string, min: number) => letters(s) >= min && hangul(s) < letters(s) * 0.3;
// a reading that is fragments ("V / É -ESP E" for "¡E-ESPERA...!": the box covered half the lettering); Korean words are too short for it
const fragmented = (s: string) => { const l = letters(s); return l > 0 && (s.match(/\p{L}{3,}/gu) ?? []).join("").length <= l * 0.6; };
/** The page language: each probe (the language its region's text reads as, then that text) votes with its region's area. With the series
 * language known, one or two stray glyphs read off art ("한\n안" from a Spanish page's artwork) are too weak a reading to overrule it.
 * Nothing readable: the series language, else undefined. */
export const languageVote = (probes: string[][], areas: number[], series?: Lang): Lang | undefined => {
  const votes: Partial<Record<Lang, number>> = {};
  for (const [i, [l, ...text]] of probes.entries()) if (LANGS.includes(l!) && (!series || letters(text.join("")) >= 3)) votes[l as Lang] = (votes[l as Lang] ?? 0) + areas[i]!;
  return (Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0] ?? series) as Lang | undefined;
};
const key = (b: Box) => `${b.x1},${b.y1},${b.x2},${b.y2}`;

/**
 * OCR needs no story context, so every region is read now, in parallel (the background runs it in its worker pool); translation stays
 * in order. Language: the three largest regions are each asked which language their text is ("auto": all three recognizers read the crop
 * and the one reading it most confidently wins, see ocr.ts) and vote with their area. Nothing readable in them (a page of sound effects,
 * a one-word page): the language of the previous pages (`env.lang`), else Korean first, switching to Latin when what it read has no
 * Hangul. A text box in a bubble that reads as fragments, or Korean of one or two syllables ("…아니" read as "아"), is read again as the
 * whole bubble interior (and `regions` then holds that box), kept if that finds more letters. `ruby`: furigana boxes by region box;
 * `garbled`: the region boxes read as scribble.
 */
async function readPage(env: Env, img: Img, dets: Det[][], regions: Det[][]) {
  const W = img.width, ruby = new Map<string, Box[]>(), garbled = new Set<string>();
  const read1 = async (d: Det, lang: Lang | "auto") => {
    const [crop1, ox, oy] = crop(img, d.box);
    const r = await env.ocr(crop1, lang).catch((e) => { env.log(`ocr failed: ${e}`); throw e; });
    ruby.set(key(d.box), r.ruby.map((b): Box => ({ x1: b.x1 + ox, y1: b.y1 + oy, x2: b.x2 + ox, y2: b.y2 + oy })));
    if (r.garbled || (r.faint && crop1.width * crop1.height >= FAINT_SCRIBBLE * W * W)) garbled.add(key(d.box)); else garbled.delete(key(d.box));
    return r.text;
  };
  const ocr = async (d: Det, lang: Lang | "auto") => {
    const strips = lang !== "auto" && cjk(lang) ? lineStrips(img, d) : [];
    if (!strips.length) return read1(d, lang);
    ruby.set(key(d.box), []);
    const text = (await Promise.all(strips.map((s) => read1(s, lang)))).filter((t) => t.trim()).join("\n");
    if (strips.every((s) => garbled.has(key(s.box)))) garbled.add(key(d.box)); else garbled.delete(key(d.box));
    return text;
  };
  // a big region whose own language is the page's was read by its probe: it isn't read again (one split into lines is)
  const probed = new Map<Det, string>();
  const readAll = (lang: Lang) => Promise.all(regions.map((rs) => Promise.all(rs.map((d) => (cjk(lang) && lineStrips(img, d).length ? undefined : probed.get(d)) ?? ocr(d, lang)))));
  const big = regions.flat().sort((a, b) => area(b.box) - area(a.box)).slice(0, 3);
  const probes = (await Promise.all(big.map((d) => ocr(d, "auto")))).map((v) => v.split("\n"));
  let lang = languageVote(probes, big.map((d) => area(d.box)), env.lang);
  for (const [i, [l, ...text]] of probes.entries()) if (l === lang && text.length) probed.set(big[i]!, text.join("\n"));
  let read = await readAll(lang ?? "korean");
  if (!lang && latinLooking(read.flat().join(""), 1)) { lang = "latin"; read = await readAll("latin"); }
  const final: Lang = lang ?? "korean";
  await Promise.all(regions.flatMap((rs, k) => rs.map(async (d, i) => {
    const b = bubbleOf(d.box, dets[k]!.filter((x) => x.cls === 0)), s = read[k]![i]!;
    if (b && (final === "latin" ? fragmented(s) : letters(s) <= 2)) {
      const alt = await ocr({ box: inset(b.box, 0.1), cls: 1, score: d.score }, final);
      if (letters(alt) > letters(read[k]![i]!)) { read[k]![i] = alt; rs[i] = { ...d, box: inset(b.box, 0.1) }; }
    }
    // Still nothing in the page's language: the lettering may be another one (signs, borrowed words, a bubble in a
    // second language), which a page-language vote must not discard. Only an identified different language counts.
    if (!read[k]![i]!.trim()) {
      const [l, ...text] = (await ocr(d, "auto")).split("\n");
      if (l !== final && LANGS.includes(l!) && text.join("\n").trim()) read[k]![i] = text.join("\n");
    }
  })));
  return { final, read, ruby, garbled };
}

type Page = { img: Img; dets: Det[][]; regions: Det[][]; read: string[][]; final: Lang; ruby: Map<string, Box[]>; garbled: Set<string>; ignore: Box[]; texts: Box[] };

const sets = (n: number) => {
  const parent = Array.from({ length: n }, (_, i) => i), root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  return { root, join: (i: number, j: number) => { parent[root(j)] = root(i); } };
};
// Two columns side by side that span ≥80% alike may be one sentence cut in two: one part. (Staggered or stacked columns
// are separate utterances of the balloon.)
const aligned = (a: Box, b: Box) => {
  const gx = Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2), gy = Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2);
  return gy < -0.8 * Math.min(a.y2 - a.y1, b.y2 - b.y1) && gx < Math.min(a.x2 - a.x1, b.x2 - b.x1);
};
// A straight dark line (the side of a frame: much longer than a glyph stroke) runs down the gap between the lettering of two
// overlapping rectangular caption boxes: each keeps its own side, however the paper connects round the line's ends.
const framed = (img: Img, a: Box, b: Box) => {
  const W = img.width, H = img.height, y1 = Math.max(0, Math.round(Math.min(a.y1, b.y1))), y2 = Math.min(H, Math.round(Math.max(a.y2, b.y2))), minH = Math.min(a.y2 - a.y1, b.y2 - b.y1);
  const bx1 = Math.round(Math.min(a.x2, b.x2)) - 8, bx2 = Math.round(Math.max(a.x1, b.x1)) + 8;
  for (let x = Math.max(0, Math.min(bx1, bx2)); x <= Math.min(W - 1, Math.max(bx1, bx2)); x++) {
    let run = 0;
    for (let y = Math.max(0, y1 - 30); y < Math.min(H, y2 + 30); y++) { // a frame's step sticks out past the lettering
      const o = (y * W + x) * 4;
      run = img.data[o]! + img.data[o + 1]! + img.data[o + 2]! < 330 ? run + 1 : 0;
      if (run >= Math.max(30, 0.25 * minH)) return true;
    }
  }
  return false;
};
/** The paper round the lettering `a` and `b` is one connected area. Ink grown by `wall` px stands for the outlines (also the light-grey fuzz
 * of a thought cloud): a hole in a printed line or two outlines touching must not join balloons. */
export const sharePaper = (img: Img, a: Box, b: Box, wall: number) => {
  const u = union(a, b), x1 = Math.max(0, Math.round(u.x1)), y1 = Math.max(0, Math.round(u.y1)), w = Math.min(img.width, Math.round(u.x2)) - x1, h = Math.min(img.height, Math.round(u.y2)) - y1;
  if (w * h > 600_000) return false;
  const ink: Mask = { x: x1, y: y1, w, h, m: new Uint8Array(w * h) };
  for (let p = 0; p < w * h; p++) { const o = ((y1 + Math.floor(p / w)) * img.width + x1 + (p % w)) * 4; ink.m[p] = img.data[o]! + img.data[o + 1]! + img.data[o + 2]! < 600 ? 1 : 0; }
  const { label } = components(dilate(ink, wall).m.map((v) => 1 - v), w, h, 1, true);
  // the paper component covering most of each text box
  const main = (t: Box) => {
    const count = new Map<number, number>();
    for (let y = Math.round(t.y1) - y1; y < Math.round(t.y2) - y1; y++) for (let x = Math.round(t.x1) - x1; x < Math.round(t.x2) - x1; x++) { const l = label[y * w + x]!; if (l) count.set(l, (count.get(l) ?? 0) + 1); }
    return [...count].sort((p, q) => q[1] - p[1])[0]?.[0];
  };
  const m = main(a);
  return m !== undefined && m === main(b);
};

/**
 * Which detector bubbles are one balloon, and which of those hold one sentence. One balloon the detector boxed twice or more (a spike
 * holding lettering of another size, the columns of a cloud) gives overlapping bubbles. They are one balloon when the paper round the
 * lettering of two of them is one connected area, and no straight dark line (the side of a frame: much longer than a glyph stroke) runs
 * down the gap between the lettering: two rectangular caption boxes side by side share paper where their frames overlap, but each keeps
 * its own side. `utterance`: bubbles joined into one part; `whole`: into one balloon.
 */
function balloonSets(img: Img, bubbles: Det[], regions: Det[], read: string[]) {
  const owner = regions.map((d) => { const h = bubbleOf(d.box, bubbles); return h ? bubbles.indexOf(h) : -1; });
  const texted = regions.flatMap((_, i) => (read[i]!.trim() && owner[i]! >= 0 ? [i] : []));
  // …and only one sentence cut in two: when the part read first (the right column) already ends an utterance (。？♥~ or a
  // closing bracket), the next column is a new utterance in the same balloon and keeps its own part.
  const ended = (i: number, j: number) => {
    const first = regions[i]!.box.x1 + regions[i]!.box.x2 > regions[j]!.box.x1 + regions[j]!.box.x2 ? i : j;
    return COLUMN_END.test(read[first]!.trim());
  };
  const utterance = sets(bubbles.length), whole = sets(bubbles.length);
  for (const i of texted) for (const j of texted) {
    const a = owner[i]!, b = owner[j]!, p = regions[i]!.box, q = regions[j]!.box;
    if (i >= j || overlap(bubbles[a]!.box, bubbles[b]!.box) <= 0) continue;
    const together = whole.root(a) === whole.root(b), sentence = utterance.root(a) !== utterance.root(b) && !ended(i, j) && aligned(p, q) && !framed(img, p, q) && sharePaper(img, p, q, SENTENCE_WALL);
    // …and two rectangular caption boxes that share a frame side are two balloons, however the paper connects
    if (sentence) { utterance.join(a, b); whole.join(a, b); } else if (!together && !(framed(img, p, q) && boxy(img.data, img.width, bubbles[a]!.box) && boxy(img.data, img.width, bubbles[b]!.box)) && sharePaper(img, p, q, BALLOON_WALL)) whole.join(a, b);
  }
  return { utterance, whole };
}

// Vertical lettering is manga: bands of boxes with overlapping heights (a row of panels or bubbles) read top to
// bottom, each band right to left. Sorting every tall box by x alone put the bubbles of a page's lower rows ahead
// of its upper ones. Everything else reads top to bottom, left to right.
const tall = (b: Box) => b.y2 - b.y1 >= 1.6 * (b.x2 - b.x1);
const readingOrder = (regions: Det[], final: Lang) => {
  const order = regions.map((d, i) => [d, i] as const); // already sorted by top edge
  if (cjk(final) && order.filter(([d]) => tall(d.box)).length * 2 > order.length) {
    const bands: (typeof order)[] = [];
    for (const r of order) {
      const band = bands.at(-1);
      if (band && r[0].box.y1 < Math.max(...band.map(([d]) => d.box.y2)) - 0.25 * (r[0].box.y2 - r[0].box.y1)) band.push(r); else bands.push([r]);
    }
    return bands.flatMap((band) => band.sort((a, b) => b[0].box.x1 - a[0].box.x1));
  }
  return order;
};

/** Overlapping boxes for one block get read twice, not always identically: same block = boxes touch and either ≥60% of the smaller is
 * covered or ≥70% of the shorter reading's words appear in the longer; the longer reading is kept. Bubble parts are already grouped. */
const sameBlock = (x: Part, a: Part) => {
  if (!x.free && !a.free) return false; // already grouped by bubble: separate bubbles remain separate IDs
  if (overlap(x.text, a.text) <= 0) return false;
  if (sameBox(x.text, a.text)) return true;
  const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const [short, long] = x.src.length < a.src.length ? [x, a] : [a, x];
  const longWords: Record<string, true> = {};
  for (const w of words(long.src)) longWords[w] = true;
  const sw = words(short.src);
  return sw.length > 0 && sw.filter((w) => longWords[w]).length >= 0.7 * sw.length;
};
const mergeBlocks = (parts: Part[]) => {
  for (let i = parts.length - 1; i >= 0; i--) {
    const a = parts[i]!, b = parts.find((x) => x !== a && sameBlock(x, a));
    if (!b) continue;
    if (a.src.length > b.src.length) { b.src = a.src; b.kind = a.kind; }
    b.text = union(b.text, a.text); b.layout = union(b.layout, a.layout); b.ruby.push(...a.ruby); b.garbled &&= a.garbled;
    parts.splice(i, 1);
  }
};
/** Free text grows over the rest of its block (a box covering one line of two left the other untouched). Growth past 4× the area swallowed
 * a whole credits list or recruiting block under one title line: keep the box then. A vertical CJK column's box already spans the whole
 * column, and growing by rows (horizontal lines) walked it up over the artwork (a free column beside a blurred figure grew from 277 to
 * 552 px and the figure's face was erased with it). */
const growFree = (img: Img, parts: Part[], final: Lang, ignore: Box[]) => {
  const before = new Map(parts.map((p) => [p, p.text]));
  for (const p of parts.filter((p) => p.free && !(cjk(final) && tall(p.text)))) {
    const g = growBlock(img.data, img.width, img.height, round(p.text), ignore);
    if (area(g) > 4 * area(p.text)) continue;
    // …nor over another text box: the detector already boxed that line, and the two boxes then nested on a paragraph page
    if (parts.some((q) => q !== p && overlap(g, before.get(q)!) > 0.25 * area(before.get(q)!))) continue;
    p.text = p.layout = g;
  }
};
/** Free text on a flat surface is a caption; a free line directly below another on the same surface continues it (two boxed narration
 * captions stacked on a black page were merged and the white boxes were painted black under the joined English). */
const markCaptions = (img: Img, parts: Part[], ignore: Box[]) => {
  const flat = (b: Box) => ringStats(img.data, img.width, img.height, round(b), ignore).flat >= CAPTION_FLAT;
  for (const p of parts) if (p.free) p.caption = flat(p.text);
  for (const [i, p] of parts.entries()) {
    const q = parts[i - 1];
    if (!q || !q.free || !p.free) continue;
    const lineH = Math.min(q.text.y2 - q.text.y1, p.text.y2 - p.text.y1);
    const xOverlap = Math.min(q.text.x2, p.text.x2) - Math.max(q.text.x1, p.text.x1);
    p.continues = p.text.y1 - q.text.y2 < lineH && xOverlap > 0.3 * Math.min(q.text.x2 - q.text.x1, p.text.x2 - p.text.x1) && flat(union(q.text, p.text));
  }
};

/** One chunk's parts: lines inside one bubble become one part; free text stays per line (the translator may merge via same_as). Returns
 * them with the chunk's detected bubble boxes. Ids come from `id`, one counter for the whole page. */
function chunkParts(pg: Page, k: number, id: () => number) {
  const { img, final, garbled, ignore } = pg, regions = pg.regions[k]!, read = pg.read[k]!, bubbles = pg.dets[k]!.filter((d) => d.cls === 0);
  const { utterance, whole } = balloonSets(img, bubbles, regions, read);
  const balloons = new Map<number, Balloon>();
  bubbles.forEach((d, i) => {
    const g = whole.root(i), balloon = balloons.get(g) ?? balloons.set(g, { members: new Map() }).get(g)!;
    balloon.members.set(i, { box: d.box, owned: [...pg.texts, ...regions.map((r) => r.box)].filter((t) => bubbleOf(t, bubbles) === d) });
  });
  const parts: Part[] = [], byBubble: Record<number, Part> = {};
  const add = (text: Box, src: string, ruby: Box[]) => {
    if (!src.trim() || isCredit(src) || (img.height > STRIP * img.width && inEdgeStrip(text, img.width))) return;
    const hit = bubbleOf(text, bubbles), own = hit ? bubbles.indexOf(hit) : -1, bi = own >= 0 ? utterance.root(own) : -1, bad = garbled.has(key(text));
    if (bi >= 0 && byBubble[bi]) {
      const p = byBubble[bi];
      // the same lines found as both text_bubble and text_free must not be translated twice
      const dup = sameBox(p.text, text); // never by text: a bubble may repeat a line
      if (!dup) p.src += "\n" + src;
      else if (src.length > p.src.length) p.src = src;
      p.text = union(p.text, text);
      p.layout = union(p.layout, inset(bubbles[own]!.box, 0.12));
      p.members!.add(own);
      p.ruby.push(...ruby);
      p.garbled &&= bad;
      return;
    }
    const b = own >= 0 ? bubbles[own]!.box : null;
    // provisional kind; the translator labels the real one
    const p: Part = { id: id(), kind: b ? "speech" : "narration", src, text, layout: b ? inset(b, 0.12) : text, free: !b, ruby: [...ruby], caption: b ? boxy(img.data, img.width, b) : false, garbled: bad, ...(own >= 0 && { balloon: balloons.get(whole.root(own)), members: new Set([own]) }) };
    parts.push(p);
    if (bi >= 0) byBubble[bi] = p;
  };
  for (const [d, i] of readingOrder(regions, final)) add(d.box, read[i]!, pg.ruby.get(key(d.box)) ?? []);
  mergeBlocks(parts);
  // Scribble (a drawn sound effect in a bubble, read as a few unrelated letters) is no text: left out of the request, never erased, so its
  // lettering stays as drawn. The translator would otherwise be told a bubble is always dialogue and invent a line for it.
  for (let i = parts.length - 1; i >= 0; i--) if (parts[i]!.garbled) parts.splice(i, 1);
  growFree(img, parts, final, ignore);
  if (!cjk(final)) parts.sort((a, b) => a.text.y1 - b.text.y1);
  markCaptions(img, parts, ignore);
  return { parts, bubbles: bubbles.map((d) => d.box) };
}

/** What the reply says about each part: its items by id, the defects that call for a second request, and the merges it asks for. Merges
 * only run along an unbroken "continues" chain (the translator once joined blocks on opposite sides of an art panel). */
function checkReply(parts: Part[], items: TlItem[], run: Record<number, number>) {
  const byId: Record<number, TlItem> = {}, issues: string[] = [], merges: [Part, Part][] = [];
  for (const t of items) {
    if (typeof t?.en !== "string" || byId[t.id]) issues.push(`${byId[t?.id] ? "duplicate" : "unusable"} #${t?.id}`);
    else byId[t.id] = t;
  }
  for (const [pi, p] of parts.entries()) {
    const t = byId[p.id];
    if (!t) { issues.push(`omitted #${p.id}`); continue; }
    const to = t.same_as, kind = t.kind ?? p.kind;
    if (to == null) {
      // a bubble is dialogue: left empty, or called noise although its text has CJK/Hangul letters, it stays untranslated
      if ((!p.free || run[p.id] != null) && (blank(kind, p.free) ? kind === "noise" && CJK.test(p.src) : !t.en.trim())) issues.push(`empty #${p.id} (a dialogue bubble or run member needs English: its best reading, or an interjection if unreadable)`);
      continue;
    }
    const target = to !== p.id ? parts.find((x) => x.id === to) : undefined;
    const ti = target ? parts.indexOf(target) : -1;
    // every box between target and p must be linked too, else the target's box would grow over a box with its own English
    if (target && ti < pi && parts.slice(ti + 1, pi + 1).every((x) => x.continues && byId[x.id]?.same_as != null)) merges.push([target, p]);
    // A repeated phrase elsewhere is still a separate visible bubble, not a continuation.
    else if (target && !p.free && !target.free && p.src === target.src && byId[target.id]?.en.trim()) t.en ||= byId[target.id]!.en;
    else issues.push(`same_as #${p.id}->#${to} (only a "continues" item may link to the one above; give every other item its own English)`);
  }
  return { byId, issues, merges };
}
/** The reply's kinds and English onto the parts. Returns the junk parts (romanized sounds and blank kinds), which a run never fills. */
function applyReply(parts: Part[], byId: Record<number, TlItem>) {
  const junk = new Set<Part>();
  for (const p of parts) {
    const t = byId[p.id], kind = t?.kind ?? p.kind;
    p.kind = kind === "sfx" ? "shout" : kind;
    const roman = !!t && romanized(p.src, t.en);
    p.en = blank(kind, p.free) || roman ? "" : cutOffDash(p.src, t?.en ?? "");
    if (roman || (blank(kind, p.free) && !(kind === "noise" && CJK.test(p.src)))) junk.add(p);
  }
  return junk;
}
/** A run is one sentence over several boxes: a member still empty takes the second half of the member above, so no box keeps its Japanese. */
function fillRuns(parts: Part[], run: Record<number, number>, junk: Set<Part>, merged: Set<Part>) {
  for (const p of parts) {
    const q = parts.slice(0, parts.indexOf(p)).findLast((x) => run[x.id] === run[p.id]), words = q?.en?.trim().split(/\s+/) ?? [];
    if (!q || run[p.id] == null || p.en?.trim() || words.length < 2 || junk.has(p) || merged.has(p) || merged.has(q)) continue;
    let cut = 1, best = Infinity, at = 0;
    for (const [k, w] of words.slice(0, -1).entries()) { at += w.length + 1; const off = Math.abs(at - words.join(" ").length / 2); if (off < best) { best = off; cut = k + 1; } }
    q.en = words.slice(0, cut).join(" "); p.en = words.slice(cut).join(" ");
  }
}
/** Translate the parts and settle the reply onto them. A defective reply is retried once; after that every valid item is kept and a
 * defective one stays untranslated (omitted, unusable en) or independent (invalid same_as), never failing the whole window. */
async function settle(env: Env, parts: Part[], ctx: Context) {
  let redo: string[] = [];
  const run = runsOf(parts);
  for (let attempt = 0; parts.length && attempt < 2; attempt++) {
    const tl = await translate(env, parts, ctx, redo);
    const { byId, issues, merges } = checkReply(parts, tl.items, run);
    if (issues.length) {
      if (attempt === 0) { env.log(`translation reply defective (${issues.join(", ")}), retranslating`); redo = issues; continue; }
      env.log(`translation reply still defective (${issues.join(", ")}): keeping the valid items`);
    }
    if (!Object.keys(byId).length) throw new Error("Translation returned no usable items");
    const junk = applyReply(parts, byId);
    fillRuns(parts, run, junk, new Set(merges.map(([, p]) => p)));
    mergeGlossary(ctx, tl.glossary_add, (term) => Object.hasOwn(ctx.glossary, term) || attested(term, ctx.previous, parts)); // a term the user fixed or deleted is theirs (glossary.ts)
    // reverse order: in a chain C→B→A, C joins B before B joins A, so A's union ends up covering all three
    for (const [target, p] of merges.reverse()) { target.text = union(target.text, p.text); target.layout = union(target.layout, p.layout); target.ruby.push(...p.ruby); p.en = ""; }
    break;
  }
}

/** `floods`: where a balloon of several utterances (not a peanut, which has its lobes) keeps one erase, the room each utterance has on its own (see `unitsOf`). */
export type Lettering = { said: string[]; seeds: [number, number][]; texts: Box[]; srcs: string[]; floods?: (Interior | undefined)[]; bubble: boolean; rtl: boolean };
/** What each balloon holds once erased: the flood of one balloon can run through a neck into its neighbour's box, so rooms that share pixels
 * are cut apart between the units' lettering. Then each balloon says how it may be lettered: a peanut (lobes) one part per lobe; several
 * utterances without lobes one part per utterance (`rooms`: `content.ts` letters them as parts unless the parts cannot clear each other). */
export function letterRooms(units: Unit[], lettering: Lettering[], cleaned: Pick<Cleaned, "interior">[]) {
  const rooms = apart(units.map((u) => u.interior), lettering.map((l) => [l.seeds.reduce((s, v) => s + v[0], 0) / l.seeds.length, l.seeds.reduce((s, v) => s + v[1], 0) / l.seeds.length]));
  for (const [k, u] of units.entries()) {
    const room = rooms[k], { said, seeds, texts, srcs, floods, bubble, rtl } = lettering[k]!;
    if (!room) continue;
    u.interior = room;
    // a peanut's lobes come from the cleaner's uncut interior: they give up what `apart` gave the neighbours, too
    const others = rooms.flatMap((r, j) => (r && j !== k ? [r] : [])), lobes = cleaned[k]!.interior?.lobes?.map((l) => without(l, others));
    const parts = bubble ? balloonParts({ ...room, lobes }, said, rtl) : undefined;
    if (parts) { u.parts = parts; if (parts.length !== said.length) u.spread = true; }
    else if (bubble && said.length > 1 && floods?.every(Boolean)) {
      // each utterance in the room of its own flood, cut against its sibling's (between the lettering) and against the neighbouring units' rooms
      const own = apart(floods, seeds);
      u.rooms = said.map((en, n) => { const r = without(own[n]!, others); return { en, box: texts[n]!, src: srcs[n]!, room: { y0: r.y0, step: r.step, spans: r.spans } }; });
    }
  }
}

/**
 * One unit per balloon (its translated parts together, in reading order: one erase, one block of lettering) and per free part. A
 * balloon the erase cannot flood as one room (a lobe with no validated interior, or glyphs left to rebuild as art: that is inpainted with
 * the lobes beside it, which then smear) is erased and lettered one utterance at a time. Free text that is already English (a game UI
 * line) stays as drawn; a bubble is always redrawn, so a laugh the translator echoes ("JUJU ♥") isn't left untranslated.
 */
async function unitsOf(env: Env, img: Img, parts: Part[], bubbles: Box[], ignore: Box[]) {
  const W = img.width, H = img.height;
  const todo = parts.filter((p) => p.en?.trim() && (!p.free || p.en.trim().toLowerCase() !== p.src.replace(/\s+/g, " ").trim().toLowerCase()));
  const painted: Mask[] = [], cleaner = makeCleaner(img, { bubbles: bubbles.map(round), ignore, net: env.inpaint, log: env.log, trace: painted });
  const jobOf = (ps: Part[]): Job => {
    const balloon = ps[0]!.balloon, members = balloon && [...new Set(ps.flatMap((p) => [...p.members!]))].map((i) => balloon.members.get(i)!);
    return { text: round(ps.map((p) => p.text).reduce(union)), free: !balloon, ruby: ps.flatMap((p) => p.ruby).map(round), ...(members && { bubble: round(members.map((m) => m.box).reduce(union)), columns: members.flatMap((m) => m.owned).map(round) }) };
  };
  // `floods`: where a balloon of several utterances (not a peanut, which has its lobes) keeps one erase, the room each utterance has on its own: the
  // flood from its own lettering inside its own detector box, measured before anything is painted (the neighbours' erase changes the pixels).
  const groups: Part[][] = [], plans: Plan[] = [], floods: ((Interior | undefined)[] | undefined)[] = [];
  for (const ps of Map.groupBy(todo, (p) => p.balloon ?? p).values()) {
    const plan = cleaner.plan(jobOf(ps)), split = ps.length > 1 && (!plan.out.interior || plan.art);
    for (const sub of split ? ps.map((p) => [p]) : [ps]) {
      groups.push(sub); plans.push(sub === ps ? plan : cleaner.plan(jobOf(sub)));
      floods.push(sub === ps && ps.length > 1 && !plan.out.interior!.lobes ? ps.map((p) => cleaner.plan(jobOf([p])).out.interior) : undefined);
    }
  }
  cleaner.paint(plans);
  const cleaned = plans.map((p) => p.out), finished = cleaner.finish(plans);
  env.trace?.push(...painted);
  // A job the cleaner rejected keeps its original lettering and gets no unit; `finished` still indexes every job.
  const kept = groups.flatMap((_, i) => cleaned[i]!.rejected ? [] : [i]), cs = kept.map((i) => cleaned[i]!);
  const units: Unit[] = [], lettering: Lettering[] = [];
  for (const [k, i] of kept.entries()) {
    const ps = groups[i]!, p = ps[0]!, c = cs[k]!, chatKind = p.kind === "chat";
    if (chatKind) p.en = p.en!.replace(/\s+(?=[^\s:\n]{1,24}:\s)/g, "\n");
    const lines = p.en!.split("\n");
    // left-aligned message layout only for text that is actually "name: message" lines; the translator sometimes calls
    // an ordinary bubble "chat" (seen: a gasp in a speech bubble rendered left-aligned and overflowing)
    const chat = ps.length === 1 && (chatKind ? lines.length >= 2 : lines.length >= 3) && lines.filter((l) => /^[^:]{1,24}:/.test(l)).length * 2 >= lines.length;
    const said = ps.map((q) => (chat ? q.en! : q.en!.replace(/\s*\n\s*/g, " ")));
    const layout = ps.map((q) => q.layout).reduce(union), lw = layout.x2 - layout.x1, lh = layout.y2 - layout.y1;
    // Validated caption containers bound the lettering; only unbounded erased art may grow.
    const a = p.free && c.area ? c.area : p.free && c.erased && !chat
      ? round({ x1: Math.max(0, layout.x1 - lw * 0.08), y1: Math.max(0, layout.y1 - lh * 0.35), x2: Math.min(W, layout.x2 + lw * 0.08), y2: Math.min(H, layout.y2 + lh * 0.35) })
      : p.free ? c.box : round(layout);
    // the patch covers whatever was painted, which can poke past the text box
    const interior = c.interior && { y0: c.interior.y0, step: c.interior.step, spans: c.interior.spans, ...(c.interior.shape && { shape: true as const }) };
    const text = round(ps.map((q) => q.text).reduce(union));
    units.push({ box: c.box, area: a, ...(p.free && c.area && { contained: true as const }), bg: c.bg, fg: c.fg, patch: c.erased ? "pending" : undefined, en: said.join(" "), src: ps.map((q) => q.src).join("\n"), text, kind: p.kind, chat, glyphH: c.glyphH, interior, stroke: c.stroke, style: c.style });
    lettering.push({ said, seeds: ps.map((q): [number, number] => centre(q.text)), texts: ps.map((q) => round(q.text)), srcs: ps.map((q) => q.src), floods: floods[i], bubble: !p.free && !chat, rtl: /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(p.src) });
  }
  letterRooms(units, lettering, cs);
  // Patches of neighbouring units overlap, so a patch cut before its neighbour was erased would bring the neighbour's
  // original glyphs back on top. Units whose box touches a pending one wait for the inpainting too; the rest are cut now.
  const cut = async (u: Unit) => `data:image/png;base64,${await env.patch(img, u.box, painted)}`;
  const touches = (a: Box, b: Box) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
  const waiting = units.flatMap((u, i) => (u.patch && (cs[i]!.pending || units.some((o, j) => cs[j]!.pending && j !== i && touches(u.box, o.box))) ? [i] : []));
  for (const i of waiting) { units[i]!.pending = true; units[i]!.patch = undefined; }
  for (const u of units) if (u.patch) u.patch = await cut(u);
  const patches = finished.then(async (ok) => {
    const out: Record<number, string | null> = {};
    for (const i of waiting) out[i] = ok[kept[i]!] ? await cut(units[i]!).catch(() => null) : null;
    return out;
  });
  return { units, patches };
}

/**
 * Detect and read the text of one image (no story context needed, so callers run this ahead for the next images and
 * windows). `translate` then translates it with `ctx`: pages don't wait for each other's translations, because the
 * context is original text, not English. The translator's new glossary entries are added to `ctx.glossary`.
 */
export async function analyzeImage(env: Env, img: Img): Promise<Analysis> {
  const chunks = chunksOf(img);
  const dets = await Promise.all(chunks.map((c) => detectChunk(env, img, c.y1, c.y2)));
  const { isWatermark, ignore, texts } = watermarks(dets.flat(), img.width, img.height);
  const regions = dets.map((ds) => regionsOf(ds, isWatermark));
  const { final, read, ruby, garbled } = await readPage(env, img, dets, regions);
  const pg: Page = { img, dets, regions, read, final, ruby, garbled, ignore, texts };
  let nextId = 1;
  // one translate call for the whole window: chunks were translated one call each, ~2 s apiece, strictly in series
  const built = chunks.map((_, k) => chunkParts(pg, k, () => nextId++)), parts = built.flatMap((b) => b.parts), bubbles = built.flatMap((b) => b.bubbles);
  let later: Promise<Record<number, string | null>> = Promise.resolve({});
  return {
    lang: final,
    sources: parts.map((p) => p.src),
    regions: regions.flatMap((rs, k) => rs.map((d, i) => ({ box: round(d.box), src: read[k]![i]! }))),
    patches: () => later,
    translate: async (ctx) => {
      await settle(env, parts, ctx);
      const out = await unitsOf(env, img, parts, bubbles, ignore);
      later = out.patches;
      return out.units;
    },
  };
}
