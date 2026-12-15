// Image → translated text units. Environment-agnostic: runs in the extension background page and under Bun.
// detect (on-device model) → drop watermarks → read crops with on-device OCR → translate and label with the chosen
// provider (rolling context; drops credits, watermarks, sound effects and OCR noise) → colors + cleaned patches.
import { gutterRows, planCuts, quietRow } from "./strip";
import { cleaner as makeCleaner, type Cleaned, type Interior, type Job, type Plan } from "./clean";
import { AIR_DEFAULT, airFor, apart, balloonParts, without, type Rows } from "./typeset";
import { panelFrames } from "./panels";
import { components, dilate, growBlock, growColumn, growGlyphs, median, paperRoom, ringStats, type Box, type Mask, type Rgb } from "./pixels";
import type { Inpainter } from "./inpaint";
import type { LetterStyle } from "./style";
import { complete } from "./providers";
import type { Dir, Settings } from "./settings";
import type { Lang, OcrResult } from "./ocr";
import { unsure } from "./unsure";
import { mergeGlossary, SENT_LINES, type Pins } from "./glossary";

export type Img = { data: Uint8ClampedArray | Uint8Array; width: number; height: number };
/** Story so far for the translator: original-language lines of earlier pages (available as soon as they are read, so
 * pages translate in parallel) and the series glossary. */
export type Context = { previous: string[]; glossary: Record<string, string>; pinned?: Pins; lang?: Lang };
/** A detected and read image: its original text, and the step that translates it and builds the overlay units.
 * `regions` are the detector's text boxes (image px) with what OCR read in each, before merging into parts. */
export type Analysis = {
  /** `lang`: the page language (see `languageVote`); undefined when nothing was read and none was known, which a caller must not keep as the series language */
  lang: Lang | undefined; sources: string[]; regions: { box: Box; src: string }[];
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
/** `area` moved down or up (not resized, not sideways: a glow reaches about as far to either side, but further below or above the glyphs than the other way when art or a gradient shapes it) so that its middle row is the middle row of `face`, as far as the rows `top` to `bottom` allow (the page, or the art that ended the area: `paperRoom`). */
export const centreOn = (area: Box, face: Box, top: number, bottom: number): Box => {
  const dy = Math.max(top - area.y1, Math.min(bottom - area.y2, (face.y1 + face.y2 - area.y1 - area.y2) / 2));
  return { x1: area.x1, y1: Math.round(area.y1 + dy), x2: area.x2, y2: Math.round(area.y2 + dy) };
};
/** `u` moved `dy` px down: a window of a taller image is analysed in its own coordinates. */
export const shifted = (u: Unit, dy: number): Unit => {
  const down = (b: Box): Box => ({ ...b, y1: b.y1 + dy, y2: b.y2 + dy }), rows = (r: Rows): Rows => ({ ...r, y0: r.y0 + dy }), each = (l: { en: string; room: Rows }[]) => l.map((p) => ({ ...p, room: rows(p.room) }));
  return { ...u, box: down(u.box), area: down(u.area), ...(u.text && { text: down(u.text) }), ...(u.style?.ink && { style: { ...u.style, ink: down(u.style.ink) } }), ...(u.interior && { interior: rows(u.interior) }), ...(u.parts && { parts: each(u.parts) }), ...(u.rooms && { rooms: u.rooms.map((p) => ({ ...p, box: down(p.box), room: rows(p.room) })) }) };
};
export type DetectFn = (chw: Float32Array, w: number, h: number) => Promise<{ labels: ArrayLike<number | bigint>; boxes: ArrayLike<number>; scores: ArrayLike<number> }>;
export interface Env {
  detect: DetectFn;
  /** Language of the previous pages of this series: used when a page has nothing readable to tell from */
  lang?: Lang;
  /** `text`: the crop's text (lines joined with \n); `"auto"` instead returns the language of its text ("" when unreadable),
   * optionally followed by `\n` and the text as that language reads it (what `ocr(img, lang)` would return). `ruby`:
   * furigana columns beside it, in crop pixels. `garbled`: scribble, no text to translate (see ocr.ts). `mass` (`"auto"`): how confidently that language read it, the vote's weight; `letters` (`"auto"`, Chinese): the letters of the reading that comes back without its text. The image's pixels may be transferred away */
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
  /** the user's reading direction for this site (absent: inferred, see `lobesRtl` and `readingOrder`): where lettering is read right to left or left to right */
  dir?: Dir;
  /** This page's stored provider replies by `replyKey` (absent: every page asks the provider) */
  replies?: { get(key: string): Promise<Reply | undefined>; set(key: string, reply: Reply): Promise<void> };
  log(msg: string): void;
}

/** `cut`: the detector's own box, kept when `growGlyphs` grew `box` (the OCR crop's margin is measured on it). */
type Det = { box: Box; cls: number; score: number; cut?: Box }; // cls 0 bubble, 1 text_bubble, 2 text_free
/** `ruby`: furigana boxes (page px) beside the part's lettering, erased with it. `garbled`: every box read into it is scribble. */
type Part = { id: number; kind: string; src: string; text: Box; layout: Box; free: boolean; ruby: Box[]; en?: string; continues?: boolean; caption?: boolean; garbled: boolean; balloon?: Balloon; members?: Set<number>; merged?: true };
/** A drawn balloon, decided once per page: the detector bubbles that are one balloon, each with its box and every lettering box in it.
 * Its translated parts (one per utterance, see `analyzeImage`) are erased and lettered together, over the members they sit in. */
type Balloon = { members: Map<number, { box: Box; owned: Box[] }> };
/** A `faint` reading (no sure letter, see ocr.ts) is scribble when its crop is a large balloon: at least this share of the page width squared,
 * which stays the same at any resolution of the page. Over 1746 Japanese readings of three works (445 pages) 42 were faint and 13 stray: the
 * 12 in crops of 3.5% or more are 11 drawn effects, scribbles and art and one notice board read as "要"; the 38 below (0.3% to 2.5%) are bold
 * gasps the recognizer cannot read and small art, which still go to the translator. Tuning: ja-fix p68/p69 (fixture size and 0.4x to 0.9x copies);
 * measured on the crop as OCR gets it (box plus margin) the nearest dropped is 0.0348 (ja-fix p56, 16% above the cut-off) and the nearest kept 0.0220 (ja-fix p72, 27% below), 6 dropped and 10 kept on ja-fix.
 * Validation: nearest kept 0.0286 (ja-b1 p89, 4.8% below: THIN, a validation page, the evidence to move it is missing), nearest dropped 0.0359 (ja-b1 p94, 20%); held-out
 * (ja-b1, ja-b2, zh, kuaikan, 0.4.2 sweep of 512 pages): 8 texts no longer sent, all drawn effects; the notice board is not among them in the final sweep. Mutation: 0.027 changes 2 of the 3
 * pages in band (SW and 本器 dropped, 酒 added: unclear), no size test (every faint reading is scribble) 6+ of 9.
 * Where nothing voted a language and the Korean guess made none either (`readPage`), no size test applies: ja-fix p30's drawn おほぉ♥♥ (read "렇", crop 0.0283, 5.8% under the cut) and ja-b1 p4's dripping ごぁ…… (read "공" at 0.27, crop 0.0718)
 * were lettered "Right—" and "Gong"; of the 512 sweep pages only p30 needs it (p4 is large anyway). Test: pipeline.test.ts "on a page whose language nothing voted, a faint Korean-first reading is dropped at any crop size…". */
const FAINT_SCRIBBLE = 0.03;
/** Ink is grown by this many px into the walls of the paper test of `sharePaper`: the narrowest neck that still joins two lettering boxes
 * is a little over twice that wide. `SENTENCE_WALL`: two columns of one sentence join into one part (a hole in a printed line or two
 * outlines touching must not join two sentences); phase-0 value, not retuned. The widest wall each of the 76 aligned, unframed column pairs of
 * the 512 sweep pages still connects through (capped at 8): 0 px 1 pair, 2 px 1, 3 px 1, 4 px 2, 5 px 4, 6 px 4, 7 px 8, 8 px or more 55. Nearest
 * pass 3 (ja-b1 p93 '安心しろ' beside 'これからは/男に虐げられ'), nearest fail 2 (ja-fix p37 'これこれ!!' beside 'その時の/気持ち/まんまw', a
 * jagged balloon): one px either side (33% of the cut-off: the wall is a whole number of px, so adjacent values are as close as two classes can lie), and by
 * eye both are one balloon of consecutive sentences that either part count translates fine; 73 pairs join at 4 px or more and one fails at 0. Kept: nothing on the suite or the sweep decides between 3 and 2 by what the English
 * needs. `BALLOON_WALL`: bubbles are one balloon (a layout and erase decision). Of the 64 overlapping pairs of lettering the suite
 * logged, the 14 that stop connecting at a wall of 1 to 3 (6 + 6 + 2) are all two balloons touching, by eye: speech bubbles whose tail or
 * edge meets the next (es-120 p2 'Repair?' and its neighbour, es-121 p1-p3, korean-116 p1 and p3), joined by a sliver of paper between
 * their outlines. Every pair that connects at 4 or more (one pair at 4, the kuaikan p3 cloud; the rest at 5 or more: every ja-fix column
 * pair, the stepped captions) is one balloon. Nearest pass 4 (1 pair), nearest fail 3 (2 pairs): one px, 25% of the cut-off, the closest an integer wall allows;
 * the classes do not overlap on the suite. Tuning (ja-fix, 39 probed paper tests): every connected pair joins at 5 px or more at `BALLOON_WALL` except p37 (2 px), and the others
 * are not connected at all (-1). Mutation: either wall ±1 changes the sent text on 4 of 224 sweep pages and no suite page. Behaviour tests: rules-group.test.ts "two aligned
 * columns are one sentence through a neck of 7 px…" (fails at 2 and 4) and "two bubbles are one balloon through a neck of 9 px…" (fails at 3 and 5), detection.test.ts
 * "overlapping bubbles are one part only while the paper between their lettering is connected". */
const SENTENCE_WALL = 3, BALLOON_WALL = 4;
/** A page taller than this many widths is a webtoon strip: its edge stamps are dropped (`watermarks`, `inEdgeStrip`). Was written twice as
 * `3 * W`. Over the 640 source pages of the corpus: nearest strip 3.47 widths (korean raw-review p2), nearest page 2.13 (es-112 p31; book
 * pages 1.3-1.9), 16% above and 29% below the cut-off. Tuning (ja-fix): none decides it, its 86 pages are book pages (tallest 1.41 widths, p3, 53% below). Validation: all 207 strips
 * decide by 15% or more. Mutation: 4 widths changes 2 of 3 pages in band (truth 1 of 40), no strip test changes 28+ of 113 (2 worse examples: junk readings of
 * edge stamps; truth 0 of 40). Not tuned: inherited. */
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
 * may start a run and be continued by the line below. The same measure as pixels.ts `FLAT_SURROUND` (0.8) and deliberately not the same number: they decide different things and
 * the 0.80-0.85 band goes opposite ways. Unifying at 0.85 (`FLAT_SURROUND` up) ghosts the pink lettering of one erased unit (es-strip es-121 p2, flat 0.8143: the outlined retry
 * then runs and leaves pink fragments; 59-page suite, 6 differences all on that unit; the 0.836 unit on kuaikan-853722 p3 is unchanged); unifying at 0.8 (this constant down) makes 30 of the 686 free parts of 623
 * pages captions (0 on ja-fix) and turns 9 more line pairs into a "continues" flag, 6 of them wrongly (zh-soshiki-2 p6, p25, p26, p30, p31, p34: a title bar or an ad strip piece "continuing" into another ad
 * column, crop of p6 looked at) and 3 plausibly right (credit and stamp lines: es-113 p16, es-114 p2, p16): no gain to pay for the 6. The shares run 0.00 to 1.00 without a gap (30 parts in 0.80-0.85), so
 * the cut-off sits inside the continuum, not on a gap (inherited, not tuned). Probe (45 pages, 194 free parts): ja-fix (21 parts) 17 pass (nearest 0.933, 9.7% above: p87) and 4 fail (nearest 0.779, 8.3% below:
 * p85), none in 0.80-0.85; validation nearest pass 0.8523 (0.3% above: ja-b1 p87), nearest fail 0.8492 (0.1% below: zh-soshiki-2 p23): THIN. Mutation: ±10% changes no sweep page, removing it 1 of 98. Behaviour
 * test: rules-group.test.ts "free text on a flat surface is a caption…" (fails at 0 and at 1.1). Inherited (8772888). */
const CAPTION_FLAT = 0.85;
type TlItem = { id: number; kind?: string; en: string; same_as?: number | null };
/** A provider's parsed reply. */
export type Reply = { items: TlItem[]; glossary_add: Record<string, string> };

const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
const area = (a: Box) => (a.x2 - a.x1) * (a.y2 - a.y1);
const iou = (a: Box, b: Box) => overlap(a, b) / (area(a) + area(b) - overlap(a, b) || 1);
/** Two parts' boxes are the same text when the smaller is covered at least this much by the other: two boxes of one bubble that read the same line
 * (`add`), two readings of one block (`sameBlock`). One constant for the two, which were two 0.6s. Share of the smaller box covered, over the 512 sweep
 * pages: `add` pairs (overlapping boxes of one bubble) 0.00, 0.20, 0.25 fail, 0.90, 0.95, 1.00 pass; `sameBlock` pairs 0.00-0.30 fail (26) and 0.55 to
 * under 0.60 fail (6 pairs on ja-fix p1, zh-soshiki-2 p32, p34), 0.66 (es-116 p9), 0.69 (es-114 p4), 0.75 (ja-fix p87), 0.95, 1.00 pass. Nearest pass 0.656 (9.4% above),
 * nearest fail 0.596 (0.6% below: zh-soshiki-2 p34; ja-fix p1 0.563, 6.2% below): THIN on both sides, so it moves only with ja-fix evidence and a validation check
 * (raising it past 0.656 flips es-116 p9). Phase 9 read the crops of every pair above 0.5 and the readings of all (623 pages: the 512 sweep pages and 111 of 127 Spanish pages, 16 es-strip strips do not open): the nearest
 * REAL fail is p34 (0.596) and p32 (0.583), two texts of one ad strip; the nearest REAL pass is es-116 p9 (0.656: one sound effect, '줄렁~', read as '22' and '중 러 ~ 2'), then es-114 p10 (0.755) and es-112 p15 (0.76); es-114 p4 (0.69,
 * two lines of one site stamp) and ja-fix p87 (0.75, junk readings of a notice) are the same either way. ja-fix p1 (0.563) is one text read twice (the tagline is inside the other box's reading) and sits below the real fails,
 * so no share merges it without merging them. Better measures tried on these pairs: IoU (real passes 0.33-0.5, real fails 0.33-0.39) and share of the larger box (p1 0.05) do not separate; reading containment
 * (share of the shorter reading's characters in the longer) does separate p1 (1.0) from p32/p34 (0.0) but fails es-116 p9 (0.5, junk) and passes a '哈' inside '哈咿' (1.0): it needs a length guard and a second cut-off for one
 * ja-fix page, so it is not added. Not moved: the gap between the two real sides (0.596 to 0.656) is 10% wide, no value in it has 10% on both sides (0.626 would flip no page and have 4.8% each side), and no ja-fix
 * pair prefers any value of [0.6, 0.656] (p87 17% above it, p1 11% below). Tuning (ja-fix): `sameBlock` p87 passes, p1 fails; `add` has two fails and no pass. Validation: `sameBlock` 5 pass 15 fail, `add` 5 pass
 * (nearest 0.93: zh-b1 p95) and 13 fail (nearest 0.28: ja-b1 p105). Mutation: `add` ±10% reaches no page, `sameBlock` ±10% changes the sent text on 3 and 2 sweep pages.
 * Behaviour tests: pipeline-steps.test.ts "free boxes covering 60% or more of the smaller are one part, less is two" (fails at 0.4 and 0.8) and "a zero-area text box in a bubble…".
 * The detector's own duplicate suppression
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
/** The translator's reply envelope. Checked here, inside the provider layer's parser, so a reply whose `items` is not a list (or whose `glossary_add` is not an object) is asked for once more like any other unusable reply. */
function reply(s: string): Reply {
  const out = json(s);
  if (!Array.isArray(out.items)) throw new Error(`reply has no items list: ${s.slice(0, 80)}`);
  if (out.glossary_add != null && (typeof out.glossary_add !== "object" || Array.isArray(out.glossary_add))) throw new Error(`reply glossary_add is not an object: ${s.slice(0, 80)}`);
  return { items: out.items, glossary_add: out.glossary_add ?? {} };
}
// A credit/site stamp, never plain dialogue: a URL, a whole-line single-case domain ("Mira.To", "basta.Me voy" are
// speech), a "read first at"/"visit" marker, or a credits label followed by a handle, domain, group word or name.
// not tuned: the numeric quantifiers of these credit patterns ({3,} label length, {0,40} and {0,30} between the two halves of a marker, {1,3} words of a name) are regex shape, not
// score cut-offs: they decide on words, never on a measured value, and no corpus page reaches one of their edges (coverage036.test.ts pins what each pattern matches and rejects).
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
/** A box wholly inside the outer 15% of a strip's width (left: right edge at or before 15%; right: left edge at or after 85%) is a site stamp and is dropped without a repeat check
 * (`inEdgeStrip`): webtoon lettering is horizontal and sits inward, and a stamp cut by a chunk edge has no twin for `watermarks` to match. Another question than `EDGE`
 * (12%: where a repeat of three is enough and a stamp may be 0.4 W wide), so the two bands are not merged. Inherited, not tuned. 116 strip pages of the corpus: one box falls in the left band
 * (es-116 p16, right edge at 0.106 W: 29% inside the cut-off), the nearest left box that stays lettering ends at 0.234 W (es-115 p9, 56% outside); none in the right band, the nearest
 * box that stays lettering starts at 0.814 W (es-114 p9: 4.2% inside the cut-off: THIN, no stamp of any page lies in that gap). No ja-fix page is a strip: the rule is inert there. Mutation: off adds
 * a stray crop on 1 page (es-116 p16), a right band at 0.765 changes 11+ of 21 pages in band (short fragments no longer sent: iOF!, 8|, CH), truth 0 of 40; verdicts unclear. Test:
 * rules-detect.test.ts "on a strip a lone box ending within 15% of the left edge, or starting within 15% of the right edge, is dropped". */
const EDGE_STRIP = { left: 0.15, right: 0.85 };
const inEdgeStrip = (b: Box, W: number) => b.x2 <= W * EDGE_STRIP.left || b.x1 >= W * EDGE_STRIP.right;

// --- detection: square tiles (the model trained on 640×640 resizes of vertically split webtoons), then suppression.
// All tiles are submitted at once: the environment runs them in parallel (background: a pool of workers).
/** A box edge this many px from an internal tile seam was cut by the seam (`atSeam`): tiles overlap by a quarter of their height, so the next tile returns the box whole, and a seam-cut
 * pair is unioned instead of one of them dropped (`CLIP_PAIR`). Measured on the overlapping same-class pairs whose x extents agree (the only pairs the test can change): nearest pass 3.906 px
 * (es-114 p12, 2.3% inside the cut-off), nearest fail 4.121 (es-114 p8, 3.0% outside): THIN (counting every box edge, as the mutation pass did: 3.975 on es-112 p23 and 4.007 on es-118 p3). Tuning (ja-fix,
 * 59 pages with such pairs): 154 pass, 53 fail, none within 10% (nearest 3.50 on p76, 4.57 on p68). Validation: 257 / 47, 1 / 1 within 10%. Mutation: 3 px changes 7 of 60 pages in band (examples: 2 better, an unread
 * credit now read and link text closer, 1 neutral, none worse, none on ja-fix; it flips 3 ja-fix pairs, p68 3.14 px, p61 3.41, p76 3.50, and changes no reading there), 5 px 6 of 50, no seam rule 109+ of 351 (truth 1 of 40).
 * Mis-set candidate L193 -1: its better examples are validation pages, ja-fix shows no gain, so not moved. Second site (`detectChunks`): a box edge this close to a chunk edge was cut by the cut; only ja-b2 pages reach it,
 * and no pass or fail value was measured there (3 and 5 px not tried at this site). */
const SEAM_TOL = 4;
/** Two seam-cut boxes are the halves of one box when their x extents (|dx1| + |dx2|) differ by at most this share of the wider box. Measured on the overlapping same-class pairs with an edge at a seam: nearest pass 0.2288
 * (es-118 p3, 8.5% below the cut-off), nearest fail 0.2574 (es-120 p2, 3.0% above): THIN (counting every pair, as the mutation pass did: 0.2496 on ja-fix p13 and 0.2500 on ko-strip-116 p3). Tuning (ja-fix, 57 pages): 154 pairs
 * pass, 28 fail, 0 / 3 within 10% (nearest pass 0.151 on p4, nearest fail 0.270 on p87: 8.0%). Validation: 257 / 30, 1 / 1 within 10%. Mutation: 0.225 changes 2+ of 30 pages in band, 0.275 4+ of 35 (examples at both: 1 better,
 * none worse; the wider limit pulls a watermark line and a missing 是 / 的 into the crop), no clip rule 109+ of 328 (truth 1 of 40). Evidence to move it: ja-fix pairs near 0.25 plus a validation check. */
const CLIP_PAIR = 0.25;
/** Score floors of the detector's detections: a bubble below 0.5 (a 0.44 false bubble swallowed narration) and text below 0.4 (real narration scored 0.47) is dropped. Scores are continuous, so many
 * lie close to both: bubble nearest pass 0.5009 (ja-fix p1, 0.2% above), nearest fail 0.4995 (es-116 p11, 0.1% below); text nearest pass 0.4000 (ko-strip-116 p3, under 0.01%), nearest fail 0.3996 (es-114 p15, 0.1%; ja-fix 0.3991 on p68,
 * 0.2%): THIN. Tuning (ja-fix): bubbles 856 kept / 6521 dropped, 4 / 14 within 10%; text 896 / 45727, 10 / 10 within 10%. Validation (corpus): bubbles 92 / 88, text 262 / 314 within 10%. Mutation (truth gate, 40 pages): no
 * move of 10% is significantly worse, no floor at all is (bubble: precision -21, text: recall -8 to -11), so the floors stay. Mis-set candidate L196.text -10% (0.36): 41+ of 210 pages in band change, 2 better examples (an accent PUÉS,
 * a banner しーめ先生 partly read), 2 neutral, all on validation pages. ja-fix has 10 text detections scored 0.36 to 0.40 on 9 pages (crops: `TEXT_FLOOR/candidate-*`): 5 are drawn sound effects or art, 5 lettering; the mutant changes readings
 * on only 3 of those pages, all junk or nothing (p68 sends '本是', p13 trades 'ッ' for '化ツ', p3 an empty crop). Not moved. */
const BUBBLE_FLOOR = 0.5, TEXT_FLOOR = 0.4;
/** Same-class detections with an IoU above this are one detection (the lower score is dropped). Nearest pass 0.4002 (es-112 p3, 0.04% above), nearest fail 0.3994 (zh-b1 p140, 0.2% below): THIN. Tuning (ja-fix, 81 pages): 486
 * overlapping pairs pass, 183 fail, nearest 0.4162 (p44) and 0.3923 (p13), 5 / 5 within 10%. Validation (corpus) 61 / 77 within 10%. Mutation: 0.36 changes 2+ of 67 pages in band, 0.44 1+ of 54, no IoU rule 6+ of 419; examples 1 better
 * 1 worse at 0.36 (a banner 有象利路先生 read, but a bubble gets the junk label 'chinese'). Evidence to move it: ja-fix pairs near 0.4 plus a validation check. */
const DUP_IOU = 0.4;
/** A same-class box with at least this share of its area inside another is a duplicate (not for a seam pair). Nearest pass 0.8001 (es-116 p12, 0.01% above), nearest fail 0.8000 (es-112 p9, 0.00% below): THIN. Tuning (ja-fix, 55 pages): 11 pairs
 * pass, 160 fail, 0 / 1 within 10% (nearest 0.937 on p88, 0.755 on p87: 5.7%). Validation (corpus) 115 / 16705 pairs, 4 / 3 within 10%. Mutation: 0.72 changes 2+ of 7 pages in band, 0.88 1+ of 5, no containment rule 36+ of 81 (truth 1 of 40;
 * adds partial credit readings and junk 'chinese' labels on bubbles). Kept as it is. */
const DUP_CONTAIN = 0.8;
/** The same line found as both text classes (text_bubble and text_free) is one box when their IoU is above this. Nearest pass 0.707 (es-120 p2, 1.1% above), nearest fail 0.688 (es-115 p2, 1.7% below): THIN. Tuning (ja-fix): 1 pair passes (p1),
 * 1 fails (0.245, p87). Validation (corpus) 2 / 6 within 10%. Mutation: 0.63 changes 3+ of 7 pages in band (crops only), 0.77 2+ of 2, no such rule 37+ of 62 (truth 0 of 40); 0.77 turns a real banner 女子高生... into nothing (2 worse examples).
 * Kept as it is. */
const TWIN_IOU = 0.7;
/** A text box scoring at least this (and under `TEXT_FLOOR`) is a vote for a column of display lettering (`weakColumns`): display lettering far larger than the text the detector was trained on (a magazine's
 * title down the page edge) scores 0.15-0.32 in pieces of a glyph or two and never as one box. The 512 sweep pages hold no weak group that this floor decides (see `WEAK_VOTES`); the one example, chainsaw-man p1, has
 * four distinct votes (0.316, 0.276, 0.184, 0.154) and needs three: it passes at any floor up to 0.184 (23% above the cut-off, the nearest pass) and fails from 0.185. Nearest piece above the cut-off: 0.151 (ja-fix p88's third vote,
 * 0.7% above; that page fails `tall` anyway) and 0.154 (chainsaw-man p1's fourth vote, 2.7%, not needed). Going down is untested. No fail example: no page is lost to this floor.
 * THIN: one example, a validation page (ja-fix holds no passing group: tuning has nothing to say); held-out result: 0 changes on the OCR sweep and the 60-page suite, only chainsaw-man p1 among the 11 jump pages. Evidence to move it: more titles the detector scores low. */
const WEAK_FLOOR = 0.15;
/** A column of weak boxes is a title (`weakColumns`) with at least this many distinct votes: pieces that are not near copies of each other (`DUP_IOU`, `DUP_CONTAIN`: the detector's many queries for one region come back as
 * copies, and a column of copies is one weak region, not a long line: ja-b1 p74 and p89 and zh-b1 p73 and p89 each hold 3 to 6 weak boxes of one or two regions, which swallowed real lines when counted raw). Probed
 * on the 512 sweep pages (the 90 ja-fix pages tune, the rest validate): 22 groups of 2 or more distinct votes, 21 with 2 (nearest fail, 33% below the cut-off: zh-soshiki-2 p40, 230 px wide = 0.13 of the page and 3.06 tall, and comic-fuz p1,
 * 243 px = 0.18 wide and 1.69 tall, are wide and tall enough) and 1 with 3 (ja-fix p88: 3 votes of 0.387, 0.213, 0.151, 1038 px wide and 1.14 tall: it fails `tall`); no page passes. The one pass is chainsaw-man p1 (4 votes, 33% above the
 * cut-off, a validation page); ja-fix has none. Held-out result: 0 readings changed on the sweep, 0 differences on the 60-page suite, only chainsaw-man p1 among the 11 jump pages. THIN: one pass example. */
const WEAK_VOTES = 3;
/** A weak column is a title only when it is at least this share of the page's width: smaller lettering that the detector lost is not display lettering. Nearest pass 0.125 (chainsaw-man p1: 109 of 870 px, with its furigana column), no group of 3 or more
 * distinct votes fails on width alone (ja-fix p88 is 0.81 wide), so no nearest fail among those (groups of 2 votes, which `WEAK_VOTES` stops first, run down to 0.059 and 0.061: zh-soshiki-2 p40): the cut-off is a guess below the one example. `tall` (`TALL_BOX`, 1.6) decides the rest: pass 5.0 (chainsaw-man p1: 548 rows of 109 px), nearest fail 1.14 (ja-fix p88). THIN: one example, a validation page; no ja-fix group. */
const WEAK_WIDE = 0.08;
/** A kept free box inside a recovered column is the column's own furigana when it is at most this share of the column's width: `RUBY_BESIDE.narrower` of ocr.ts (0.55: a ruby column is narrower than its base) reused, not tuned here (its evidence is in ocr.ts). Nearest pass
 * 0.27 (しょう: 29 of 109 px, chainsaw-man p1); nearest fail 0.97 (a kept 380 px text line in a 390 px recovered column: lockbox ja-689426 p4's profile text, which is no title and is dropped, see `weakColumns`). */
const WEAK_RUBY = 0.55; // not tuned: RUBY_BESIDE.narrower of ocr.ts, reused
/** A recovered column that holds this many kept text boxes wider than furigana is no title but a block of text the detector found whole, whose weak pieces were the art between its lines: it is dropped. A whole count. Nearest pass (kept as a
 * title) 1 (the synthetic case of rules-title.test.ts: a title with one text box of its own; no corpus example), nearest fail 7 (lockbox ja-689426 p4: a profile's seven text lines, whose column grew to 1100 rows and was read as one block with the art
 * between them). None of the 512 sweep pages recovers a column at all (weakColumns found one on chainsaw-man p1 only, which holds none): the rule is out of reach of the sweep and ja-fix, so it rests on that one lockbox page and the test. */
const WEAK_TEXT = 2;
/**
 * Display lettering the detector cannot box (a vertical magazine title, 少年は渇望する…！: four distinct pieces at 0.15-0.32 (thirteen with copies), and a box of 0.47 for its furigana alone) is recovered from its weak
 * detections. Free-text boxes scoring `WEAK_FLOOR` to `TEXT_FLOOR` that lie in no kept box are first deduplicated like the detector's own (`DUP_IOU`, `DUP_CONTAIN`), then chained when their x extents agree
 * (`CLIP_PAIR`) and each is less than a column width from the next. A chain of `WEAK_VOTES` or more, at least `WEAK_WIDE` of the page wide and `tall`, is one text box over the column, as strong as its
 * strongest vote, and `growColumn` takes it to where its ink ends (the detector saw about half of this title: 548 of 1035 rows). A kept free box inside it that is no wider than `WEAK_RUBY` of the column is the title's furigana,
 * which the detector does find: dropped, since the column's reading and erase cover it (it was sent alone as '…' and lettered beside the unread title). A column that holds `WEAK_TEXT` kept boxes wider than that is no title: the detector found its text whole. Vertical columns only (a horizontal title is a
 * row the detector scores whole). Tests: rules-title.test.ts.
 */
export function weakColumns(img: Img, raw: Det[], kept: Det[]): Det[] {
  const W = img.width, distinct: Det[] = [];
  for (const d of raw.filter((d) => d.cls !== 0 && d.score >= WEAK_FLOOR && d.score < TEXT_FLOOR && !kept.some((k) => (k.cls === 0 ? inside(d.box, k.box) : overlap(d.box, k.box) >= SAME_BOX * area(d.box)))).sort((a, b) => b.score - a.score))
    if (!distinct.some((k) => iou(k.box, d.box) > DUP_IOU || overlap(k.box, d.box) >= DUP_CONTAIN * Math.min(area(k.box), area(d.box)))) distinct.push(d);
  const groups = sets(distinct.length);
  for (const [i, a] of distinct.entries()) for (const [j, b] of distinct.entries()) {
    const wa = a.box.x2 - a.box.x1, wb = b.box.x2 - b.box.x1;
    if (j > i && Math.abs(a.box.x1 - b.box.x1) + Math.abs(a.box.x2 - b.box.x2) <= CLIP_PAIR * Math.max(wa, wb) && Math.max(a.box.y1, b.box.y1) - Math.min(a.box.y2, b.box.y2) <= Math.min(wa, wb)) groups.join(i, j);
  }
  const out = new Map<number, { box: Box; votes: number; score: number }>();
  for (const [i, d] of distinct.entries()) {
    const g = out.get(groups.root(i));
    out.set(groups.root(i), { box: g ? union(g.box, d.box) : d.box, votes: (g?.votes ?? 0) + 1, score: Math.max(g?.score ?? 0, d.score) });
  }
  const titles = [...out.values()].filter((g) => g.votes >= WEAK_VOTES && g.box.x2 - g.box.x1 >= WEAK_WIDE * W && tall(g.box)).map((g): Det => ({ box: growColumn(img.data, W, img.height, g.box), cls: 2, score: g.score }));
  return titles.filter((c) => kept.filter((k) => k.cls !== 0 && inside(k.box, c.box) && k.box.x2 - k.box.x1 > WEAK_RUBY * (c.box.x2 - c.box.x1)).length < WEAK_TEXT);
}
async function detectChunk(env: Env, img: Img, y0: number, y1: number): Promise<Det[]> {
  const W = img.width, H = y1 - y0, step = Math.round(W * 0.75), th = Math.min(W, H), tops: number[] = []; // not tuned: geometry, tiles start 0.75 of their size apart
  for (let top = 0; ; top += step) {
    const t = Math.min(top, Math.max(0, H - W));
    tops.push(t);
    if (t + th >= H) break;
  }
  const raw: Det[] = [];
  await Promise.all(tops.map(async (t) => {
    const chw = new Float32Array(3 * 640 * 640);
    for (let py = 0; py < 640; py++) { // not tuned: model contract, the detector takes 640 x 640 pixels
      const row = (y0 + t + Math.floor((py * th) / 640)) * W;
      for (let px = 0; px < 640; px++) { // not tuned: model contract (as above)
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
  const atSeam = (b: Box) => seams.some((s) => Math.abs(b.y1 - s) <= SEAM_TOL || Math.abs(b.y2 - s) <= SEAM_TOL);
  const clipPair = (a: Box, b: Box) => (atSeam(a) || atSeam(b)) && Math.abs(a.x1 - b.x1) + Math.abs(a.x2 - b.x2) <= CLIP_PAIR * Math.max(a.x2 - a.x1, b.x2 - b.x1);
  const kept: Det[] = [];
  for (const d of raw.filter((d) => d.score >= (d.cls === 0 ? BUBBLE_FLOOR : TEXT_FLOOR)).sort((a, b) => b.score - a.score)) {
    // a seam-cut pair shares its x-extent and overlaps in y: two halves of one box, whatever share of each overlaps
    const same = kept.find((k) => k.cls === d.cls && (iou(k.box, d.box) > DUP_IOU || (clipPair(k.box, d.box) ? overlap(k.box, d.box) > 0 : overlap(k.box, d.box) >= DUP_CONTAIN * Math.min(area(k.box), area(d.box)))));
    if (same) { if (clipPair(same.box, d.box)) same.box = union(same.box, d.box); continue; }
    if (d.cls !== 0 && kept.some((k) => k.cls !== 0 && iou(k.box, d.box) > TWIN_IOU)) continue; // same line as both text_bubble and text_free
    kept.push(d);
  }
  const columns = weakColumns(img, raw, kept);
  return [...kept.filter((k) => k.cls === 0 || !columns.some((c) => overlap(k.box, c.box) >= DUP_CONTAIN * area(k.box) && k.box.x2 - k.box.x1 <= WEAK_RUBY * (c.box.x2 - c.box.x1))), ...columns];
}

/**
 * The detections of each chunk. A chunk shorter than a square tile (`side`: the image's width, the model's square) is squashed into one tile by `detectChunk`, and the cut that made it can
 * slice a balloon (a chunk edge is a seam the next tile never looks past). The model finds a big balloon in one aspect or the other (ja-b2 p18 #5 only in the square tile, 0.90,
 * and not in the squashed 1820 × 4102 one; p19's only in the squashed one), so such a chunk is detected a second time on a square tile reaching past it (memoised: neighbouring chunks share
 * it) and the two views are joined: a detection only the square view has (and whose centre the chunk holds) is added, a box of the chunk cut at its edge (within `SEAM_TOL`) is replaced by
 * the square view's box that is the same detection (`DUP_IOU`, `DUP_CONTAIN`: the whole one it is half of), the rest of the squashed view stands. No number of its own. Chunks as tall as the
 * square (every strip) are detected once, as before. Cost: one more tile per such chunk, shared between neighbours. Measured on the 58 ja-b2 pages (the 57 en-b2 share their
 * geometry; the sweep's 512 pages change on no other work), detector calls 158 → 273, a page's detection 2.1 → 3.4 s with a stub OCR; against HEAD no bubble of the 58 pages is lost
 * (a HEAD box with half its area in none of the new ones: 0) and 16 are new (looked at: 14 balloons or caption boxes, 2 marks on a shirt, score over 0.5). Sweep (512 pages): 27 pages differ,
 * all ja-b2, none elsewhere. Truth gate (40 pages): only ja-b2 p45 changes (a missed line found, one reading-order pair wrong). Square view alone: 14 of the 58 pages' bubbles lost (p19's too, in the suite), 16 found.
 * Tests: rules-detect.test.ts "a text box a chunk cut slices…" and "a bubble only the square view finds…" (both fail on HEAD).
 */
async function detectChunks(env: Env, img: Img, chunks: Box[]): Promise<Det[][]> {
  const side = Math.min(img.width, img.height), windows = new Map<number, Promise<Det[]>>();
  return Promise.all(chunks.map(async (c) => {
    const own = await detectChunk(env, img, c.y1, c.y2);
    if (c.y2 - c.y1 >= side) return own;
    const top = Math.min(c.y1, img.height - side), seen = await (windows.get(top) ?? windows.set(top, detectChunk(env, img, top, top + side)).get(top)!);
    const view = seen.filter((d) => centre(d.box)[1] >= c.y1 && (centre(d.box)[1] < c.y2 || c.y2 === img.height));
    const same = (a: Det, b: Det) => (a.cls === 0) === (b.cls === 0) && (iou(a.box, b.box) > DUP_IOU || overlap(a.box, b.box) >= DUP_CONTAIN * Math.min(area(a.box), area(b.box)));
    const cut = (d: Det) => (c.y1 > 0 && Math.abs(d.box.y1 - c.y1) <= SEAM_TOL) || (c.y2 < img.height && Math.abs(d.box.y2 - c.y2) <= SEAM_TOL);
    const kept = own.filter((d) => !(cut(d) && seen.some((w) => same(w, d))));
    return [...kept, ...view.filter((w) => !kept.some((d) => same(w, d)))];
  }));
}

/** What `stylised` calls ink and what it counts as a hue. `ink`: a pixel is ink when one of its channels differs from the box's median colour by more than this (not tuned: the pink and blue of the ko-strip-117 logo differ from their white
 * paper by 150 to 235, the logo's swash and glow by 30 to 60); `sat`: it has a hue when its channels spread by at least this (not tuned: that logo's two colours spread 140 and 150); no measured margin on either. `share`: each of two hues holds at least
 * this share of the ink; `conc`: and the two biggest of the six 60 degree bins hold at least this share of the coloured ink (a gradient spreads over many hues, a logo has two). Of the 5343 detector boxes of the 512 sweep pages 4 or fewer hold two hues at 0.02 and more (the sweep keeps the best pair's share per box): the 5 above the cut are
 * logos, the page's title in colour (ja-b1 p1 0.17, zh-b1 p1 0.17 and 0.42, ko-strip-116 p1 0.27: the 야간경비원 logo again, raw-review p1 0.31), the nearest boxes under it are art and lettering on art (ja-b1 p1 0.14, ko-strip-116 p7
 * 0.13, 0.11, 0.10, zh-soshiki-2 p40 0.10). Nearest pass 0.17 (+9.7% over the cut), nearest fail 0.14 (-9.7%), a continuum: THIN on both sides, no ja-fix box above 0.10 (ja-fix has no coloured title: nothing to tune on).
 * `conc` 0.65: held-out (467 pages, Jump 390 + lockbox 70 + known colour pages), the two-bin share of every box the share test drops: ko-strip-116/117 logos 1.00, raw-review stamp 0.99, zh-b1 title and stamp 0.93, the two cover subtitles 0.77 and 0.78, and lockbox ja-689426 p30's rainbow-glow book title 0.50 (a real title the share test alone dropped at 0.156). The cut sits in the gap 0.50 to 0.77: nearest pass 0.77 (+18%), nearest fail 0.50 (-23%). THIN on evidence count: one gradient page. No ja-fix box reaches the share test.
 * `colour` 0.6: and at least this share of the ink has a hue (a logo is coloured lettering; white or black lettering over coloured art is not). Measured on the colours the browser draws (the page's ICC profile applied: the held-out census decoded without it, and an Adobe RGB page's
 * blue art then spread under `sat`): every box the hue tests drop, ko-strip-116/117 logos 0.98 and 0.97, es-strip es-113/120 logos 0.98, zh-b1 p1 title 1.00, raw-review stamp 0.79, the cover subtitles 0.81 and 0.78, against lockbox eleceed-es-8 p10's white I KNOW NOTHING... with an orange
 * Spanish line over blue room art, 0.48 (story text the share test alone dropped). Nearest pass 0.78 (+30%), nearest fail 0.48 (-20%); THIN on evidence count (one failing box). The census pages hold no other ICC page with colour (b2's profile is grey). */
const LOGO = { ink: 90, sat: 70, share: 0.155, conc: 0.65, colour: 0.6 } as const;
/** A title logo (a webtoon's pink and blue 야간경비원 in a swash) is drawn lettering, not text to translate: the detector boxes it as a text box and as a bubble, and its glyphs read as a few of the words ("면 경비원"),
 * which were then lettered as a sentence. Dialogue, narration and captions are one pen colour (black or white, or one tint), so ink in two hues at least 120 degrees apart is a logo or art, and its boxes are dropped before any
 * reading: the logo stays as drawn. A one-colour logo (a red SPY×FAMILY with a small green ×) is not told this way. */
export const stylised = (img: Img, b: Box): boolean => {
  const W = img.width, x1 = Math.max(0, Math.round(b.x1)), y1 = Math.max(0, Math.round(b.y1)), x2 = Math.min(W, Math.round(b.x2)), y2 = Math.min(img.height, Math.round(b.y2));
  const med = (k: number) => { const v: number[] = []; for (let y = y1; y < y2; y += 2) for (let x = x1; x < x2; x += 2) v.push(img.data[(y * W + x) * 4 + k]!); return median(v); };
  const bg = [med(0), med(1), med(2)], hues = new Array<number>(6).fill(0);
  let ink = 0;
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) {
    const o = (y * W + x) * 4, r = img.data[o]!, g = img.data[o + 1]!, c = img.data[o + 2]!, hi = Math.max(r, g, c), lo = Math.min(r, g, c);
    if (Math.max(Math.abs(r - bg[0]!), Math.abs(g - bg[1]!), Math.abs(c - bg[2]!)) <= LOGO.ink) continue;
    ink++;
    if (hi - lo < LOGO.sat) continue;
    const d = hi - lo, h = (hi === r ? ((g - c) / d + 6) % 6 : hi === g ? (c - r) / d + 2 : (r - g) / d + 4);
    hues[Math.min(5, Math.floor(h))]!++; // h is in sixths of a turn: a bin per 60 degrees
  }
  const full = hues.map((n) => ink > 0 && n >= LOGO.share * ink);
  const [first = 0, second = 0] = [...hues].sort((a, b) => b - a), coloured = hues.reduce((a, b) => a + b, 0);
  return coloured >= LOGO.colour * ink && second + first >= LOGO.conc * coloured && full.some((a, i) => a && full.some((c, j) => c && Math.min((i - j + 6) % 6, (j - i + 6) % 6) >= 2));
};

/** A free text box is a margin strip of a book page (a publisher's column down the page edge: a Jump page's logo, issue number, blurb and release date are one detector box 73 x 1123 px of 870 x 1270; a zh-soshiki-2 ad strip is 66 x 1033 of 1114 x 1600)
 * when it is at least `span` of the page's height and at least `aspect` times as tall as wide. Its lettering is the publisher's, not the story's: the box and every text box inside it are never read, translated or erased, and stay `logos` ignore boxes. Book pages
 * only (`STRIP`): no webtoon was measured. A frame signal does not find it: `panelFrames` cuts the strip into slivers of its own (Jump p34: frames [20,79,71,434], [20,440,74,753], …, 73% of the strip's box inside them) and the ring round it is as flat as a title's (0.62 to 0.74).
 * `aspect`: 1165 detector boxes on 143 book pages (the suite, the 54 Jump and 70 lockbox pages that are book pages, and the 11 other stretched pages of fixtures/scratch/P9Margins/stretch2.jsonl; `fixtures/scratch/P9Strip/out/census2-*.json`): 2 pass (15.7: zh-soshiki-2 p39, a 66 x 1033 ad strip;
 * 15.4: Jump p34), nearest fail 9.5 (chainsaw-man p1 [1,210,110,1245], 21% below: a red display caption 少年は渇望する…! down the left edge, 0.815 of the page, art behind it: story lettering, translated), then 7.3 (the title column on its right, 0.567 of the page) and 7.8 (zh-soshiki-2 p6, 0.276).
 * The 512 OCR-sweep pages (2494 boxes on 407 book pages, `fixtures/scratch/P9Wall/census2-*.json`) add 16 passes, every one a publisher or scanlation column: 14 zh-soshiki-2 ad strips (12.3 to 16.6; 大好評発売中, 電撃, release dates) and the zh-b1 p3 and p140 group-credit columns (32.6, 32.7).
 * Below the cut there are ad strips too (zh-soshiki-2 p34's second column 11.3, p31 10.1, p29 9.4) and a screentone box with no text (p14, 11.1). They are still read, and the prompt keeps an ad as drawn, so a cut that misses one costs one junk item. The costly side is a story column cut as a strip, and the nearest one is chainsaw-man p1 at 9.5 (−21%); the next are ja-b1 p70's caption 頭がグラグラしがやる…… at 7.4 and zh-b1 p70 at 7.2.
 * The nearest pass is an ad at 12.3 (+2.5%), where either side is harmless. THIN on the costly fail side (one page). `span`: no box with an aspect of 12 or more is under 0.5 of the page (nearest pass 0.501, zh-soshiki-2 p5), so span decides nothing in the census; it is kept for a one-column vertical line of twelve or more characters, which is story text as tall and narrow as a strip but shorter than half a page. ja-fix (the tuning set) has no box anywhere near: its tallest is 0.344 of the page and
 * its narrowest 6.3 times as tall as wide. Held-out result: every pass is a validation page. Test: detection.test.ts "a free box that fills half a book page's height and is 12 times as tall as wide is a margin strip, kept as drawn". */
const MARGIN_STRIP = { span: 0.5, aspect: 12 };
/** A chunk's detections without its logos: the text boxes that are `stylised`, and the free ones that are a `MARGIN_STRIP` with every text box inside one (its logo, its issue number); and a bubble that held only those (the detector boxes a logo as a bubble too; a bubble with a text box of its own is kept: its art may be coloured, a food ad round a balloon). */
const withoutLogos = (img: Img) => (ds: Det[]): Det[] => {
  const bubbles = ds.filter((d) => d.cls === 0), isStrip = (d: Det) => d.cls !== 0 && !bubbleOf(d.box, bubbles) && img.height <= STRIP * img.width && d.box.y2 - d.box.y1 >= MARGIN_STRIP.span * img.height && d.box.y2 - d.box.y1 >= MARGIN_STRIP.aspect * (d.box.x2 - d.box.x1);
  const strips = ds.filter(isStrip), logos = ds.filter((d) => d.cls !== 0 && (stylised(img, d.box) || strips.some((s) => s === d || inside(d.box, s.box))));
  const held = (d: Det, texts: Det[]) => texts.some((t) => bubbleOf(t.box, bubbles) === d);
  return ds.filter((d) => (d.cls === 0 ? !held(d, logos) || held(d, ds.filter((t) => t.cls !== 0 && !logos.includes(t))) : !logos.includes(d)));
};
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
 * are kept: those are real laughs and gasps. Only free text is tested (`applyReply`): a bubble is dialogue, and a breath
 * the model spelled "Fuu…♥" or a cut-off "Sa—♥" is still its line (dropped, the bubble kept its Japanese: ja-fix p17's four breaths, p24).
 * No length floor is needed: a spelling of one letter (a i u e o n) is always such a voiced letter, so it never passes the last test.
 */
const romanized = (src: string, en: string) => {
  const flat = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "").replace(/(.)\1+/g, "$1"), r = flat(romajiOf(src) ?? "");
  return r === flat(en) && /[^haeionum]/.test(r);
};
/**
 * A source line cut off by a small ッ/っ (optionally followed by ! ? and a closing quote or bracket) ends in a dash, not an
 * ellipsis: the trailing "…" / "..." / "‥" of its English (with any ! ? after it) becomes "—". English without a trailing
 * ellipsis, and sources whose ッ is followed by a heart (a gasp), are left alone, and so are lines made only of vocal
 * sounds (はぁッ, んっ, おおおっ): a breath or gasp is not a broken sentence, only a kanji or a non-vocal kana is words.
 */
export const cutOffDash = (src: string, en: string) => // not tuned: \.{3,} is three dots, an ellipsis
  /[ッっ][!?！？]*[」』"”’）)\]]*$/u.test(src.trimEnd()) && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(src.replace(/[あいうえおぁぃぅぇぉアイウエオァィゥェォんンはひふへほハヒフヘホっッゃゅょャュョーｰ〜～]/gu, ""))
    ? en.replace(/\s*(?:…|‥|\.{3,})+(?=[!?！？]*\s*$)/u, "—") : en;
/** `boxy` calls a bubble box a rectangular caption frame when all four corner squares are mostly the box's median luminance: a pixel counts when it is within `BOXY_LUMA` levels
 * (of 255) of that median, a square when `BOXY_SHARE` of its pixels count. An ellipse covers at most π/4 of its box, so its corners are paper and score near 0. Passes at 0.9 and more of
 * the poorest corner. Of 466 bubble boxes on 71 probed pages 39 pass and 427 fail, and the shares run on with no gap (…0.889 0.889 0.889 0.893 0.899 | 0.902 0.909 0.910 0.929…): nearest pass
 * 0.9025 (0.3% above: ja-b2 p14), nearest fail 0.8994 (0.1% below: ja-fix p12): THIN on both sides and inside the ja-fix set, so 0.9 stays as inherited until ja-fix evidence and a
 * validation check say otherwise. ±10% of the luma level (36, 44) flips 1 of the 466 (ja-b1 p3: the poorest corner is 0.96 at 40 levels, 0.03 at 36). Tuning (ja-fix, 171 boxes): 24 pass,
 * 147 fail. Validation (295 boxes): 15 pass, 280 fail. Mutation: either number moves the sent text on 3 to 5 sweep pages and no suite page. Behaviour test: pipeline.test.ts "runs span rectangular
 * caption boxes only…" fails at a luma of 300 and at a share of 2 or below 0. Inherited (8772888), no tuning page recorded. */
const BOXY_LUMA = 40, BOXY_SHARE = 0.9;
/**
 * A rectangular frame (a caption box) fills its detector box into the corners; an elliptical balloon leaves them to the
 * panel (an ellipse covers at most π/4 of its box), and a tilted frame leaves them too. True when all four corner
 * squares are mostly the box's median luminance.
 */
const boxy = (px: Uint8Array | Uint8ClampedArray, W: number, b: Box) => {
  // not tuned: geometry, corner squares of 10% of the short side (at least 2 px) set 6% in (at least 3 px), clear of the outline
  const { x1, y1, x2, y2 } = round(b), side = Math.min(x2 - x1, y2 - y1), s = Math.max(2, Math.round(0.1 * side)), gap = Math.max(3, Math.round(0.06 * side));
  const lum = (x: number, y: number) => { const i = (y * W + x) * 4; return (px[i]! + px[i + 1]! + px[i + 2]!) / 3; };
  if (side < 12) return false; // not tuned: guard, a box under 12 px has no corner squares to sample
  const inner: number[] = [];
  for (let y = y1 + gap; y < y2 - gap; y += 3) for (let x = x1 + gap; x < x2 - gap; x += 3) inner.push(lum(x, y));
  const bg = median(inner);
  return [[x1 + gap, y1 + gap], [x2 - gap - s, y1 + gap], [x1 + gap, y2 - gap - s], [x2 - gap - s, y2 - gap - s]].every(([cx, cy]) => {
    let near = 0;
    for (let y = cy!; y < cy! + s; y++) for (let x = cx!; x < cx! + s; x++) near += +(Math.abs(lum(x, y) - bg) <= BOXY_LUMA);
    return near >= BOXY_SHARE * s * s;
  });
};
/** A caption box of fewer letters than this (any script) never opens or joins a run: a fragment of one to three letters ("はあ", "No") is its own item, not the head of a sentence that goes on in
 * the next box (`runsOf`). Passes at 4 or more. Of 92 caption parts on 39 probed pages 71 pass (nearest exactly 4 letters, 0%: ja-fix p3, kuaikan-853722 p1) and 21 fail (nearest 3 letters, 25% below: ja-fix p17,
 * kuaikan-853722 p1). The cut-off sits between two integers, so a letter is 25% and there is no finer margin. Tuning (ja-fix, 34 parts): 28 pass, 6 fail. Validation (58): 43 and 15. Mutation: 3 or 5 letters, or
 * none, changes no page (invisible on the suite); kept for its behaviour test (pipeline.test.ts "runs span rectangular caption boxes only…": fails at 0 and at 9 letters). Inherited (8772888). */
const RUN_MIN_LETTERS = 4;
/**
 * Runs: consecutive caption/narration boxes (rectangular frames or free text on a flat surface; never balloons, never
 * fragments under 4 letters) in reading order whose src does not end a sentence flow into the next one, so a sentence
 * spread over several boxes is translated and split as one. Maps item id → id of the run's first item; singletons absent.
 */
const runsOf = (parts: Part[]) => {
  const run: Record<number, number> = {};
  let q: Part | undefined;
  for (const p of parts) {
    if (!p.caption || (p.src.match(/\p{L}/gu) ?? []).length < RUN_MIN_LETTERS) continue;
    if (q && q.free === p.free && !RUN_END.test(q.src)) run[p.id] = run[q.id] ??= q.id;
    q = p;
  }
  return run;
};
/** A new glossary name is believed when `NAME_BLOCKS` (2) separate source blocks write it; a key with a title or suffix round the name (女帝ヴェグナリア) may
 * stand for its longest single-script run (the core) when that has `NAME_CORE_MIN` (3) characters. Over the 15 suite pages that reach the test: keys in 2 blocks
 * pass (5, nearest exactly 2: ja-b1 p37), keys in 1 block fail (24, 50% below: ja-fix p8, zh-soshiki-2 p6) or in none (2); of the 12 cores that reach the
 * length test 3 characters pass (4, nearest 0%: ja-fix p8, es-121 p1), 2 fail (33% below: zh-soshiki-2 p6) and 1. Integer counts: one block or one character is
 * 50% or 33% of the cut-off, so there is no finer margin. Tuning (ja-fix, 2 pages): one core passes at 3 (p8), one fails at 1 (p16), three names are written
 * once. Validation (13 pages): the same split. Mutation: invisible on the suite (1 or 3 blocks, 2 or 4 characters change no page); kept for pipeline.test.ts
 * "glossary names need two separate source occurrences…", which fails at 1 block and at a core of 2. Inherited (b20a7c1: ja-fix p79 against p35). */
const NAME_BLOCKS = 2, NAME_CORE_MIN = 3;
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
  const twice = (s: string) => blocks.filter((b) => b.includes(s)).length >= NAME_BLOCKS;
  const core = k.match(/[\p{Script=Katakana}ー]+|\p{Script=Hiragana}+|\p{Script=Han}+|\p{Script=Hangul}+|[\p{Script=Latin}\p{N}]+/gu)?.reduce((a, b) => (b.length > a.length ? b : a), "");
  return !!k && (twice(k) || (!!core && core.length >= NAME_CORE_MIN && twice(core)));
};

/** The longest run of one repeated character the model is sent; a longer run is cut to this many (a drawn stretch like いやああ…, 61 あ). RunInfra did not finish a reply for a page with a run of 61 (two attempts, HTTP 200, ~116 stream chunks, no end: the model most likely loops on the repeated text; the bytes were not kept, so that is unproved). Separates runs the model has answered from runs it has not: nearest pass 9 (a run of 9 in the 189 baseline-p8-alpha050a requests, the 62 other runs of 6+ are 6-8), nearest fail 61 (the only request with a run above 9, which is the failing page itself); 12 is 33% over the nearest pass. Tuning pages: none (p16 is the lockbox page that failed); held-out result: 0 of the 188 stored requests change. Test: rules-behaviour.test.ts "a long run of one character is sent cut to 12". */
export const MAX_RUN = 12;
const cutRuns = (s: string) => s.replace(new RegExp(`(.)\\1{${MAX_RUN},}`, "gsu"), (m, c: string) => c.repeat(MAX_RUN));

/** The translation prompt. Editing it asks the provider again (`PROMPT_ID`). */
const SYSTEM = `You translate manga and webtoon text (Korean, Japanese, Chinese including simplified/traditional, or Spanish) into natural, concise English, like a good scanlation.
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
  sfx: a sound effect drawn in the art outside bubbles, never translated or romanized (not "Rutsu", "Genko"). credit: text the publisher or scanlators printed over or around the story (scanlation credits, banners, logos, author credits, margin ads, next-issue notices); it stays as drawn. watermark: a site name or URL stamped on the page.
  sign: in-world text inside the story's setting (shop signs, street signs, newspapers, posters, labels, screens). It gets English; a book or series title in the story is lettered as a title, without 『』 or quote marks. Text the publisher printed over or around the story is credit, never sign, and stays as drawn: magazine banners and blurbs, series logos and title lettering, chapter/issue numbers in banners, author and artist credits, scanlation credits, margin ads, next-issue notices.
  noise: OCR garbage with no text of the page's language: stray marks, digits, a stray 1-2 letter fragment (oL, u, %). A bubble whose src has any words, kana, hanzi or hangul is never noise, however garbled. Free text of two or more kana, hanzi or hangul in a row is noise only when nothing the story could say reads that way (a credit, name tag, watermark or date stamp has its own kind or is noise); a free line that looks like a damaged thought or caption gets your best reading from the neighbouring lines, as a thought or narration, not noise.
  sfx, credit, watermark and noise get "en": "".
- Items marked "continues": true sit directly below the previous item, as the next line(s) of the same text block. Only when such an item continues the previous item's sentence, put the whole translation on the first id and give the continuing items "en": "" and "same_as": <that first id>. Every other item (each bubble, each separate box) keeps its own English and "same_as": null, even when a sentence runs from one box into the next: split it between them, each box translating only its own text, never repeating another's.
- Items sharing a "run" id are consecutive caption boxes in reading order: one sentence or several. Translate box by box: each item's English renders its own src and nothing of its neighbours' src. Never move a phrase, clause, subject or verb into the previous or next box to make the English read better, and never leave one of a box's own words to a neighbour. A box may be an incomplete fragment ("Not to friends…", "And thus the world…") or a whole sentence. Before answering, check each box's English against its own src.
- Answer exactly one item per input item, with the same id: a src of several sentences stays one item holding all its English; never split an item in two or join two.
- A src word followed by (kana) carries that word's furigana reading: use it to read names and unusual words, never copy the brackets or kana into the English.
Input JSON: {"glossary":{...},"previous":["<original OCR of earlier pages, context only>"],"items":[{"id","where","src","continues"?,"run"?}],"redo"?:[problems]}. If "redo" is present your previous reply broke those rules: answer all items again and fix them.
Output JSON only: {"items":[{"id":1,"kind":"speech","en":"...","same_as":null}],"glossary_add":{"<name exactly as written in src>":"<English spelling; gender; how others address them>"}}`;

/** The request's items: what the provider is asked to translate. */
const itemsOf = (parts: Part[]) => { const run = runsOf(parts); return parts.map(({ id, free, src, continues }) => ({ id, where: free ? "free" : "bubble", src: cutRuns(src), ...(continues ? { continues } : {}), ...(run[id] != null ? { run: run[id] } : {}) })); };
/** Which prompt a stored reply answered (FNV-1a of `SYSTEM`): a prompt edit asks the provider again, and the stores drop replies of other prompts. */
export const PROMPT_ID = [...SYSTEM].reduce((h, c) => Math.imul(h ^ c.codePointAt(0)!, 16777619) >>> 0, 2166136261).toString(16);
/** The key of a window's stored reply within its page (sha256 of the request items, the OCR text): never the model, the context or the extension version, so a new
 * model, a re-render or an update keeps the English and a changed reading asks again. */
const replyKey = async (parts: Part[]) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(itemsOf(parts)))))].map((b) => b.toString(16).padStart(2, "0")).join("");
async function translate(env: Env, parts: Part[], ctx: Context, redo: string[] = []): Promise<Reply> {
  const user = JSON.stringify({ glossary: ctx.glossary, previous: ctx.previous.slice(-SENT_LINES).map(cutRuns), items: itemsOf(parts), ...(redo.length ? { redo } : {}) });
  // the provider layer (hedging, retries, fallback) lives in providers.ts; an unusable reply is retried like a network error
  return complete(env.settings, SYSTEM, user, reply, env.log, env.temperature);
}

/** The page cut into full-width chunks at gutters (or quiet rows), so a chunk never slices a bubble. */
const chunksOf = (img: Img): Box[] => {
  const cuts = planCuts(gutterRows(img.data, img.width, img.height), img.height, undefined, undefined, (from, to, want) => quietRow(img.data, img.width, from, to, want));
  return cuts.slice(0, -1).map((y1, k) => ({ x1: 0, y1, x2: img.width, y2: cuts[k + 1]! }));
};

/** The edge bands of `watermarks`: a text box starting left of 12% of the page width, or ending right of 88%, is at the edge. There a stamp needs three repeats instead of four and may be 0.4 W wide instead of
 * 0.25 W (`WM_REPEAT`, `STAMP_W`), and its column is carved out of the ignore band (`CARVE_REACH`). Two numbers, 88% is not 100 - 12. Inherited, not tuned. Only strips decide it (`STRIP`); every ja-fix
 * page is a book page, so no ja-fix evidence. On the 116 strip pages the nearest left pass starts at 0.1200 W (es-113 p16, 0.02% inside the cut-off), the nearest left fail at 0.1207 (es-120 p2, 0.6% outside); right: pass ends at
 * 0.8804 W (es-112 p3, 0.04%), fail at 0.8800 (es-114 p15, under 0.01%): THIN, 298 / 128 left and 1798 / 1071 right boxes within 10%. Mutation: left 0.108 / 0.132 change 1+ page (1 sent text each), right 0.792 / 0.968 change
 * 4+ / 19+ pages, no edge band changes 32+ of 386 / 29+ of 450 pages (junk crops of the vertical stamp column), truth 0 of 40; verdicts unclear. */
const EDGE = { left: 0.12, right: 0.88 };
/** The widest a stamp may be, as a share of the page width: 0.4 at the edge, 0.25 elsewhere (`stampShape`; a wider box is dialogue or a banner, not a repeated stamp). Strips only. Edge: nearest pass 0.3996 (es-120 p3,
 * 0.1% below the cut-off), nearest fail 0.4010 (es-114 p16, 0.2% above); inner: nearest pass 0.2496 (es-112 p9, 0.2%), nearest fail 0.2521 (es-113 p15, 0.8%): THIN, 200 / 140 edge and 128 / 76 inner boxes within 10% on 116
 * strips. No ja-fix evidence (no strip). Mutation: edge 0.36 and 0.44 each change 1 page, no width limit changes 33+ of 519 pages (the vertical TEMPLESCANESP.NET stamp read as junk 'a' / '•': 2 worse examples), truth 0 of
 * 40; inner 0.225 changes 1 page, 0.275 none, no limit 5+ of 468.
 * `inner` also bounds the stamps that make an edge column (`watermarks`): a wider stamp (0.35-0.36 W, the three credit lines of korean-117 p4, which made a column over the balloons x 15-307 of the whole strip) has only its own box. Real pages: that page is the one fail (0.35 W, +40%); no real page's column was measured between 0.04 and 0.35 W (synthetic test: 0.24 W keeps the column, 0.35 W drops it); all 184 phase-8 pages otherwise render unchanged. */
const STAMP_W = { edge: 0.4, inner: 0.25 };
/** Boxes of one signature (`sig`: position and height on a coarse grid) that make a stamp on a strip: three at the edge, four mid-page (to avoid mistaking similarly sized dialogue for credits), one for a tall line hugging the
 * edge (`STAMP_TALL`; the box counts itself, so that test cannot fail: a tall edge line needs no repeat). Strips only, no ja-fix evidence. Edge: nearest pass 3 repeats (ko-strip-116 p4, at the cut-off: 21 boxes pass, 9 of them at
 * exactly 3), nearest fail 2 (es-118 p3, 33% below). Mid-page: no box on any of 61 strips reaches 4, the highest is 2 (es-112 p23, 50% below): never in band, kept because only this count drops a stamp repeated down the middle of a strip
 * (synthetic test "on a strip a narrow edge stamp needs three repeats, a mid-page one four"). Mutation: edge 2 changes 4+ of 9 pages in band (6 worse examples: real captions lost), 4 changes 1+ of 2; tall 2 changes 19+ of 56 pages
 * (vertical stamp crops read as junk 'a' '•' 'e'), no tall rule 26+ of 59 (truth 0 of 40 each). */
const WM_REPEAT = { edge: 3, inner: 4, tall: 1 };
/** An edge box taller than this many widths is a tall vertical line, a stamp on its own (`WM_REPEAT.tall`): webtoon dialogue is horizontal. Nearest pass 3.047 widths (es-114 p12, 1.6% above the cut-off), nearest fail 2.511
 * (es-114 p9, 16% below). Strips only: 507 boxes pass, 795 fail over 115 strips, 9 within 10% (all pass side: THIN there). No ja-fix evidence (no strip). Mutation: 2 changes 4+ of 5 pages in band (drops junk readings on non-Latin art,
 * once prepends 'latin' to a correct bubble: 3 neutral, 1 worse), 4 changes 4+ of 5 (crops only), no tall rule 24+ of 59 (truth 0 of 40 each). */
const STAMP_TALL = 3;
/** The carve of a stamp column: a text row is cut out of it (its rows stay un-ignored) when its own detected box enters the column and is wider than the column by more than this many px: wide text can cross the column,
 * a stamp cut by a chunk edge stays inside it. Nearest fail 19.7 px wider (es-114 p8, 1.6% below the cut-off), nearest pass 26.3 (es-114 p9, 32% above; the mutation pass saw 20.4 on es-116 p4, 2.0%: THIN; a whole-page probe does not reproduce it).
 * No ja-fix evidence (no strip), 111 pass / 30 fail over 25 probed strips. Mutation: 18 and 22 change no page, no carve changes 1 of 61 (a sent text). */
const CARVE_REACH = 20;
// not tuned: geometry, the column is the stamps' box widened by 4 px each side and a carved row is spared 8 px above and below
const CARVE_PAD = 4, CARVE_ROW = 8;
/**
 * Repeated narrow text is a watermark. A tall vertical line hugging the page edge is one on its own (webtoon
 * dialogue is horizontal; left/right stamps differ in size, so they never matched); other edge stamps need three
 * matches; middle-page stamps need four to avoid mistaking similarly sized dialogue boxes for credits. Keep exact
 * middle boxes; edge columns are ignored full-height (stamps cut by chunk boundaries go undetected) except on rows of
 * detected text reaching past the column, whose glyphs can cross it. A cut stamp stays inside its column, so it never
 * opens a gap. `ignore`: the boxes growth and erasing skip; `texts`: every non-stamp text box of the page.
 */
export function watermarks(dets: Det[], W: number, H: number) {
  const sig = (b: Box) => `${Math.round((b.x1 / W) * 20)},${Math.round((b.x2 / W) * 20)},${Math.round(((b.y2 - b.y1) / W) * 5)}`; // not tuned: signature grid, 1/20 of the width across and 1/5 of the width high
  const atEdge = (b: Box) => b.x1 < W * EDGE.left || b.x2 > W * EDGE.right;
  const stampShape = (b: Box) => b.x2 - b.x1 < W * (atEdge(b) ? STAMP_W.edge : STAMP_W.inner);
  const sigCount: Record<string, number> = {};
  for (const d of dets) if (d.cls !== 0 && stampShape(d.box)) sigCount[sig(d.box)] = (sigCount[sig(d.box)] ?? 0) + 1;
  const isWatermark = (d: Det) =>
    H > STRIP * W && d.cls !== 0 && stampShape(d.box) && sigCount[sig(d.box)]! >= (!atEdge(d.box) ? WM_REPEAT.inner : d.box.y2 - d.box.y1 > STAMP_TALL * (d.box.x2 - d.box.x1) ? WM_REPEAT.tall : WM_REPEAT.edge);
  const wm = dets.filter(isWatermark).map((d) => d.box);
  const ignore: Box[] = wm.map(round);
  const texts = dets.filter((d) => d.cls !== 0 && !isWatermark(d)).map((d) => d.box);
  // the column is a narrow stamp's (what a chunk edge cut): a wider one, a credit line set across the page, is ignored by its own box and never widens a column over the art and balloons beside it
  const narrow = wm.filter((b) => b.x2 - b.x1 < W * STAMP_W.inner);
  for (const side of [narrow.filter((b) => b.x1 < W * EDGE.left), narrow.filter((b) => b.x2 > W * EDGE.right)]) {
    if (!side.length) continue;
    const x1 = Math.max(0, Math.round(Math.min(...side.map((b) => b.x1)) - CARVE_PAD)), x2 = Math.min(W, Math.round(Math.max(...side.map((b) => b.x2)) + CARVE_PAD));
    let y1 = 0;
    // carve only rows of wide text whose own detected box enters the column; nearby text leaves the stamps alone
    const reach = texts.filter((t) => t.x2 - t.x1 > x2 - x1 + CARVE_REACH && t.x1 < x2 && t.x2 > x1);
    for (const t of reach.sort((a, b) => a.y1 - b.y1)) {
      if (t.y1 - CARVE_ROW > y1) ignore.push({ x1, y1, x2, y2: Math.round(t.y1 - CARVE_ROW) });
      y1 = Math.max(y1, Math.round(t.y2 + CARVE_ROW));
    }
    if (y1 < H) ignore.push({ x1, y1, x2, y2: H });
  }
  return { isWatermark, ignore, texts };
}

const inside = (t: Box, b: Box) => { const [x, y] = centre(t); return x > b.x1 && x < b.x2 && y > b.y1 && y < b.y2; };
// Joined lobes' boxes overlap: pick the bubble covering the largest share of `t` (ties: smaller bubble)
const bubbleOf = (t: Box, bs: Det[]) =>
  bs.filter((b) => inside(t, b.box)).sort((a, b) => overlap(t, b.box) / area(t) - overlap(t, a.box) / area(t) || area(a.box) - area(b.box))[0];
/** The share of a detected bubble's size cut from every side before the bubble is read whole, so the drawn outline is not read as a glyph: an empty bubble (`regionsOf`) and the re-read of a short reading (`readPage`, twice). One value, three
 * sites. A size, not a pass/fail, so there is no nearest pass or fail. Inherited, not tuned. Mutation: 0.09 changes crops on 147+ of 259 pages in band (3 worse examples: outline or junk read, 3 neutral, the 2 on ja-fix neutral), 0.11 the same
 * pages (truth 0 of 40 each), no inset 147+ (truth 1 of 40). Test: rules-detect.test.ts "a bubble the detector found with no lettering box in it is read over its middle 80%". */
const BUBBLE_INSET = 0.1;
/** A chunk's text boxes in reading order, each in a bubble grown over the glyphs it cuts (`growGlyphs`), plus a detected bubble with no text box in it read whole (inset past its outline): the detector
 * missed the lettering of short shouts in jagged bubbles ("¡KYAAT...!"), which then stayed untranslated. */
const regionsOf = (img: Img, ds: Det[], isWatermark: (d: Det) => boolean, ignore: Box[]) => {
  const texts = ds.filter((d) => d.cls !== 0 && !isWatermark(d)), bubbles = ds.filter((d) => d.cls === 0);
  const empty = bubbles.filter((d) => !texts.some((t) => bubbleOf(t.box, bubbles) === d)).map((d): Det => ({ box: inset(d.box, BUBBLE_INSET), cls: 1, score: d.score }));
  const whole = texts.map((d): Det => {
    const box = bubbleOf(d.box, bubbles) ? growGlyphs(img.data, img.width, img.height, d.box, ignore) : d.box;
    return box === d.box ? d : { ...d, box, cut: d.box };
  });
  return [...whole, ...empty].sort((a, b) => a.box.y1 - b.box.y1 || a.box.x1 - b.box.x1);
};

/** The OCR crop's margin: `CROP_MARGIN` of the box's short side, at least `CROP_PAD_MIN` px. The detector's box can stop a few px short of the lettering and OCR takes ink touching the crop's edge for outline (a fixed 6 px read two clean
 * vertical bubbles as 2-3 stray glyphs). Sizes, not pass/fail, so no nearest pass or fail (crops folder: before / after examples). Mutation: 0.135 changes the crops of 224+ of 577 pages (6 examples: 3 better, 2 neutral, 1 worse, none on ja-fix;
 * truth 7 of 40 pages), 0.165 the same pages (truth 8 of 40), a fixed 6 px margin is significantly worse on the truth gate (truth 9 of 40, CER +0.2 [0.1, 0.5]); a floor of 5 or 7 px changes 46+ / 70+ pages (5 examples: 1 better, 2 neutral,
 * 2 worse; truth 1 of 40), none 46+. Tuning (ja-fix): none recorded; inherited from the first reader. Test: detection.test.ts "OCR crops carry a margin proportional to the box's short side". */
const CROP_MARGIN = 0.15, CROP_PAD_MIN = 6;
/** A text box that the OCR margin of another one (`crop`) takes in for at least this share of its area, and that lies mostly outside that other box, is lettering of its own (read, translated and lettered on its own): it is not part of the margin's
 * paper. Of the neighbours the 15% margin reaches on the 512 sweep pages (a share over 0.02: ~700 pairs, a continuum down to 0) 2 take in 0.78 and more (zh-soshiki-2 p5 0.83, p10 0.92), the nearest fail is 0.68 (zh-soshiki-2 p9, -12.8%) then 0.65 (ja-b2
 * p13), 0.63 (kuaikan p10), 0.60 (zh-soshiki-2 p31); the logo this was made for (spyxfamily p3: the 34 px margin of a 226 px logo holds 0.86 of the banner and 0.94 of the tagline) is a jump page outside the sweep. Nearest pass 0.83 (+6.4%): THIN, a validation
 * page decides it; ja-fix has no neighbour above 0.45 (p55). The cut sits in the widest gap of the data (0.68 to 0.83). Tried, and worse: ending the margin at the neighbour's edge (the crop then has another size: with this share 41 sweep pages differ and the page language flips on 3, with "a box within 6 px" 174 pages and 515 crops, mostly lines of one bubble);
 * painting over changes the pixels of 2 crops and no crop's size. */
const CROP_NEIGHBOUR = 0.78;
/** The pixels of `b` plus a margin, for OCR, and the margin's origin. The detector's box can stop a few px short of the lettering, and the
 * OCR takes ink touching the crop's edge for outline: the margin is 15% of the box's short side (a fixed 6 px read two clean vertical
 * bubbles as 2-3 stray glyphs). In the margin, a text box of `others` that it takes in (`CROP_NEIGHBOUR`) is painted over with the crop's border colour: a big logo's 34 px took in the banner above and the tagline below, which
 * were read with it and lettered as one text. `cut`: the detector's box of a `b` that `growGlyphs` grew over glyphs: the margin is measured on it, and a side the box grew on has the floor `CROP_PAD_MIN` only, since the box ends at the glyph's ink there (a 15% margin of a
 * big lettering box took in the top of the lettering below it: ja-b2 p17 read 'E|2|e' for 見つけ). */
const crop = (img: Img, b: Box, others: Box[] = [], cut: Box = b): [Img, number, number] => {
  const W = img.width, H = img.height, pad = Math.max(CROP_PAD_MIN, Math.round(CROP_MARGIN * Math.min(cut.x2 - cut.x1, cut.y2 - cut.y1))), side = (grown: boolean) => (grown ? CROP_PAD_MIN : pad);
  const x1 = Math.max(0, Math.round(b.x1) - side(b.x1 < cut.x1)), y1 = Math.max(0, Math.round(b.y1) - side(b.y1 < cut.y1));
  const x2 = Math.min(W, Math.round(b.x2) + side(b.x2 > cut.x2)), y2 = Math.min(H, Math.round(b.y2) + side(b.y2 > cut.y2)), w = x2 - x1, h = y2 - y1;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) data.set(img.data.subarray(((y1 + y) * W + x1) * 4, ((y1 + y) * W + x2) * 4), y * w * 4);
  const padded: Box = { x1, y1, x2, y2 };
  const taken = others.filter((n) => !sameBox(b, n) && overlap(b, n) < 0.5 * area(n) && overlap(padded, n) >= CROP_NEIGHBOUR * area(n));
  if (taken.length) {
    const frame: number[][] = [[], [], []];
    for (let x = 0; x < w; x++) for (const y of [0, h - 1]) for (let k = 0; k < 3; k++) frame[k]!.push(data[(y * w + x) * 4 + k]!);
    for (let y = 1; y < h - 1; y++) for (const x of [0, w - 1]) for (let k = 0; k < 3; k++) frame[k]!.push(data[(y * w + x) * 4 + k]!);
    const bg = frame.map((v) => median(v));
    for (const n of taken) for (let y = Math.max(y1, Math.floor(n.y1)); y < Math.min(y2, Math.ceil(n.y2)); y++) for (let x = Math.max(x1, Math.floor(n.x1)); x < Math.min(x2, Math.ceil(n.x2)); x++) {
      if (x >= b.x1 && x < b.x2 && y >= b.y1 && y < b.y2) continue; // the box's own pixels stay
      data.set(bg, ((y - y1) * w + (x - x1)) * 4);
    }
  }
  return [{ data, width: w, height: h }, x1, y1];
};
/** `lineStrips` cuts a box only when it is at least this many times wider than tall (a tall narrow box is vertical columns, which the recognizer reads). Nearest pass 2.000 (kuaikan-853722 p7, a 76 x 38 box: at the cut-off), nearest fail 1.968
 * (kuaikan p2, 1.6% below): THIN, both Chinese validation pages (1 / 2 boxes within 10%). Tuning (ja-fix): 30 boxes pass, 1094 fail, none within 10% (nearest pass 2.23 on p21, nearest fail 1.64 on p26). Mutation: 1 changes 22+ of 89 pages in band (6 worse
 * examples: electric 電撃 and さっ / てっ crops lose or garble correct readings), 3 changes 11+ of 37 (truth 2 of 40), no ratio test 156+ of 418 (truth 5 of 40, CER +5.9 [0.9, 13.0]: significantly worse). */
const LINES_WIDE = 2;
/** A pixel is ink when its grey differs from the box's median grey by more than this. Pixel values are continuous, so many lie on both sides: on the 6 ja-fix pages with wide CJK boxes 16600 ink / 20566 non-ink pixels lie within 10% of it, on the
 * validation pages 792082 / 193538 (THIN per pixel; the rows decide by `LINE_INK_PX` pixels). Mutation: 90 changes 6+ of 77 pages in band (4 examples: 1 better, 2 neutral, 1 worse; the worse and one neutral on ja-fix), 110 changes 3+ of 77 (2 worse; 一般
 * becomes ー般 and a 戦乙女 title degrades), no ink test 15+ of 77 (truth 1 of 40; truth 0 of 40 at 90). Not moved. */
const LINE_INK = 100;
/** A row is part of a line when at least this many of its pixels are ink (`LINE_INK`); fewer ends the line. Whole numbers: rows of exactly 3 ink pixels (nearest pass, kuaikan p5 and ja-fix p44: at the cut-off) and of 2 (nearest fail, 33% below) both occur in
 * the wide CJK boxes (ja-fix 4130 rows pass / 4036 fail, 20 / 16 at 3 or 2 within 10%; validation 28497 / 27994, 240 / 183). Mutation: 2 changes 10+ of 43 pages in band (6 examples: 2 better, 3 neutral, 1 worse: a dropped 人 returns, a trailing dot of
 * 'EXPRIMIAN...' is lost), 4 changes 3+ of 40 (truth 0 of 40), no ink floor 15+ of 78 (truth 2 of 40). */
const LINE_INK_PX = 3;
/** A line is at least this many rows tall: shorter runs of ink are specks, not lines. Nearest pass 8 rows (kuaikan p7, at the cut-off), nearest fail 7 (b2 p10, kuaikan p5: 12.5% below): THIN. ja-fix: 91 runs pass, 3 fail (nearest pass 23 rows, fail 1 row: no
 * run near 8). Mutation: 7 and 9 change no page in band (0 of 4, 0 of 3), no height floor 3+ of 30 (6 examples: 4 better, 1 neutral, 1 worse: a Chinese bubble scrambled; truth 1 of 40). */
const LINE_MIN_H = 8;
/** The lines of one box are alike when none is shorter than `min` or taller than `max` times their median height; otherwise the box is not lines at all (a title beside a paragraph, a stamp over art). min: nearest pass 0.532 (b2 p12, 6.5% above
 * the cut-off), nearest fail 0.197 (kuaikan p5, 61% below); ja-fix: 80 lines pass, none fail, nearest 0.81 (p88). max: nearest pass 1.72 (ja-fix p88, 14% below), no line on any page is above 2: the fail side never occurs (synthetic test "the lines of
 * one box are alike when none is under half or over twice the median height"). Mutation: min 0.55 changes 1 of 1 page in band (2 sent texts, 2 neutral examples), no min test 3+ of 4 (truth 1 of 40; invents '17mm 0000' on window art, drops a junk '5');
 * max 1 changes 5+ of 29 (4 better, 1 neutral, 1 worse: longer merged crops read full multi-line bubbles, one Japanese line no longer read; 1 better and 1 worse on ja-fix), max 3 none. */
const LINE_ALIKE = { min: 0.5, max: 2 };
/** A wide box of CJK text is horizontal lines (an afterword, a caption), but the recognizer reads a block of tight
 * lines as stacked vertical columns and returns garbage for it. Its lines are cut at the blank rows between them and
 * each read alone. Returns nothing unless the box holds ≥2 lines of alike height. */
export const lineStrips = (img: Img, d: Det): Det[] => {
  const W = img.width, H = img.height, x1 = Math.max(0, Math.round(d.box.x1)), y1 = Math.max(0, Math.round(d.box.y1)), x2 = Math.min(W, Math.round(d.box.x2)), y2 = Math.min(H, Math.round(d.box.y2));
  if (x2 - x1 < LINES_WIDE * (y2 - y1)) return [];
  const grey = (x: number, y: number) => { const i = (y * W + x) * 4; return (img.data[i]! + img.data[i + 1]! + img.data[i + 2]!) / 3; };
  const sample: number[] = [];
  for (let y = y1; y < y2; y += 2) for (let x = x1; x < x2; x += 2) sample.push(grey(x, y)); // not tuned: geometry, the median grey is taken on every second pixel
  const bg = median(sample), runs: [number, number][] = [];
  let start = -1;
  for (let y = y1; y <= y2; y++) {
    let ink = 0;
    if (y < y2) for (let x = x1; x < x2; x++) if (Math.abs(grey(x, y) - bg) > LINE_INK) ink++;
    if (ink >= LINE_INK_PX && start < 0) start = y;
    else if (ink < LINE_INK_PX && start >= 0) { if (y - start >= LINE_MIN_H) runs.push([start, y]); start = -1; }
  }
  const med = median(runs.map(([a, b]) => b - a));
  // not tuned: `runs.length >= 2` is the definition of "lines" (one run is the whole box, there is nothing to cut); with the box holding one line the cut is the box trimmed to its ink rows, which only moved crops (L409.lines -1: 2 worse examples)
  return runs.length >= 2 && runs.every(([a, b]) => b - a >= LINE_ALIKE.min * med && b - a <= LINE_ALIKE.max * med) ? runs.map(([a, b]): Det => ({ box: { x1, y1: a, x2, y2: b }, cls: d.cls, score: d.score })) : [];
};

const letters = (s: string) => (s.match(/\p{L}/gu) ?? []).length;
const hangul = (s: string) => (s.match(/\p{Script=Hangul}/gu) ?? []).length;
/** A reading is Latin when fewer than this share of its letters are Hangul. Asked only when no language was voted (every probe read nothing) and the page was read as Korean first: a Latin page then reads as at most a few stray Hangul glyphs. Five
 * pages reach it, none within 10%: nearest pass share 0.015 (es-114 p13, 95% below the cut-off), nearest fail 0.5 (ja-fix p29, 67% above), also fail 1.0 (ja-b1 p4: a lone 공). ja-fix: 3 pages (1 Latin, 2 Korean-looking, nearest fail p29), validation 2.
 * Mutation: no Hangul test (every reading Latin) changes 1 of 2 pages in band (a stray 들 invented on a Japanese sound effect, worse; a junk 'd' removed, better: both on ja-fix), 0.27 / 0.33 no page. Never in band: synthetic test "with no language
 * voted a reading whose letters are under 30% Hangul is read as Latin". No letter at all is not Latin: 0 < 0 * 0.3 is false. */
const HANGUL_SHARE = 0.3;
const latinLooking = (s: string) => hangul(s) < letters(s) * HANGUL_SHARE;
/** A reading is fragments when its words of three or more letters hold at most this share of its letters ("V / É -ESP E" for "¡E-ESPERA...!": the box covered half the lettering); Korean words are too short for it, so only Latin pages ask. Nearest pass 0.600
 * (ja-b1 p95, at the cut-off), nearest fail 0.615 (es-121 p2, 2.6% above; es-114 p9 0.625, 4.2%): THIN, validation only (ja-fix: 3 readings pass, 6 fail, nearest fail 0.90 on p1). Validation (corpus): 12 / 13 within 10%. Mutation: 0.54 changes 5+ of 10 pages in
 * band (a worse example: clear bubble text no longer read), 0.66 6+ of 22 (crops only), no test 19+ of 34 (3 worse examples: HIJO DE PERRA, MMM, YA BASTA lost; truth 0 of 40 each). */
const FRAGMENT_SHARE = 0.6;
// not tuned: guard, `l > 0`: an empty reading is not fragments (it has its own re-read below)
const fragmented = (s: string) => { const l = letters(s); return l > 0 && (s.match(/\p{L}{3,}/gu) ?? []).join("").length <= l * FRAGMENT_SHARE; };
/** With the series language known, a probe votes only with this many letters of its own: one or two stray glyphs read off art ("한\n안" off a Spanish page's artwork) are too weak a reading to overrule it. Reached on 8 suite pages (series known): all 32
 * probes pass, the nearest at exactly 3 letters (ko-strip-116 p2 in the suite's windows, at the cut-off; 4 letters in a whole-page probe), none fails, so the fail side is never in band; no ja-fix page has a series (so no ja-fix evidence). Mutation: 2 and 4 change no page. Kept, not deleted:
 * without it a two-glyph probe overrules the series (synthetic test "with the series language known a probe votes only with three letters of its own").
 * The same cut keeps a probed region's own reading against a page-language read that holds fewer letters (`readPage`): the passes are the Korean titles of es-121 p1 (5 letters), ko-strip-116 p1 (5) and
 * es-113 p1 (4, truth gate), the nearest fail is "비를" (2, es-114 p5: a free region of art, junk either way): 33% and 33% from the cut, validation only (no ja-fix page has one). */
const VOTE_LETTERS = 3;
/** The page language: each probe (`lang`: the language its region's text reads as; `letters`: of that reading, which a Chinese probe brings itself, it comes back as a bare id) votes with the confidence mass of its reading (`OcrResult.mass`:
 * the sum of its characters' probabilities, so how much was read and how surely), not with its region's area: a big region of art that a recognizer reads as
 * a few unsure letters is no evidence against a small one read confidently in another script. With the series
 * language known, one or two stray glyphs read off art ("한\n안" from a Spanish page's artwork) are too weak a reading to overrule it.
 * Nothing readable: the series language, else undefined. */
export const languageVote = (probes: { lang: string; mass: number; letters: number }[], series?: Lang): Lang | undefined => {
  const votes: Partial<Record<Lang, number>> = {};
  for (const p of probes) if (LANGS.includes(p.lang) && (!series || p.letters >= VOTE_LETTERS)) votes[p.lang as Lang] = (votes[p.lang as Lang] ?? 0) + p.mass;
  return (Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0] ?? series) as Lang | undefined;
};
const key = (b: Box) => `${b.x1},${b.y1},${b.x2},${b.y2}`;

/** The languages whose lettering a page language's recognizer can read: the Latin one only Latin, the Korean one Hangul and Latin, the CJK one kana, Han and Latin. A region of another script it
 * reads as a few stray Latin letters ("i" for a Korean title on a Spanish page), where its own probe read it with the recognizer that knows the script. */
const READS: Record<Lang, Lang[]> = { latin: ["latin"], korean: ["korean", "latin"], japanese: ["japanese", "chinese", "latin"], chinese: ["japanese", "chinese", "latin"] };
/** How many of the largest regions (by box area) are asked which language their text is; they vote with the mass of their reading (`languageVote`). A count, not a measurement of a page: no nearest pass or fail. Mutation: 2 changes 210+ of 619 pages (5 neutral
 * examples), 4 changes 201+ (truth 0 of 40 each). Not tuned. Test: "only the three largest regions probe the page language". */
const PROBES = 3;
/** On a page that is not Latin, a reading of this many letters or fewer inside a bubble is read again over the bubble (`BUBBLE_INSET`: a lone "아" for a longer "…아니"); the re-read is kept only if it has more letters. Letters are whole numbers, so the margin is a
 * step: nearest pass 2 (ja-b1 p103, ja-fix p32: at the cut-off), nearest fail 3 (50% above). Tuning (ja-fix): 78 readings pass, 529 fail, 40 of the passes at 2; validation (corpus): 259 / 1709, 121 within 10%. Mutation: 1 changes 76+ of 174 pages in band (5 worse examples:
 * correct crops dropped), 3 changes 45+ of 211, none 123+ of 218 (truth 0 of 40 at ±1, 1 of 40 with none). The keep test (`letters(alt) > letters(read)`) compares two measured counts; one more letter was the only test tried (10% mutant: 3 unclear examples, 2 on ja-fix). */
const SHORT_READING = 2;
/**
 * OCR needs no story context, so every region is read now, in parallel (the background runs it in its worker pool); translation stays
 * in order. Language: the three largest regions are each asked which language their text is ("auto": all three recognizers read the crop
 * and the one reading it most confidently wins, see ocr.ts) and vote with the confidence mass of that reading. Nothing readable in them (a page of sound effects,
 * a one-word page): the language of the previous pages (`env.lang`), else Korean first: Latin when what it read has no Hangul, Korean when it has `VOTE_LETTERS` Hangul letters, and none when
 * it has fewer (`lang` undefined, read as Korean: a lone stray glyph says nothing of the language, and a reading of it that was `faint` is dropped as scribble at any crop size). A text box in a bubble that reads as fragments, or Korean of one or two syllables ("…아니" read as "아"), is read again as the
 * whole bubble interior (and `regions` then holds that box), kept if that finds more letters. A probed region whose script the page language's recognizer cannot read (`READS`: a Korean title on a Spanish page) keeps its probe's
 * reading when the page-language read of it holds fewer letters; so does a region nobody probed that read nothing, if it asks and answers as another language. A Chinese probe has no reading of its own ("auto" answers the bare id): such a region
 * is read as Chinese, and kept on the same terms. A crop whose OCR fails reads as nothing (a failed probe casts no vote); the page fails only when every crop of it failed. `ruby`: furigana boxes by region box;
 * `garbled`: the region boxes read as scribble.
 */
async function readPage(env: Env, img: Img, dets: Det[][], regions: Det[][]) {
  const W = img.width, ruby = new Map<string, Box[]>(), garbled = new Set<string>(), faint = new Set<string>(), doubt = new Map<string, number>(), auto = new Map<string, OcrResult>(), shown = new Map<string, Box>();
  // A crop whose OCR fails (worker error, deadline) reads as nothing: the region stays as drawn and the rest of the page is read; a failed probe says nothing, so it casts no vote.
  // Only when no crop of the page was read at all does the page fail (an engine that is down must not give an empty page, cached as one).
  let calls = 0, failures = 0, firstError: unknown;
  const read1 = async (d: Det, lang: Lang | "auto") => {
    const [crop1, ox, oy] = crop(img, d.box, regions.flatMap((rs) => rs.map((o) => o.box)), d.cut);
    calls++;
    const r = await env.ocr(crop1, lang).catch((e): OcrResult => { env.log(`ocr failed: ${e}`); if (!failures++) firstError = e; return { text: "", ruby: [] }; });
    ruby.set(key(d.box), r.ruby.map((b): Box => ({ x1: b.x1 + ox, y1: b.y1 + oy, x2: b.x2 + ox, y2: b.y2 + oy })));
    if (r.garbled || (r.faint && crop1.width * crop1.height >= FAINT_SCRIBBLE * W * W)) garbled.add(key(d.box)); else garbled.delete(key(d.box));
    if (r.faint) faint.add(key(d.box)); else faint.delete(key(d.box));
    if (r.doubt !== undefined) doubt.set(key(d.box), r.doubt); else doubt.delete(key(d.box));
    if (lang === "auto") auto.set(key(d.box), r);
    // a crop read in windows: the lettering is what the taken windows hold (see `OcrResult.span`), not the whole detector box
    if (r.span) shown.set(key(d.box), crop1.height >= crop1.width ? { x1: d.box.x1, y1: Math.max(d.box.y1, oy + r.span[0]), x2: d.box.x2, y2: Math.min(d.box.y2, oy + r.span[1]) } : { x1: Math.max(d.box.x1, ox + r.span[0]), y1: d.box.y1, x2: Math.min(d.box.x2, ox + r.span[1]), y2: d.box.y2 }); else shown.delete(key(d.box));
    return r.text;
  };
  const ocr = async (d: Det, lang: Lang | "auto") => {
    const strips = lang !== "auto" && cjk(lang) ? lineStrips(img, d) : [];
    if (!strips.length) return read1(d, lang);
    ruby.set(key(d.box), []);
    const lines = (await Promise.all(strips.map(async (s) => [await read1(s, lang), doubt.get(key(s.box))] as const))).filter(([t]) => t.trim());
    const text = lines.map(([t]) => t).join("\n"), weakest = lines.flatMap(([, v]) => (v === undefined ? [] : [v]));
    if (weakest.length) doubt.set(key(d.box), Math.min(...weakest)); else doubt.delete(key(d.box)); // `unsure` judges the joined reading, once (see `readPage`'s end)
    if (strips.every((s) => garbled.has(key(s.box)))) garbled.add(key(d.box)); else garbled.delete(key(d.box));
    return text;
  };
  // a big region whose own language is the page's was read by its probe: it isn't read again (one split into lines is)
  const probed = new Map<Det, string>();
  const readAll = (lang: Lang) => Promise.all(regions.map((rs) => Promise.all(rs.map((d) => (cjk(lang) && lineStrips(img, d).length ? undefined : probed.get(d)) ?? ocr(d, lang)))));
  const big = regions.flat().sort((a, b) => area(b.box) - area(a.box)).slice(0, PROBES);
  const probes = (await Promise.all(big.map((d) => ocr(d, "auto")))).map((v) => v.split("\n"));
  // a reading without a confidence (a test double) counts its letters
  let lang = languageVote(probes.map(([l, ...text], i) => { const r = auto.get(key(big[i]!.box)), n = letters(text.join("")); return { lang: l!, mass: r?.mass ?? n, letters: r?.letters ?? n }; }), env.lang);
  // `own`: a region whose probe read another language than the page's, with the state of that reading (the page-language read below overwrites it)
  const snap = (d: Det, text: string) => ({ text, ruby: ruby.get(key(d.box))!, garbled: garbled.has(key(d.box)), doubt: doubt.get(key(d.box)), shown: shown.get(key(d.box)) });
  const own = new Map<Det, ReturnType<typeof snap>>();
  for (const [i, [l, ...text]] of probes.entries()) {
    const d = big[i]!;
    if (l === lang && text.length) probed.set(d, text.join("\n"));
    else if (lang && LANGS.includes(l!) && !READS[lang].includes(l as Lang) && (auto.get(key(d.box))?.letters ?? letters(text.join(""))) >= VOTE_LETTERS) {
      own.set(d, snap(d, l === "chinese" ? await ocr(d, "chinese") : text.join("\n"))); // Chinese comes back from "auto" as its bare id (ocr.ts `script`): its reading is the Chinese read, not the probe's text
    }
  }
  let read = await readAll(lang ?? "korean");
  if (!lang) { // read as Korean: Latin when it holds no Hangul, Korean when it holds VOTE_LETTERS Hangul letters; fewer says nothing of the language
    const text = read.flat().join("");
    lang = latinLooking(text) ? "latin" : hangul(text) >= VOTE_LETTERS ? "korean" : undefined;
    if (lang === "latin") read = await readAll("latin");
  }
  const final: Lang = lang ?? "korean"; // what the page is read as
  await Promise.all(regions.flatMap((rs, k) => rs.map(async (d, i) => {
    const b = bubbleOf(d.box, dets[k]!.filter((x) => x.cls === 0)), s = read[k]![i]!;
    if (b && (final === "latin" ? fragmented(s) : letters(s) <= SHORT_READING)) {
      const alt = await ocr({ box: inset(b.box, BUBBLE_INSET), cls: 1, score: d.score }, final);
      if (letters(alt) > letters(read[k]![i]!)) { read[k]![i] = alt; rs[i] = { ...d, box: inset(b.box, BUBBLE_INSET) }; }
    }
    // Nothing, or less than its own probe read, in the page's language: the lettering may be another one (a title, signs, borrowed words, a bubble in a
    // second language), which a page-language vote must not discard. Only an identified different language counts; a region nobody probed is asked now when it read nothing.
    let a = own.get(d);
    if (!a && !read[k]![i]!.trim()) {
      const [l, ...text] = (await ocr(d, "auto")).split("\n");
      if (l === "chinese") { if (!READS[final].includes("chinese") && auto.get(key(d.box))?.letters) a = snap(d, await ocr(d, "chinese")); } // a CJK page's recognizer has read it already; a bare id is all "auto" says of Chinese
      else if (l !== final && LANGS.includes(l!) && text.join("\n").trim()) a = snap(d, text.join("\n"));
    }
    if (a && (!read[k]![i]!.trim() || letters(a.text) > letters(read[k]![i]!))) {
      read[k]![i] = a.text; rs[i] = d; ruby.set(key(d.box), a.ruby);
      if (a.garbled) garbled.add(key(d.box)); else garbled.delete(key(d.box));
      if (a.doubt !== undefined) doubt.set(key(d.box), a.doubt); else doubt.delete(key(d.box));
      if (a.shown) shown.set(key(d.box), a.shown); else shown.delete(key(d.box));
    }
  })));
  // No language voted and the Korean guess found no language either (fewer than VOTE_LETTERS Hangul): a reading it was unsure of (`faint`) is a stray glyph at any crop size; FAINT_SCRIBBLE spares small crops only where the page's language is known
  if (!lang) for (const rs of regions) for (const d of rs) if (faint.has(key(d.box))) garbled.add(key(d.box));
  // `unsure` (ocr.ts) is judged on the text that stands: its letters, and the weakest letter any part of it was read with
  const doubtful = new Set<string>();
  for (const [k, rs] of regions.entries()) for (const [i, d] of rs.entries()) if (unsure(letters(read[k]![i]!), doubt.get(key(d.box)))) doubtful.add(key(d.box));
  // ponytail: a page with some failed crops is cached like any other, its unread regions as drawn (PLAN §9); "translate again" reads it afresh. Carry a flag to the page cache if such failures turn out to be common.
  if (failures && failures === calls) throw firstError;
  return { lang, final, read, ruby, garbled, unsure: doubtful, shown };
}

/** `frames`: the page's panels, found on first use and shared by every chunk (a long strip has many chunks, `panelFrames` reads the whole image). */
type Page = { img: Img; dets: Det[][]; regions: Det[][]; read: string[][]; final: Lang; ruby: Map<string, Box[]>; garbled: Set<string>; unsure: Set<string>; shown: Map<string, Box>; ignore: Box[]; texts: Box[]; frames: () => Box[]; /** vertical bands and the panels of a row read right to left (`Env.dir` is not "ltr") */ rtl: boolean };

const sets = (n: number) => {
  const parent = Array.from({ length: n }, (_, i) => i), root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  return { root, join: (i: number, j: number) => { parent[root(j)] = root(i); } };
};
/** `aligned`: two columns side by side may be one sentence cut in two. `ALIGN_SPAN`: the shorter column's height is covered by the other more than this share; `ALIGN_GAP`: the space between
 * them is under this many widths of the narrower one (an overlap is negative); both must hold. 74 probed pairs on 36 pages that stand close: 26 pass the span test, 48 fail, nearest pass 0.804
 * (0.5% above: ja-b1 p62) and nearest fail 0.796 (0.5% below: ja-b1 p137, ja-fix p17): THIN on both sides and in ja-fix (nearest ja-fix pass 18.9% above: p16). Of the 27 pairs that span alike 26 pass the
 * gap test (nearest 0.926 widths, 7.4% below: ja-b2 p16) and 1 fails (1.163, 16.3% above, the same page): THIN on the pass side. Neither moves without ja-fix evidence and a validation
 * check. Mutation: span ±10% regroups the sent lines on 2 of 30 / 2 of 36 sweep pages (no crops, by eye neutral); gap -10% changes 0 of 5. Behaviour test: rules-group.test.ts "columns that span alike
 * and stand close are one part; staggered or distant ones are two" fails at a span of 0.5 and 0.95 and at a gap of 0.5 and 4. Inherited (406b4ec). */
const ALIGN_SPAN = 0.8, ALIGN_GAP = 1;
// Two columns side by side that span ≥80% alike may be one sentence cut in two: one part. (Staggered or stacked columns
// are separate utterances of the balloon.)
const aligned = (a: Box, b: Box) => {
  const gx = Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2), gy = Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2);
  return gy < -ALIGN_SPAN * Math.min(a.y2 - a.y1, b.y2 - b.y1) && gx < ALIGN_GAP * Math.min(a.x2 - a.x1, b.x2 - b.x1);
};
/** `framed`: a straight dark line down the gap between the lettering of two overlapping caption boxes is the side of a frame, and the boxes stay two. A pixel is dark when its three channels sum
 * under `FRAME_INK` (mean 110); the line is a column run of dark pixels at least `FRAME_RUN` px (the floor) and `FRAME_RUN_SHARE` of the shorter lettering's height long: for lettering of 120 px or more the
 * share governs (69 of the 96 probed pairs), under it the floor (27). Passes (framed) at a run of 1.0 times that need. Of 96 pairs on 46 pages 39 are framed (runs of 32 px and up, median 86) and 57
 * are not (glyph strokes and steps, up to 65 px, each under its need): nearest pass 1.052 times (5.2% above: ja-fix p59; zh-soshiki-2 p11 1.076), nearest fail 0.9995 (0.1% below: ja-b1 p52; ja-fix p23
 * 0.903): THIN. ±10% of the ink level (297, 363) flips 2 of the 96 (ja-b1 p116 1.10 → 0.97, zh-soshiki-2 p11 1.16 → 0.85). Tuning (ja-fix, 38 pairs): 12 framed, 26 not. Validation (58): 27 and 31.
 * Mutation: the ink level ±10% regroups the sent lines on 5 to 6 sweep pages, the run ±10% on 1, removing the test on 12 and 9 (no crops; suite: only the removal changes 1 of 31 pages). Behaviour tests: rules-group.test.ts "a dark straight line
 * down the gap keeps two caption boxes apart…" (fails at an ink of 250 and 400, a floor of 20 and 40, a share of 0 and 0.4) and detection.test.ts "a frame side between two overlapping bubbles keeps them
 * separate". Inherited (8772888; its note: a frame side is 51 px, a glyph stroke up to 14). */
const FRAME_INK = 330, FRAME_RUN = 30, FRAME_RUN_SHARE = 0.25;
// A straight dark line (the side of a frame: much longer than a glyph stroke) runs down the gap between the lettering of two
// overlapping rectangular caption boxes: each keeps its own side, however the paper connects round the line's ends.
const framed = (img: Img, a: Box, b: Box) => {
  const W = img.width, H = img.height, y1 = Math.max(0, Math.round(Math.min(a.y1, b.y1))), y2 = Math.min(H, Math.round(Math.max(a.y2, b.y2))), minH = Math.min(a.y2 - a.y1, b.y2 - b.y1);
  // not tuned: search margins, 8 px of columns round the gap between the lettering
  const bx1 = Math.round(Math.min(a.x2, b.x2)) - 8, bx2 = Math.round(Math.max(a.x1, b.x1)) + 8;
  for (let x = Math.max(0, Math.min(bx1, bx2)); x <= Math.min(W - 1, Math.max(bx1, bx2)); x++) {
    let run = 0;
    for (let y = Math.max(0, y1 - 30); y < Math.min(H, y2 + 30); y++) { // not tuned: margin, a frame's step sticks out past the lettering
      const o = (y * W + x) * 4;
      run = img.data[o]! + img.data[o + 1]! + img.data[o + 2]! < FRAME_INK ? run + 1 : 0;
      if (run >= Math.max(FRAME_RUN, FRAME_RUN_SHARE * minH)) return true;
    }
  }
  return false;
};
/** `sharePaper`: a pixel is ink (outline, grown into a wall) when its three channels sum under this (mean 200); lighter is paper. A light-grey fuzz line counts as an outline, a pale tint as paper. Of the 90 paper
 * tests on the 45 probed pages 1 changes its answer at ±10% (540, 660): ja-b1 p52, a pair whose paper needs a wall of 3 to join, which joins at 540: THIN on the fail side, with no further evidence. Pixels at
 * exactly the cut-off are no margin (0.1% of those compared). Tuning (ja-fix, 39 tests): 0 flips; validation (51): 1. Mutation: ±10% and removing it change the sent text on 4 sweep pages (no crops); removing it also changes 1 of 28 suite
 * pages. Behaviour test: rules-group.test.ts "the paper test counts mid-grey lines as outlines and pale ones as paper" (fails at 300 and 750). Inherited (8772888). */
const PAPER_INK = 600;
/** The paper round the lettering `a` and `b` is one connected area. Ink grown by `wall` px stands for the outlines (also the light-grey fuzz
 * of a thought cloud): a hole in a printed line or two outlines touching must not join balloons. */
export const sharePaper = (img: Img, a: Box, b: Box, wall: number) => {
  const u = union(a, b), x1 = Math.max(0, Math.round(u.x1)), y1 = Math.max(0, Math.round(u.y1)), w = Math.min(img.width, Math.round(u.x2)) - x1, h = Math.min(img.height, Math.round(u.y2)) - y1;
  if (w * h > 600_000) return false; // not tuned: allocation/time bound on the union box (about 775 px a side)
  const ink: Mask = { x: x1, y: y1, w, h, m: new Uint8Array(w * h) };
  for (let p = 0; p < w * h; p++) { const o = ((y1 + Math.floor(p / w)) * img.width + x1 + (p % w)) * 4; ink.m[p] = img.data[o]! + img.data[o + 1]! + img.data[o + 2]! < PAPER_INK ? 1 : 0; }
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
 * Which detector bubbles are one balloon, and which of its text boxes are one part. One balloon the detector boxed twice or more (a spike holding lettering of another size, the lobes
 * of a peanut, the columns of a cloud) gives overlapping bubbles. They are one balloon (`whole`) when the paper round the lettering of two of them is one connected area, and no
 * straight dark line (the side of a frame: much longer than a glyph stroke) runs down the gap between the lettering: two rectangular caption boxes side by side share paper where their
 * frames overlap, but each keeps its own side.
 * `utterance`: text boxes joined into one part, so one request item and one lettered block. Two boxes join when one covers the other (`sameBox`: the same lines found twice), or when
 * they are one sentence cut in two: each is a single column of lettering, they stand side by side (`aligned`), the column read first does not end an utterance (`COLUMN_END`), no frame
 * side runs between them and the paper round them is one area at `SENTENCE_WALL`. A box of two columns or more is an utterance of its own: of the 24 pairs of text boxes of one balloon
 * that HEAD joined as "aligned" on the 225 pages probed (all of ja-fix, the regression suite's book pages and chapter 1 of Chainsaw Man; no strips), 21 are two utterances, one in each
 * lobe of a peanut or in each of two bubbles of a balloon (Chainsaw Man p4, p5, p7, p18-p20, p28, p29; ja-fix p16, p21 twice, p27, p32, p34, p47, p52, p79; ja-b1 p37; zh-b1
 * p125; zh-soshiki-2 p6), and every one has a box of two columns or more; one is a pair of single columns of one shout (ja-fix p12 'ちょ!!' beside '待ッ'), and 2 more are a sentence
 * carried from one column cluster to the next (ja-fix p13, p14, p48) that either part count translates. The paper test cannot tell the kinds apart: the waist between the texts of a
 * peanut is 0.15 to 0.98 of the narrower text's height, a shout's 0.66. HEAD also joined every box of one detector bubble, whatever its columns: a bubble of three lobes
 * (Chainsaw Man p1) lettered two of its three texts as one.
 * Each text is its own request item and none is offered as a "continues" the translator may link away: a link puts the whole translation on the first item, which once translated only
 * its own text and lost the second lobe's (Chainsaw Man p19, どっか隠れたんすかね). Only free lines continue (`markCaptions`); a reply that links a balloon's text is defective (`checkReply`): retried, then each keeps its own English.
 */
function balloonSets(img: Img, bubbles: Det[], regions: Det[], read: string[]) {
  const owner = regions.map((d) => { const h = bubbleOf(d.box, bubbles); return h ? bubbles.indexOf(h) : -1; });
  const texted = regions.flatMap((_, i) => (read[i]!.trim() && owner[i]! >= 0 ? [i] : []));
  // …when the part read first (the right column) already ends an utterance (。？♥~ or a closing bracket), the next column is a new utterance in the same balloon and keeps its own part.
  const ended = (i: number, j: number) => {
    const first = regions[i]!.box.x1 + regions[i]!.box.x2 > regions[j]!.box.x1 + regions[j]!.box.x2 ? i : j;
    return COLUMN_END.test(read[first]!.trim());
  };
  const column = (i: number) => !read[i]!.trim().includes("\n");
  const utterance = sets(regions.length), whole = sets(bubbles.length);
  for (const i of texted) for (const j of texted) {
    const a = owner[i]!, b = owner[j]!, p = regions[i]!.box, q = regions[j]!.box;
    if (i >= j || overlap(bubbles[a]!.box, bubbles[b]!.box) <= 0) continue;
    const together = whole.root(a) === whole.root(b), cut = !ended(i, j) && aligned(p, q) && !framed(img, p, q) && sharePaper(img, p, q, SENTENCE_WALL);
    const sentence = sameBox(p, q) || (utterance.root(i) !== utterance.root(j) && column(i) && column(j) && cut);
    // …and two rectangular caption boxes that share a frame side are two balloons, however the paper connects
    if (sentence || cut) { if (sentence) utterance.join(i, j); whole.join(a, b); } else if (!together && !(framed(img, p, q) && boxy(img.data, img.width, bubbles[a]!.box) && boxy(img.data, img.width, bubbles[b]!.box)) && sharePaper(img, p, q, BALLOON_WALL)) whole.join(a, b);
  }
  return { utterance, whole };
}

// Vertical lettering is manga: the panels (`panelFrames`) read one after another, rows top to bottom, a row right to left; inside a panel, bands of
// boxes with overlapping heights (a row of bubbles) read top to bottom, each band right to left. Bands over the whole page put a bubble of the left
// panel of a row ahead of the lower bubbles of the right panel; sorting every tall box by x alone put the bubbles of a page's lower rows ahead of its
// upper ones. A page with no panels found reads in bands over the page. Everything else reads top to bottom, left to right.
/** A box is a vertical column when it is at least this many times as high as wide, and a row when it is at least this many times as wide as high (`readingOrder`; `growFree` leaves a tall free box alone: it already spans its column). Of 551 probed boxes on 65 pages 361
 * pass and 190 fail with no gap between them: nearest pass 1.600 (0.0% above: ja-fix p23; zh-soshiki-2 p31 1.605), nearest fail 1.594 (0.3% below: ja-fix p59; ja-b2 p11 1.599): THIN on both sides and in
 * ja-fix, a continuum no value separates. It stays until ja-fix evidence and a validation check move it. Mutation: -10% and +10% change the order or the sent text on 18 of 177 and 28 of 190 sweep pages and on at least 1 of 22 and 1 of 24 suite pages; +10% changes
 * the truth gate on 2 of 40 pages, removing it on 4. Behaviour tests: rules-group.test.ts "a page of which exactly half the boxes are tall…" (fails at 4 and 0.3) and pipeline.test.ts "a free vertical CJK column keeps its
 * own box…". Inherited (c2e2dd8). */
const TALL_BOX = 1.6;
/** A page of Japanese or Chinese is read in vertical bands only when more than this share of its directional boxes are tall (a directional box is tall, or wide: at least `TALL_BOX` times as wide as high; a squarish one, such as a title line of single
 * characters or a two-column caption, is neither and does not vote: the six single-character boxes of a title line outvoted the five columns below it, so a page of vertical captions was read by top edge and a row of columns came out left to right). At exactly half
 * (a tie) the detector's order by top edge stands. Of 53 probed chunks with a directional box (suite and jump pages, 8 more have none) 47 pass (nearest 0.75 or 3 of 4: 50% above, ja-b2 p19) and 6 fail (2 ties at exactly 0.5: ja-b2 p29,
 * jump ja-spyxfamily-1 p6, no margin by construction; the nearest other 0.4 or 2 of 5: 20% below, jump ja-chainsaw-man-1 p1). Counting every box (the previous test) passed 33 of the 58 chunks with a box and failed 25. Tuning (ja-fix, 24 chunks, all vertical manga): 24 pass
 * (nearest 0.857 or 6 of 7: 71% above, p6), none fail; the previous test failed 5 (p3, p22, p39, p47, p81: 0.33 to 0.43). Validation (29 chunks): 23 pass, 6 fail. Mutation: -10% (0.45) turns the 2 ties to bands, +10% (0.55) changes none. Behaviour tests: rules-group.test.ts
 * "a page of which exactly half the boxes are tall…" (fails at 0.4 and 0.7) and "boxes that are neither tall nor wide…" (fails with the count over every box). Inherited (cf26ace); the denominator (every box before) changed on the ja-fix evidence above. */
const VERTICAL_PAGE = 0.5;
/** In a vertical page a box joins the band above it when it overlaps the band's lowest edge by more than this share of its own height; otherwise it starts the next band. Of 360 probed boxes on 44 pages 234 join
 * (nearest 0.2521, 0.8% above: ja-fix p42; ja-b1 p7 0.2528) and 126 start a band (nearest 0.2492, 0.3% below: ja-fix p10; zh-b1 p47): a continuum, THIN on both sides and in ja-fix. Mutation: -10% changes the
 * order on 5 of 22 sweep pages, +10% on 3 of 15; removing it changes 106 of 280 sweep pages and 4 of 40 truth pages. Behaviour test: rules-group.test.ts "a box joins a band only when it overlaps the band by more than
 * a quarter of its own height" (fails at 0.1 and 0.4). Inherited (cf26ace). */
const BAND_OVERLAP = 0.25;
const tall = (b: Box) => b.y2 - b.y1 >= TALL_BOX * (b.x2 - b.x1);
const wide = (b: Box) => b.x2 - b.x1 >= TALL_BOX * (b.y2 - b.y1);
/** A box that overlaps this many rows (boxes stacked one above another that would not join a band together: each starts below the one above it, up to `BAND_OVERLAP` of its own height) spans rows: a margin strip (an ad or
 * credit column down the page edge), not a bubble. It stands alone in the order at its top edge and never joins or lengthens a band: it chained the rows of panels it ran along into one band, read right to left across all of them
 * (a row's lower bubbles came after the next row's). Of 421 probed boxes on 46 vertical pages (the 39 whose order the first fix changed, and 7 more that the cut-off then changed) 15 pass (the nearest, 10 at exactly 3 rows: 9 margin strips on
 * zh-soshiki-2 p3, p7, p14, p19, p21, p26, p28, p32, p39 and one bubble, ja-b2 p50; 5 more strips at 4 or 6 rows: p3, p23, p24, p25, p37) and 406 fail (nearest 2 rows: 24 boxes, 9 more margin strips and 15 bubbles); an integer count, one row is 33% of the
 * cut-off, so there is no finer margin. Tuning (ja-fix, 11 pages): none pass and 3 boxes fail at 2 rows (p9, p53 twice), so the cut-off rests on validation pages alone (zh-soshiki-2 carries the strips). Validation order (the 14 pages the sweep lists, plus p24 and p37 it masks; judged): better p3, p19, p21, p24, p25,
 * p28, p37, p39 and zh-b1 p3; p32 gives back a little of the first fix's gain (still better than the old order); p7 mixed; same p23, p26, zh-b1 p93, tofu p50 (junk boxes only); worse p14 (an empty strip at the page border no longer chains the rows, so the tall right
 * panel's two bubbles are split by the left column); p17 (no strip, its boxes are 2 rows) unchanged. Mutation: 2 changes the order of 11 more pages (25 in all), 4 keeps 5 of the 15
 * boxes and changes 5 pages (p3, p23, p24, p25, p37). Truth pages (15 vertical ja/zh): 11 of 279 pairs in the wrong order at 2, 3 and 4, as without the rule. Behaviour test: rules-group.test.ts "a margin strip down the page does not chain the rows of panels into one band". */
const SPAN_ROWS = 3;
const spansRows = (box: Box, others: Box[]) => {
  let rows = 0, end = -Infinity;
  for (const u of others.filter((u) => Math.min(box.y2, u.y2) - Math.max(box.y1, u.y1) > BAND_OVERLAP * (u.y2 - u.y1)).sort((a, b) => a.y1 - b.y1)) if (u.y1 >= end - BAND_OVERLAP * (u.y2 - u.y1)) { rows++; end = u.y2; }
  return rows >= SPAN_ROWS;
};
type Ordered = readonly [Det, number];
/** `items` (top edge first) in bands: boxes of overlapping heights are one band, read right to left (left to right when `!rtl`); bands read top to bottom. */
const bandOrder = (items: Ordered[], rtl: boolean) => {
  const bands: Ordered[][] = [];
  let open: Ordered[] | undefined;
  for (const r of items) {
    if (spansRows(r[0].box, items.filter((o) => o !== r).map(([d]) => d.box))) { bands.push([r]); continue; }
    if (open && r[0].box.y1 < Math.max(...open.map(([d]) => d.box.y2)) - BAND_OVERLAP * (r[0].box.y2 - r[0].box.y1)) open.push(r); else bands.push(open = [r]);
  }
  return bands.flatMap((band) => band.sort((a, b) => (b[0].box.x1 - a[0].box.x1) * (rtl ? 1 : -1)));
};
/** The panel (`panelFrames`) a box overlaps most, -1 when it overlaps none. */
const panelOf = (box: Box, frames: Box[]) => {
  let best = -1, most = 0;
  frames.forEach((f, k) => {
    const area = Math.max(0, Math.min(box.x2, f.x2) - Math.max(box.x1, f.x1)) * Math.max(0, Math.min(box.y2, f.y2) - Math.max(box.y1, f.y1));
    if (area > most) { best = k; most = area; }
  });
  return best;
};
const readingOrder = (regions: Det[], final: Lang, panels: () => Box[], rtl: boolean) => {
  const order = regions.map((d, i) => [d, i] as const); // already sorted by top edge
  const columns = order.filter(([d]) => tall(d.box)).length, rows = order.filter(([d]) => wide(d.box)).length;
  if (!cjk(final) || columns <= VERTICAL_PAGE * (columns + rows)) return order;
  const frames = panels();
  if (!frames.length) return bandOrder(order, rtl);
  // panels in reading order, each read in bands; a box in no panel (a margin strip, a masthead) stands at its top edge among the panels
  const inside = frames.map(() => [] as Ordered[]), loose: Ordered[] = [], out: Ordered[] = [];
  for (const r of order) { const k = panelOf(r[0].box, frames); (k < 0 ? loose : inside[k]!).push(r); }
  frames.forEach((f, k) => {
    while (loose.length && loose[0]![0].box.y1 <= f.y1) out.push(loose.shift()!);
    out.push(...bandOrder(inside[k]!, rtl));
  });
  return [...out, ...loose];
};

/** `sameBlock`: two touching free boxes are one block read twice when at least this share of the shorter reading's words occur in the longer. Only the 32 sweep
 * pages that reach it decide anything (no suite page): one pair passes with every word (43% above the cut-off, es-113 p1), 70 evaluations fail, the nearest 2 of
 * 3 words (4.8% below: ja-fix p1, es-115 p11): THIN, so it moves only with ja-fix evidence and a validation check. Tuning (ja-fix p1): two fails. Validation (31
 * pages): 1 pass, 68 fails. Mutation: ±10% changes the sent text of 1 to 2 of those pages, no crop to judge. Behaviour test: pipeline-steps.test.ts "touching free
 * boxes are one block when the shorter reading's words are in the longer" fails at 0 and at 1.1. Inherited (184fce1). */
const SAME_WORDS = 0.7;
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
  return sw.length > 0 && sw.filter((w) => longWords[w]).length >= SAME_WORDS * sw.length;
};
const mergeBlocks = (parts: Part[]) => {
  for (let i = parts.length - 1; i >= 0; i--) {
    const a = parts[i]!, b = parts.find((x) => x !== a && sameBlock(x, a));
    if (!b) continue;
    if (a.src.length > b.src.length) { b.src = a.src; b.kind = a.kind; } // not tuned: keeps the longer of the two readings
    b.text = union(b.text, a.text); b.layout = union(b.layout, a.layout); b.ruby.push(...a.ruby); b.garbled &&= a.garbled;
    parts.splice(i, 1);
  }
};
/** `growFree` keeps a free line's own box when growing it takes more than `GROW_MAX` times its area (a credits list under one title line). Passes (grows) up to 4 times.
 * `GROW_NEST`: …or when the grown box covers more than this share of another detected text box (the detector already boxed that line). Of 115 probed free lines on 35
 * pages, growth is refused at 4.2 times and more (14 lines; nearest 5.0% above: es-113 p1) and made at 3.99 times and less (101 lines; nearest 0.2% below:
 * kuaikan-853722 p20): THIN on that side. ja-fix (13 lines) is clear (nearest refusal 18% above: p85, growth 15% below: p88). `GROW_NEST`: refused at a share of 0.266 and
 * more (6.5% above: es-116 p16), allowed at 0.21 and less (17% below: es-114 p6); ja-fix shows 0 and 0.83. Mutation: ±10% moves 0 to 1 sent texts, removing either
 * rule 1 to 2 pages. Behaviour tests: rules-group.test.ts "a free line grows over the second line of its block, not over a block of five" (fails at 2 and 6),
 * detection.test.ts "a free line does not grow over another detected text box" (fails at 5). Inherited (GROW_NEST: 8772888; GROW_MAX: no origin recorded). */
const GROW_MAX = 4, GROW_NEST = 0.25;
/** Free text grows over the rest of its block (a box covering one line of two left the other untouched). Growth past 4× the area swallowed
 * a whole credits list or recruiting block under one title line: keep the box then. A vertical CJK column's box already spans the whole
 * column, and growing by rows (horizontal lines) walked it up over the artwork (a free column beside a blurred figure grew from 277 to
 * 552 px and the figure's face was erased with it). */
const growFree = (img: Img, parts: Part[], final: Lang, ignore: Box[]) => {
  const before = new Map(parts.map((p) => [p, p.text]));
  for (const p of parts.filter((p) => p.free && !(cjk(final) && tall(p.text)))) {
    const g = growBlock(img.data, img.width, img.height, round(p.text), ignore);
    if (area(g) > GROW_MAX * area(p.text)) continue;
    // …nor over another text box: the detector already boxed that line, and the two boxes then nested on a paragraph page
    if (parts.some((q) => q !== p && overlap(g, before.get(q)!) > GROW_NEST * area(before.get(q)!))) continue;
    p.text = p.layout = g;
  }
};
/** A free line "continues" the one above it when the columns overlap by more than this share of the narrower one (and the gap is under the shorter line height, and the
 * surface under both is flat). Of 67 probed pairs on 26 pages with a close gap, 31 pass and 36 fail: nearest pass 0.3006 (0.2% above: es-113 p1), nearest fail 0.278 (7.3% below:
 * es-114 p1): THIN on the pass side. ja-fix (7 pairs): all pass, at nearly full overlap. Mutation: ±10% and off change no page (invisible), yet without it a
 * line beside another is offered as a continuation, so it stays on its behaviour test (rules-group.test.ts "a free line directly below another continues it…": fails
 * at 0.01 and at 1.1). Inherited (MVP 184fce1). */
const CONTINUE_OVERLAP = 0.3;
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
    // not tuned: geometry, the line below starts less than one (shorter) line height under the one above
    p.continues = p.text.y1 - q.text.y2 < lineH && xOverlap > CONTINUE_OVERLAP * Math.min(q.text.x2 - q.text.x1, p.text.x2 - p.text.x1) && flat(union(q.text, p.text));
  }
};

/** A bubble's lettering area when no interior is known (`Unit.area`, what lettering falls back to) is the detector box shrunk by this share on every side: the outline and the
 * tail lie inside the box's edge. An allowance, not a decision, so it has no pass or fail side. Moving it ±10% or removing it changes `area` on 15 units of the 49 suite pages
 * and nothing the OCR sweep sees (it decides layout only). Inherited (MVP 184fce1), no tuning page recorded. Test: rules-group.test.ts "a bubble's lettering area
 * lies inside its box by about an eighth on every side" (fails at 0 and at 0.3). */
const LAYOUT_INSET = 0.12;
/** One chunk's parts: lines inside one bubble become one part; free text stays per line (the translator may merge via same_as). Returns
 * them with the chunk's detected bubble boxes. Ids come from `id`, one counter for the whole page. */
function chunkParts(pg: Page, k: number, id: () => number) {
  const { img, final, garbled, unsure, ignore } = pg, regions = pg.regions[k]!, read = pg.read[k]!, bubbles = pg.dets[k]!.filter((d) => d.cls === 0);
  const { utterance, whole } = balloonSets(img, bubbles, regions, read);
  const balloons = new Map<number, Balloon>();
  bubbles.forEach((d, i) => {
    const g = whole.root(i), balloon = balloons.get(g) ?? balloons.set(g, { members: new Map() }).get(g)!;
    balloon.members.set(i, { box: d.box, owned: [...pg.texts, ...regions.map((r) => r.box)].filter((t) => bubbleOf(t, bubbles) === d) });
  });
  const parts: Part[] = [], byUtterance: Record<number, Part> = {};
  const add = (idx: number, text: Box, src: string, ruby: Box[], shown = text) => {
    if (!src.trim() || isCredit(src) || (img.height > STRIP * img.width && inEdgeStrip(text, img.width))) return;
    // `unsure` (ocr.ts): outside a bubble it is as good as scribble (nothing says what the text should be); in a bubble the translator is told it is dialogue and reads it from the story
    const hit = bubbleOf(text, bubbles), own = hit ? bubbles.indexOf(hit) : -1, bi = utterance.root(idx), bad = garbled.has(key(text)) || (own < 0 && unsure.has(key(text)));
    if (own >= 0 && byUtterance[bi]) {
      const p = byUtterance[bi];
      // the same lines found as both text_bubble and text_free must not be translated twice
      const dup = sameBox(p.text, text); // never by text: a bubble may repeat a line
      if (!dup) p.src += "\n" + src;
      else if (src.length > p.src.length) p.src = src;
      p.text = union(p.text, text);
      p.layout = union(p.layout, inset(bubbles[own]!.box, LAYOUT_INSET));
      p.members!.add(own);
      p.ruby.push(...ruby);
      p.garbled &&= bad;
      return;
    }
    const b = own >= 0 ? bubbles[own]!.box : null;
    // provisional kind; the translator labels the real one
    const p: Part = { id: id(), kind: b ? "speech" : "narration", src, text: b ? text : shown, layout: b ? inset(b, LAYOUT_INSET) : shown, free: !b, ruby: [...ruby], caption: b ? boxy(img.data, img.width, b) : false, garbled: bad, ...(own >= 0 && { balloon: balloons.get(whole.root(own)), members: new Set([own]) }) };
    parts.push(p);
    if (own >= 0) byUtterance[bi] = p;
  };
  for (const [d, i] of readingOrder(regions, final, pg.frames, pg.rtl)) add(i, d.box, read[i]!, pg.ruby.get(key(d.box)) ?? [], pg.shown.get(key(d.box)));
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
 * only run along an unbroken "continues" chain (the translator once joined blocks on opposite sides of an art panel). An id the request never
 * had is a defect, and `shifted`: the model split or joined an item, so every id after it carries its neighbour's line and none can be trusted. */
function checkReply(parts: Part[], items: TlItem[], run: Record<number, number>) {
  const byId: Record<number, TlItem> = {}, issues: string[] = [], merges: [Part, Part][] = [], ids = new Set(parts.map((p) => p.id));
  let shifted = false;
  for (const t of items) {
    if (t?.id != null && !ids.has(t.id)) { shifted = true; issues.push(`unknown #${t.id} (the request has ${ids.size} items, ids ${[...ids].join(",")}, and no such id: answer exactly those ids, one item each; translate an item's whole text as one item, never split it in two or join two)`); }
    else if (typeof t?.en !== "string" || byId[t.id]) issues.push(`${byId[t?.id] ? "duplicate" : "unusable"} #${t?.id}`);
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
  return { byId, issues, merges, shifted };
}
/** The English as the lettering faces draw it, or "" when it is no English. Letters of a CJK script are no translation: none of the faces draws them, so they came out in a
 * fallback font among the English (Spy x Family p51's drawn scribble read ち烈前, answered 'Ch—烈前'); such a part stays as drawn. The brackets CJK text quotes with
 * (〈〉《》「」『』【】) and its wave dash (〜 ～) are not in the faces either: Spy p15's 'Operation 〈Owl〉' showed two empty boxes. They become curly quotes and a tilde.
 * Emoji (ja-b3 p1's 'Ehehe🎶') are not in the faces either and drew a box where no emoji font is installed: they are dropped, with the space before them.
 * A double quote with no partner is dropped (`paired`): ja-b3 p1's shout "てぇぇぇ!!" was read 'えええ“' (the "!!" as a quote mark) and came back 'Eeeeeh"'. */
export const drawable = (en: string) => CJK.test(en) ? "" : paired(en.replace(/[〈《「『【]/gu, "“").replace(/[〉》」』】]/gu, "”").replace(/[〜～]/gu, "~").replace(/ ?\p{Emoji_Presentation}[\p{Emoji_Presentation}\u200d\ufe0f]*/gu, ""));
/** `s` without the double quote that no partner opens or closes. A straight quote opens at the start or after a space or an opening bracket, else it closes. */
function paired(s: string): string {
  const open: number[] = [], drop = new Set<number>(), cs = [...s];
  cs.forEach((c, i) => {
    const opens = c === "“" || (c === '"' && (i === 0 || /[\s([{“]/u.test(cs[i - 1]!)));
    if (opens) open.push(i); else if (c === "”" || c === '"') { if (open.length) open.pop(); else drop.add(i); }
  });
  for (const i of open) drop.add(i);
  return drop.size ? cs.filter((_, i) => !drop.has(i)).join("") : s;
}
/** The reply's kinds and English onto the parts. Returns the junk parts (romanized sounds, blank kinds and English with CJK letters), which a run never fills. */
function applyReply(parts: Part[], byId: Record<number, TlItem>) {
  const junk = new Set<Part>();
  for (const p of parts) {
    const t = byId[p.id], kind = t?.kind ?? p.kind;
    p.kind = kind === "sfx" ? "shout" : kind;
    const roman = !!t && p.free && romanized(p.src, t.en), foreign = !!t?.en.trim() && !drawable(t.en).trim();
    p.en = blank(kind, p.free) || roman ? "" : drawable(cutOffDash(p.src, t?.en ?? ""));
    if (roman || foreign || (blank(kind, p.free) && !(kind === "noise" && CJK.test(p.src)))) junk.add(p);
  }
  return junk;
}
/** A run is one sentence over several boxes: a member still empty takes the second half of the member above, so no box keeps its Japanese. */
function fillRuns(parts: Part[], run: Record<number, number>, junk: Set<Part>, merged: Set<Part>) {
  for (const p of parts) {
    const q = parts.slice(0, parts.indexOf(p)).findLast((x) => run[x.id] === run[p.id]), words = q?.en?.trim().split(/\s+/) ?? [];
    if (!q || run[p.id] == null || p.en?.trim() || words.length < 2 || junk.has(p) || merged.has(p) || merged.has(q)) continue; // not tuned: guard, one word cannot be halved
    let cut = 1, best = Infinity, at = 0;
    for (const [k, w] of words.slice(0, -1).entries()) { at += w.length + 1; const off = Math.abs(at - words.join(" ").length / 2); if (off < best) { best = off; cut = k + 1; } }
    q.en = words.slice(0, cut).join(" "); p.en = words.slice(cut).join(" ");
  }
}
/** Translate the parts and settle the reply onto them. A defective reply is retried once; after that every valid item is kept and a
 * defective one stays untranslated (omitted, unusable en) or independent (invalid same_as). A shifted reply (an id the request never had)
 * fails the window instead: its ids no longer say which balloon a line belongs to. */
async function settle(env: Env, parts: Part[], ctx: Context) {
  let redo: string[] = [];
  const run = runsOf(parts), key = env.replies && parts.length ? await replyKey(parts) : undefined;
  for (let attempt = 0; parts.length && attempt < 2; attempt++) { // not tuned: structural, one retry after a defective reply
    // "translate again" (a temperature) skips the stored reply and replaces it
    const stored = attempt === 0 && key && env.temperature === undefined ? await env.replies!.get(key) : undefined;
    const tl = stored ?? await translate(env, parts, ctx, redo);
    const { byId, issues, merges, shifted } = checkReply(parts, tl.items, run);
    if (key && !stored && !issues.length) await env.replies!.set(key, tl); // only a clean reply is kept: a defective one is asked again next time
    if (issues.length) {
      if (attempt === 0) { env.log(`translation reply defective (${issues.join(", ")}), retranslating`); redo = issues; continue; }
      // a shifted reply's items are not "valid": lettering them would put each balloon's neighbour's line in it, so the window fails explicitly, as an empty reply does
      if (shifted) throw new Error(`Translation reply does not match the page (${issues.join(", ")})`);
      env.log(`translation reply still defective (${issues.join(", ")}): keeping the valid items`);
    }
    if (!Object.keys(byId).length) throw new Error("Translation returned no usable items");
    const junk = applyReply(parts, byId);
    fillRuns(parts, run, junk, new Set(merges.map(([, p]) => p)));
    mergeGlossary(ctx, tl.glossary_add, (term) => Object.hasOwn(ctx.glossary, term) || attested(term, ctx.previous, parts)); // a term the user fixed or deleted is theirs (glossary.ts)
    // reverse order: in a chain C→B→A, C joins B before B joins A, so A's union ends up covering all three
    for (const [target, p] of merges.reverse()) {
      target.text = union(target.text, p.text); target.layout = union(target.layout, p.layout); target.ruby.push(...p.ruby); p.en = ""; p.merged = true;
    }
    break;
  }
}

/** Whether a balloon's lettering is read right to left (its first words go in the right lobe): the site's `dir` when the user set one, else Japanese (the source has kana; a Chinese or all-kanji line, or a webtoon, is not told apart from script alone). */
export const lobesRtl = (dir: Dir | undefined, src: string) => dir ? dir === "rtl" : /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(src);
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
    // the lobes lie side by side: with a text for each, each goes to the lobe it sits in, whatever order the page read them in (a page not read in vertical bands reads by top edge)
    const byLobe = lobes?.length === said.length ? said.map((_, n) => n).sort((a, b) => (seeds[a]![0] - seeds[b]![0]) * (rtl ? -1 : 1)) : said.map((_, n) => n);
    const parts = bubble ? balloonParts({ ...room, lobes }, byLobe.map((n) => said[n]!), rtl) : undefined;
    if (parts) { u.parts = parts; if (parts.length !== said.length) u.spread = true; }
    else if (bubble && said.length > 1 && floods?.every(Boolean)) {
      // each utterance in the room of its own flood, cut against its sibling's (between the lettering) and against the neighbouring units' rooms
      const own = apart(floods, seeds);
      u.rooms = said.map((en, n) => { const r = without(own[n]!, others); return { en, box: texts[n]!, src: srcs[n]!, room: { y0: r.y0, step: r.step, spans: r.spans } }; });
    }
  }
}

/** A unit is a chat (left-aligned "name: message" lines, `Unit.chat`) when the translator calls it chat and gives `CHAT_MIN_LINES` lines or more, or calls it anything else and
 * gives `CHAT_MIN_LINES_PLAIN`, and at least `CHAT_NAMED` of the lines start with a name of 1 to `CHAT_NAME_MAX` characters and a colon (a gasp in a speech bubble once came back as
 * "chat" and was lettered left-aligned and overflowing). The suite pages reach only the plain arm: 14 pass at exactly 3 lines (ja-fix p5, zh-b1 p119) and 432 fail with
 * 2 lines (33% below) or 1; the chat-kind line count, the named share and the name length are never in the band on any page (every fail has no named line), so no nearest
 * value exists. Inherited (184fce1, 64a9100). Mutation: invisible. Each number has a synthetic case in rules-group.test.ts "a chat needs the lines to be named messages…"
 * that fails when it moves one step (2 to 1 or 3, 3 to 2 or 4, half to 0.2 or 0.9, 24 to 20 or 30). */
const CHAT_MIN_LINES = 2, CHAT_MIN_LINES_PLAIN = 3, CHAT_NAMED = 0.5, CHAT_NAME_MAX = 24;
const CHAT_LINE = new RegExp(`^[^:]{1,${CHAT_NAME_MAX}}:`), CHAT_BREAK = new RegExp(`\\s+(?=[^\\s:\\n]{1,${CHAT_NAME_MAX}}:\\s)`, "g");
/** A bulleted or numbered list is lettered like a chat, one row per item (`Unit.chat`; a row wraps only when an item is wider than the room): at least `LIST_ITEMS` lines of the
 * English start with a bullet mark or a number, and at least `LIST_MARKED` of all its lines do (an item whose bullet the translator dropped stays a row of its own). Before, every
 * line break of a balloon was flattened and the items ran together as prose. The suite holds one list (ja-fix p26: 4 of 6 lines marked, 5 items); no other suite unit has two
 * marked lines, so no nearest fail exists. Test: rules-group.test.ts "a list keeps one item per row" (fails at 1 and at 3 items, at 0.2 and at 0.9 marked).
 * The mark is set as • and a space whatever the translator wrote (· ・ ● ...): every bundled face draws • at a good ink size (0.17 to 0.30 em) and none has ・ (U+30FB); Wild Words has no · (U+00B7) either, so a system font drew a 0.1 em speck.
 * A dash or a number marks an item only with a space after it: '-W-wait!' / '-No!' (interrupted dialogue) and '1.5' are no list (P9Review). */
const LIST_BULLET = "[•·・∙⋅‧●○▪◦‣]", LIST_ITEMS = 2, LIST_MARKED = 0.5, LIST_LINE = new RegExp(`^\\s*(?:${LIST_BULLET}|-\\s|\\d{1,2}[.)]\\s)`), LIST_MARK = new RegExp(`^\\s*${LIST_BULLET}\\s*`);
/** Erased free text without a validated container may be lettered beyond its own box: by `FREE_GROW_X` of its width on each side and `FREE_GROW_Y` of its height above and below,
 * the room its surroundings leave. An allowance, not a decision: no pass or fail side, no nearest value. Moving either by ±10% or removing it changes `Unit.area` on the 6
 * suite pages that reach it and nothing else. Inherited (184fce1), no tuning page recorded. Test: rules-group.test.ts "free text on a flat page is lettered in an area wider
 * and taller than its box" (fails at 0, at 0.3 and at 0.9). */
const FREE_GROW_X = 0.08, FREE_GROW_Y = 0.35;
/** The share of the lettering's width that a row (a column: its height) beyond it must hold of drawing (over `SOFT` from the paper) to end the area free text grows into (`paperRoom`): a band of art, a panel line or another text is
 * no room for the English, and the area stops short of it by the air a bubble keeps off its outline (`airFor` of `AIR_DEFAULT`). Before it the growth stopped only at the page's edge, so the lettering of ja-689426 p26 (a text page under a dark band) was set 70 px up into the art. Measured on the 68 grown areas (274 sides) of the 32
 * phase-8 pages that have one: 56 scans end at a row of 0.50 or more: 15 at 0.500 to 0.614 (the rows of a neighbour's lettering), 41 at 0.688 to 1.0 (bands of art, panel lines; p26's four at 0.744 to 1.0); no scan ends below. Nearest pass 0.491 (a row
 * the scan went through, korean-117 p1: 1.8% under the cut-off), nearest fail 0.500 (same page, 0.0%): THIN, one continuum of rows of neighbouring lettering, which the room should not cover either. Tuning: no ja-fix page grows
 * free text, so no ja-fix evidence; p26 passes at 0.325 (nearest row it goes through) and fails at 0.744. Mutation (those 274 sides): 0.45 changes 18, 0.55 10, 0.65 15, off (never ends) 56. Test: "free text is lettered only on the paper above it" (fails at 0.45, 0.55 and off). */
const ART_ROW = 0.5;
/** `k` without `t`: up to four boxes. */
const outside = (k: Box, t: Box): Box[] => (k.x1 >= t.x2 || k.x2 <= t.x1 || k.y1 >= t.y2 || k.y2 <= t.y1 ? [k] : [
  { x1: k.x1, y1: k.y1, x2: k.x2, y2: Math.min(k.y2, t.y1) }, { x1: k.x1, y1: Math.max(k.y1, t.y2), x2: k.x2, y2: k.y2 },
  { x1: k.x1, y1: Math.max(k.y1, t.y1), x2: Math.min(k.x2, t.x1), y2: Math.min(k.y2, t.y2) }, { x1: Math.max(k.x1, t.x2), y1: Math.max(k.y1, t.y1), x2: k.x2, y2: Math.min(k.y2, t.y2) },
].filter((b) => b.x2 > b.x1 && b.y2 > b.y1));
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
  // Text that stays as drawn (a credit, a watermark, noise, free English) is no erase's to take, wherever a neighbouring unit's trace or flood reaches: a job keeps the boxes of
  // every such part but those of its own balloons (the leftovers of its own lettering) and of parts merged into it, minus its own text box (what lies inside that is its to erase).
  const balloons = new Set(todo.flatMap((p) => p.balloon ?? [])), keeps = parts.filter((p) => !todo.includes(p) && !p.merged && !(p.balloon && balloons.has(p.balloon))).map((p) => round(p.text));
  const jobOf = (ps: Part[]): Job => {
    const balloon = ps[0]!.balloon, members = balloon && [...new Set(ps.flatMap((p) => [...p.members!]))].map((i) => balloon.members.get(i)!), text = round(ps.map((p) => p.text).reduce(union));
    // `bubble` is the balloon's box: its detector boxes and its lettering (a tall balloon the detector boxed only in part has lettering, grown over the glyphs the box cut, in the rest, and
    // its room is flooded over all of it); `detected` is the detector's boxes alone, where the flood is seeded
    const detected = members && round(members.map((m) => m.box).reduce(union));
    return { text, keep: keeps.flatMap((k) => outside(k, text)), free: !balloon, ruby: ps.flatMap((p) => p.ruby).map(round), ...(members && { bubble: round(union(detected!, text)), detected, columns: members.flatMap((m) => m.owned).map(round) }) };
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
  // A job the cleaner rejected keeps its original lettering and gets no unit; `finished` still indexes every job. Only these final refusals are logged (the harness reports them as text left untranslated).
  for (const [i, ps] of groups.entries()) if (cleaned[i]!.rejected) { const t = round(ps.map((p) => p.text).reduce(union)); env.log(`clean: kept original lettering at ${t.x1},${t.y1}-${t.x2},${t.y2} (${ps[0]!.free ? "free" : "bubble"}): ${cleaned[i]!.rejected}`); }
  const kept = groups.flatMap((_, i) => cleaned[i]!.rejected ? [] : [i]), cs = kept.map((i) => cleaned[i]!);
  const units: Unit[] = [], lettering: Lettering[] = [];
  for (const [k, i] of kept.entries()) {
    const ps = groups[i]!, p = ps[0]!, c = cs[k]!, chatKind = p.kind === "chat";
    if (chatKind) p.en = p.en!.replace(CHAT_BREAK, "\n");
    const lines = p.en!.split("\n");
    // left-aligned rows only for text that is actually "name: message" lines (the translator sometimes calls an ordinary bubble "chat": seen, a gasp in a speech
    // bubble rendered left-aligned and overflowing) or a bulleted/numbered list
    const marked = lines.filter((l) => LIST_LINE.test(l)).length, list = marked >= LIST_ITEMS && marked >= LIST_MARKED * lines.length;
    const chat = ps.length === 1 && ((chatKind ? lines.length >= CHAT_MIN_LINES : lines.length >= CHAT_MIN_LINES_PLAIN) && lines.filter((l) => CHAT_LINE.test(l)).length >= CHAT_NAMED * lines.length || list);
    const said = ps.map((q) => (chat ? (list ? lines.map((l) => l.replace(LIST_MARK, "• ")).join("\n") : q.en!) : q.en!.replace(/\s*\n\s*/g, " ")));
    const layout = ps.map((q) => q.layout).reduce(union), lw = layout.x2 - layout.x1, lh = layout.y2 - layout.y1;
    // Validated caption containers bound the lettering; only erased free text on a flat surround may grow: the room its paper leaves. Where the ring is not flat (a white caption box on black ground) the English would grow onto the ground.
    const grown = p.free && !c.area && c.erased && c.flat && !chat
      ? round({ x1: Math.max(0, layout.x1 - lw * FREE_GROW_X), y1: Math.max(0, layout.y1 - lh * FREE_GROW_Y), x2: Math.min(W, layout.x2 + lw * FREE_GROW_X), y2: Math.min(H, layout.y2 + lh * FREE_GROW_Y) }) : undefined;
    const room = p.free && c.area ? c.area : grown ? round(paperRoom(img.data, W, H, layout, grown, c.bg, ART_ROW, airFor(AIR_DEFAULT, Math.min(lw, lh), lw))) : p.free ? c.box : round(layout);
    // Lettering with a glow (`LetterStyle.ink`: the face's own box) is centred on its face: the detector box and the block growth reach over the glow's tail, which is no lettering. It never moves past a side the art ended.
    const a = p.free && !c.area && c.style?.ink ? centreOn(room, c.style.ink, grown && room.y1 > grown.y1 ? room.y1 : 0, grown && room.y2 < grown.y2 ? room.y2 : H) : room;
    // the patch covers whatever was painted, which can poke past the text box
    const interior = c.interior && { y0: c.interior.y0, step: c.interior.step, spans: c.interior.spans, ...(c.interior.shape && { shape: true as const }) };
    const text = round(ps.map((q) => q.text).reduce(union));
    units.push({ box: c.box, area: a, ...(p.free && c.area && { contained: true as const }), bg: c.bg, fg: c.fg, patch: c.erased ? "pending" : undefined, en: said.join(" "), src: ps.map((q) => q.src).join("\n"), text, kind: p.kind, chat, glyphH: c.glyphH, interior, stroke: c.stroke, style: c.style });
    lettering.push({ said, seeds: ps.map((q): [number, number] => centre(q.text)), texts: ps.map((q) => round(q.text)), srcs: ps.map((q) => q.src), floods: floods[i], bubble: !p.free && !chat, rtl: lobesRtl(env.dir, p.src) });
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
  const raw = await detectChunks(env, img, chunks), dets = raw.map(withoutLogos(img));
  // a logo is kept as drawn, not forgotten: its boxes are no erase's to take (the stamps' `ignore`), and stamps repeat over every detection, so dropping a coloured one leaves its group a stamp
  const logos = raw.flat().filter((d) => d.cls !== 0 && !dets.some((ds) => ds.includes(d))).map((d) => d.box);
  const wm = watermarks(raw.flat(), img.width, img.height), { isWatermark } = wm, ignore = [...wm.ignore, ...logos.map(round)], texts = wm.texts.filter((t) => !logos.includes(t));
  const regions = dets.map((ds) => regionsOf(img, ds, isWatermark, ignore));
  const { lang, final, read, ruby, garbled, unsure, shown } = await readPage(env, img, dets, regions);
  let framed: Box[] | undefined;
  const rtl = env.dir !== "ltr", pg: Page = { img, dets, regions, read, final, ruby, garbled, unsure, shown, ignore, texts, rtl, frames: () => (framed ??= panelFrames(img.data, img.width, img.height, rtl)) };
  let nextId = 1;
  // one translate call for the whole window: chunks were translated one call each, ~2 s apiece, strictly in series
  const built = chunks.map((_, k) => chunkParts(pg, k, () => nextId++)), parts = built.flatMap((b) => b.parts), bubbles = built.flatMap((b) => b.bubbles);
  let later: Promise<Record<number, string | null>> = Promise.resolve({});
  return {
    lang,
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
