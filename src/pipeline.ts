// Image → translated text units. Environment-agnostic: runs in the extension background page and under Bun.
// detect (on-device model) → drop watermarks → read crops with on-device OCR → translate and label with the chosen
// provider (rolling context; drops credits, watermarks, sound effects and OCR noise) → colors + cleaned patches.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import { gutterRows, planCuts, quietRow } from "./strip";
import type { ShapeFn } from "./bubble-net";
import { balloonInside, cleaner as makeCleaner, type Cleaned, type Interior, type Job, type Plan } from "./clean";
import { foreignHan, kanaPoor, TILT_LETTERS } from "./charspot";
import { AIR_DEFAULT, airFor, apart, balloonParts, meet, without, type Rows } from "./typeset";
import { orderPanels } from "./panels";
import { JOIN_EDGE } from "./join";
import { components, dilate, GLOW_REACH, growBlock, growColumn, growGlyphs, INK, luma, median, medianRgb, MOSTLY_INK, paperRoom, ringStats, paint, type Box, type Mask, type Rgb } from "./pixels";
import { cut as copyOf } from "./resample";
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
  /** whether something in the image's own rows ends at its top / bottom edge (`JOIN_EDGE`) */ ends: { above: boolean; below: boolean };
  lang: Lang | undefined; /** some text stands outside every balloon: its erase may need the art models */ overArt: boolean; sources: string[]; regions: { box: Box; src: string }[];
  /** the units, cleaned except those marked `pending` (text over art, still being inpainted) */
  /** `early` is given balloons whose English is whole before the reply is (see `earlyUnits`): a preview, the units returned at the end hold them again. Without a unit it takes back all it gave: that reply failed and another is asked for */
  translate(ctx: Context, early?: (u?: Unit) => void): Promise<Unit[]>;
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
/** How one utterance of a balloon of several is spoken, where it differs from the balloon: its own voice picks its font (settings.ts `voiceOf`). */
type PicVoice = "cry" | "monster" | "typed";
type Spoken = { kind?: string; emphasis?: true; voice?: PicVoice };
export type Unit = { box: Box; area: Box; contained?: true; bg: Rgb; fg: Rgb; patch?: string; pending?: boolean; en: string; parts?: ({ en: string; room: Rows } & Spoken)[]; spread?: true; rooms?: ({ en: string; box: Box; src: string; room: Rows } & Spoken)[]; src: string; text?: Box; kind: string; emphasis?: true; voice?: PicVoice; chat: boolean; interior?: Rows; glyphH?: number; stroke?: boolean; style?: LetterStyle; /** the original lettering is turned by this (radians, clockwise), and the English with it */ tilt?: number; /** a row of a list or table: left as drawn where its English has no readable size; `rowOf`: the list's own box (rows of one list share a size and an edge), `rowBox`: the line's own ink extent */ row?: true; rowOf?: Box; rowBox?: Box; label?: true };
/** `area` moved down or up (not resized, not sideways: a glow reaches about as far to either side, but further below or above the glyphs than the other way when art or a gradient shapes it) so that its middle row is the middle row of `face`, as far as the rows `top` to `bottom` allow (the page, or the art that ended the area: `paperRoom`). */
export const centreOn = (area: Box, face: Box, top: number, bottom: number): Box => {
  const dy = Math.max(top - area.y1, Math.min(bottom - area.y2, (face.y1 + face.y2 - area.y1 - area.y2) / 2));
  return { x1: area.x1, y1: Math.round(area.y1 + dy), x2: area.x2, y2: Math.round(area.y2 + dy) };
};
/** `u` moved `dy` px down: a window of a taller image is analysed in its own coordinates. */
export const shifted = (u: Unit, dy: number): Unit => {
  const down = (b: Box): Box => ({ ...b, y1: b.y1 + dy, y2: b.y2 + dy }), rows = (r: Rows): Rows => ({ ...r, y0: r.y0 + dy }), each = (l: { en: string; room: Rows }[]) => l.map((p) => ({ ...p, room: rows(p.room) }));
  return { ...u, box: down(u.box), area: down(u.area), ...(u.text && { text: down(u.text) }), ...(u.rowOf && { rowOf: down(u.rowOf) }), ...(u.rowBox && { rowBox: down(u.rowBox) }), ...(u.style?.ink && { style: { ...u.style, ink: down(u.style.ink) } }), ...(u.interior && { interior: rows(u.interior) }), ...(u.parts && { parts: each(u.parts) }), ...(u.rooms && { rooms: u.rooms.map((p) => ({ ...p, box: down(p.box), room: rows(p.room) })) }) };
};
export type DetectFn = (chw: Float32Array, w: number, h: number) => Promise<{ labels: ArrayLike<number | bigint>; boxes: ArrayLike<number>; scores: ArrayLike<number> }>;
/** A model's answer to the voice request (pipeline.ts `VOICE_SYSTEM`). */
export type VoiceReply = { items: { id: number; voice: PicVoice | "none" }[] };
export interface Env {
  detect: DetectFn;
  /** Language of the previous pages of this series: used when a page has nothing readable to tell from */
  lang?: Lang;
  /** `text`: the crop's text (lines joined with \n); `"auto"` instead returns the language of its text ("" when unreadable),
   * optionally followed by `\n` and the text as that language reads it (what `ocr(img, lang)` would return). `ruby`:
   * furigana columns beside it, in crop pixels. `garbled`: scribble, no text to translate (see ocr.ts). `mass` (`"auto"`): how confidently that language read it, the vote's weight; `letters` (`"auto"`, Chinese): the letters of the reading that comes back without its text. `series`: with `"auto"`, the language of the series so far, a first guess that saves asking every recognizer. The image's pixels may be transferred away */
  ocr(img: Img, lang: Lang | "auto", series?: Lang, spot?: Img): Promise<OcrResult>;
  /** base64 lossless PNG (no data: prefix), opaque only where the cleaning painted */
  patch(img: Img, box: Box, masks: Mask[]): Promise<string>;
  /** the eraser for text over art; absent: such text gets a solid box */
  inpaint?: Inpainter;
  /** the balloon shape net (bubble-net.ts); absent (and for a box it sees no balloon in): a bubble has no measured interior, its lettering is erased as over art and the English set where it stood */
  shape?: ShapeFn;
  /** the panel net (panel-net.ts): the page's panel boxes in page px, in no order; absent or failing: no panels, the page reads in bands */
  panels?: (img: Img) => Promise<Box[]>;
  /** draws one JPEG (base64, no data: prefix) per panel that holds one of `items`, from the page's pixels (background.ts); absent: no voice pictures */
  pictures?: (img: Img, items: { id: number; box: Box }[], panels: Box[]) => Promise<string[]>;
  /** whether "More voices" is still on, asked right before pictures are used: a page may wait a while for its translation */
  picturesOn?(): Promise<boolean>;
  /** called when a unit was left as drawn only because the glyph net was busy, or a neighbour image could not be fetched: these units are not the page's last word, so they are not worth caching */
  partial?: () => void;
  /** diagnostics: receives every mask the cleaning paints */
  trace?: Mask[];
  settings: Settings;
  /** sampling temperature of this page's translation request (absent: 0); "translate again" asks with a higher one */
  temperature?: number;
  /** the user's reading direction for this site (absent: inferred, see `lobesRtl` and `readingOrder`): where lettering is read right to left or left to right */
  dir?: Dir;
  /** This page's stored provider replies by `replyKey` (absent: every page asks the provider); voices have keys of their own */
  replies?: { get(key: string): Promise<Reply | undefined>; set(key: string, reply: Reply): Promise<void>; getVoice?(key: string): Promise<VoiceReply | undefined>; setVoice?(key: string, reply: VoiceReply): Promise<void> };
  log(msg: string): void;
}

/** `cut`: the detector's own box, kept when `growGlyphs` grew `box` (the OCR crop's margin is measured on it). */
/** cls 0 bubble, 1 text_bubble, 2 text_free. `row`: a row of a list or table, its own text; `vouched`: a label taken under `TEXT_FLOOR` (`weakLabels`). */
type Det = { box: Box; cls: number; score: number; cut?: Box; row?: true; rowOf?: Box; rowBox?: Box; vouched?: true };
/** `ruby`: furigana boxes (page px) beside the part's lettering, erased with it. `garbled`: every box read into it is scribble. */
type Part = { id: number; kind: string; emphasis?: true; voice?: PicVoice; noVoice?: true; src: string; text: Box; layout: Box; free: boolean; ruby: Box[]; /** the page reads as manga (`inColumns`) */ columns: boolean; tilt: number; en?: string; continues?: boolean; caption?: boolean; garbled: boolean; balloon?: Balloon; members?: Set<number>; merged?: true; row?: true; rowOf?: Box; rowBox?: Box; label?: true };
/** A drawn balloon, decided once per page: the detector bubbles that are one balloon, each with its box and every lettering box in it.
 * Its translated parts (one per utterance, see `analyzeImage`) are erased and lettered together, over the members they sit in. */
type Balloon = { members: Map<number, { box: Box; owned: Box[] }> };
/**
 * A `faint` reading (no sure letter, see ocr.ts) is scribble when its crop is a large balloon: at least this share of the page width squared, which stays the same
 * at any resolution of the page. Over 1746 Japanese readings of three works 42 were faint and 13 stray: the 12 in crops of 3.5% or more are 11 drawn effects,
 * scribbles and art and one notice board read as "要"; the 38 below (0.3% to 2.5%) are bold gasps the recognizer cannot read and small art, which still go to the
 * translator. THIN.
 */
const FAINT_SCRIBBLE = 0.03;
/**
 * Ink is grown by this many px into the walls of the paper test of `sharePaper`: the narrowest neck that still joins two lettering boxes is a little over twice
 * that wide. `SENTENCE_WALL`: two columns of one sentence join into one part (a hole in a printed line or two outlines touching must not join two sentences).
 * `BALLOON_WALL`: bubbles are one balloon (a layout and erase decision).
 */
const SENTENCE_WALL = 3, BALLOON_WALL = 4;
/** A page taller than this many widths is a webtoon strip: its edge stamps are dropped (`watermarks`, `inEdgeStrip`), and a tall one is analysed in windows (background.ts). Was written twice as `3 * W`. */
export const STRIP = 3;
/**
 * Where a caption run stops: a box whose reading ends in one of these ends its sentence, and the next box starts a new run (`runsOf`). `COLUMN_END`: where the
 * column read first in one balloon ends an utterance, so the next column is a new utterance and not the rest of the sentence (`balloonSets`).
 */
const RUN_END = /[。．.!?！？…‥」』"”~～♥♡]\s*$/u, COLUMN_END = /[。？?♥♡~～」』）)]$/;
/**
 * Share of the ring round a free text box within 40 levels of its median colour (`ringStats`) from which the surface is flat: a caption, which may start a run and
 * be continued by the line below. The same measure as pixels.ts `FLAT_SURROUND` (0.8) and deliberately not the same number: they decide different things and the
 * 0.80-0.85 band goes opposite ways. THIN.
 */
const CAPTION_FLAT = 0.85;
type TlItem = { id: number; kind?: string; en: string; same_as?: number | null; voice?: string };
/** A provider's parsed reply. */
export type Reply = { items: TlItem[]; glossary_add: Record<string, string> };

/** Whether two boxes overlap, or lie less than `near` px apart on both axes. */
const touch = (a: Box, b: Box, near = 0) => a.x1 < b.x2 + near && a.x2 > b.x1 - near && a.y1 < b.y2 + near && a.y2 > b.y1 - near;
const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
const area = (a: Box) => (a.x2 - a.x1) * (a.y2 - a.y1);
const iou = (a: Box, b: Box) => overlap(a, b) / (area(a) + area(b) - overlap(a, b) || 1);
/**
 * Two parts' boxes are the same text when the smaller is covered at least this much by the other: two boxes of one bubble that read the same line (`add`), two
 * readings of one block (`sameBlock`). One constant for the two, which were two 0.6s. THIN.
 */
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
/** A reply's text with the HTML line breaks some models write inside strings as JSON ones. */
const unbroken = (s: string) => s.replace(/<br\s*\/?>/gi, "\\n");
function json(s: string) {
  const t = unbroken(s), start = t.indexOf("{");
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
// A credit/site stamp, never plain dialogue: a URL, a whole-line single-case domain ("Mira.To", "basta.Me voy" are speech), a "read first at"/"visit" marker, or a
// credits label followed by a handle, domain, group word or name. not tuned: the numeric quantifiers of these credit patterns ({3,} label length, {0,40} and
// {0,30} between the two halves of a marker, {1,3} words of a name) are regex shape, not score cut-offs.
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
/**
 * A box wholly inside the outer 15% of a strip's width (left: right edge at or before 15%; right: left edge at or after 85%) is a site stamp and is dropped
 * without a repeat check (`inEdgeStrip`): webtoon lettering is horizontal and sits inward, and a stamp cut by a chunk edge has no twin for `watermarks` to match.
 * Another question than `EDGE` (12%: where a repeat of three is enough and a stamp may be 0.4 W wide), so the two bands are not merged. THIN.
 */
const EDGE_STRIP = { left: 0.15, right: 0.85 };
const inEdgeStrip = (b: Box, W: number) => b.x2 <= W * EDGE_STRIP.left || b.x1 >= W * EDGE_STRIP.right;

// --- detection: square tiles (the model trained on 640×640 resizes of vertically split webtoons), then suppression.
// All tiles are submitted at once: the environment runs them in parallel (background: a pool of workers).
/**
 * A box edge this many px from an internal tile seam was cut by the seam (`atSeam`): tiles overlap by a quarter of their height, so the next tile returns the box
 * whole, and a seam-cut pair is unioned instead of one of them dropped (`CLIP_PAIR`). THIN.
 */
const SEAM_TOL = 4;
/** Two seam-cut boxes are the halves of one box when their x extents (|dx1| + |dx2|) differ by at most this share of the wider box. THIN. */
const CLIP_PAIR = 0.25;
/** Score floors of the detector's detections: a bubble below 0.5 (a 0.44 false bubble swallowed narration) and text below 0.4 (real narration scored 0.47) is dropped. THIN. */
const BUBBLE_FLOOR = 0.5, TEXT_FLOOR = 0.4;
/**
 * A detected bubble is no balloon when the text in it spans more than this share of its width and of its height: the detector boxed the lettering itself (loose
 * narration, a caption without a frame, a site's line). A balloon keeps air around its text. Kept as one, the English got a box smaller than the original
 * lettering and the translator was told it is dialogue. THIN.
 */
const HUGGED = 0.975;
/** Same-class detections with an IoU above this are one detection (the lower score is dropped). THIN. */
const DUP_IOU = 0.4;
/** A same-class box with at least this share of its area inside another is a duplicate (not for a seam pair). THIN. */
const DUP_CONTAIN = 0.8;
/** The same line found as both text classes (text_bubble and text_free) is one box when their IoU is above this. THIN. */
const TWIN_IOU = 0.7;
/**
 * A text box scoring at least this (and under `TEXT_FLOOR`) is a vote for a column of display lettering (`weakColumns`): display lettering far larger than the
 * text the detector was trained on (a magazine's title down the page edge) scores 0.15-0.32 in pieces of a glyph or two and never as one box. THIN.
 */
const WEAK_FLOOR = 0.15;
/** A column of weak boxes is a title (`weakColumns`) with at least this many distinct votes: pieces that are not near copies of each other. THIN. */
const WEAK_VOTES = 3;
/**
 * A weak column is a title only when it is at least this share of the page's width: smaller lettering that the detector lost is not display lettering. `tall`
 * (`TALL_BOX`, 1.6) decides the rest. THIN.
 */
const WEAK_WIDE = 0.08;
/**
 * A kept free box inside a recovered column is the column's own furigana when it is at most this share of the column's width: `RUBY_BESIDE.narrower` of ocr.ts
 * (0.55: a ruby column is narrower than its base) reused, not tuned here (its evidence is in ocr.ts).
 */
const WEAK_RUBY = 0.55; // not tuned: RUBY_BESIDE.narrower of ocr.ts, reused
/**
 * A recovered column that holds this many kept text boxes wider than furigana is no title but a block of text the detector found whole, whose weak pieces were the
 * art between its lines: it is dropped. A whole count.
 */
const WEAK_TEXT = 2;
/**
 * Display lettering the detector cannot box (a vertical magazine title, 少年は渇望する…！: four distinct pieces at 0.15-0.32 (thirteen with copies), and a box of 0.47 for
 * its furigana alone) is recovered from its weak detections. Free-text boxes scoring `WEAK_FLOOR` to `TEXT_FLOOR` that lie in no kept box are first deduplicated
 * like the detector's own (`DUP_IOU`, `DUP_CONTAIN`), then chained when their x extents agree (`CLIP_PAIR`) and each is less than a column width from the next. A
 * chain of `WEAK_VOTES` or more, at least `WEAK_WIDE` of the page wide and `tall`, is one text box over the column, as strong as its strongest vote, and
 * `growColumn` takes it to where its ink ends (the detector saw about half of this title: 548 of 1035 rows). A kept free box inside it that is no wider than
 * `WEAK_RUBY` of the column is the title's furigana, which the detector does find: dropped, since the column's reading and erase cover it (it was sent alone as
 * '…' and lettered beside the unread title). A column that holds `WEAK_TEXT` kept boxes wider than that is no title: the detector found its text whole. Vertical
 * columns only (a horizontal title is a row the detector scores whole).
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
  const bubbles = kept.filter((k) => k.cls === 0);
  const hugged = (k: Det) => {
    const own = kept.filter((t) => t.cls !== 0 && bubbleOf(t.box, bubbles) === k).map((t) => t.box);
    if (!own.length) return false;
    const t = own.reduce(union), b = k.box;
    return t.x2 - t.x1 > HUGGED * (b.x2 - b.x1) && t.y2 - t.y1 > HUGGED * (b.y2 - b.y1);
  };
  const found = [...kept.filter((k) => k.cls === 0 ? !hugged(k) : !columns.some((c) => overlap(k.box, c.box) >= DUP_CONTAIN * area(k.box) && k.box.x2 - k.box.x1 <= WEAK_RUBY * (c.box.x2 - c.box.x1))), ...columns];
  const lists = found.map((d) => (d.cls !== 0 && !bubbleOf(d.box, bubbles) ? listRows(img, raw, d) : undefined)), rows = lists.flatMap((r) => r ?? []);
  // a row the detector also kept on its own is the list's row, not a second box
  const rowSame = (r: Det, d: Det) => sameDet(r, d) || (!!r.row && overlap(r.box, d.box) > 0.5 * Math.min(area(r.box), area(d.box)));
  const listed = rows.length ? found.flatMap((d, i) => lists[i] ?? (rows.some((r) => rowSame(r, d)) ? [] : [d])) : found;
  return [...listed, ...weakLabels(img, raw, listed)];
}

/**
 * A free text box is a list, and its rows are read, translated and lettered each in its place, when it holds `LIST_ROWS` lines of ink or more, every two of them
 * at least `ROW_GAP` of a line's height apart, and the detector boxes every one of them on its own too (at `WEAK_FLOOR` or more: a menu's rows score 0.3-0.45
 * beside the box round all of them). A wrapped sentence or caption is set tighter, and the detector rarely boxes each of its lines. Kept as one box, a menu's
 * rows were lettered as one centred paragraph beside their icons. THIN.
 */
const LIST_ROWS = 3, ROW_GAP = 0.75;
/** A row line's ink extent inside `box`: its left and right edges, for the list's alignment (no change to the box read or erased). Ink that runs on above or below the row (a gauge or frame beside it) is none of its lettering. */
export const inkBox = (img: Img, box: Box): Box => {
  const W = img.width, x1 = Math.max(0, Math.round(box.x1)), y1 = Math.max(0, Math.round(box.y1)), x2 = Math.min(W, Math.round(box.x2)), y2 = Math.min(img.height, Math.round(box.y2)), w = x2 - x1, h = y2 - y1;
  const grey = (x: number, y: number) => { const i = (y * W + x) * 4; return (img.data[i]! + img.data[i + 1]! + img.data[i + 2]!) / 3; };
  const sample: number[] = [];
  for (let y = y1; y < y2; y += 2) for (let x = x1; x < x2; x += 2) sample.push(grey(x, y));
  const bg = median(sample), inked = (x: number, y: number) => y >= 0 && y < img.height && Math.abs(grey(x, y) - bg) > LINE_INK;
  const mask = new Uint8Array(w * h), todo: number[] = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (inked(x1 + x, y1 + y)) mask[y * w + x] = 1;
  const drop = (x: number, y: number) => { if (x >= 0 && x < w && y >= 0 && y < h && mask[y * w + x]) { mask[y * w + x] = 0; todo.push(y * w + x); } };
  for (let x = 0; x < w; x++) for (const [edge, beyond] of [[0, y1 - 1], [h - 1, y2]] as const) if (inked(x1 + x, beyond)) drop(x, edge);
  while (todo.length) { const p = todo.pop()!, x = p % w, y = (p - x) / w; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) drop(x + dx, y + dy); }
  let l = w, r = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) { l = Math.min(l, x); r = Math.max(r, x + 1); }
  return l < r ? { x1: x1 + l, y1: box.y1, x2: x1 + r, y2: box.y2 } : box;
};
/** The rows of the text box `d` if it is a list (`LIST_ROWS`, `ROW_GAP`), `raw`: every detection of its chunk. */
function listRows(img: Img, raw: Det[], d: Det): Det[] | undefined {
  const lines = textLines(img, d.box);
  if (lines.length < LIST_ROWS) return;
  const height = median(lines.map((l) => l.y2 - l.y1));
  if (lines.some((l, i) => i > 0 && l.y1 - lines[i - 1]!.y2 < ROW_GAP * height)) return;
  const inner = raw.filter((r) => r.cls !== 0 && r.score >= WEAK_FLOOR && inside(r.box, d.box));
  // a detection boxes a line when that is the only line it reaches into
  const boxed = (line: Box) => inner.some((r) => lines.every((l) => (l === line) === (r.box.y1 < l.y2 && r.box.y2 > l.y1)));
  return lines.every(boxed) ? lines.map((box): Det => ({ box, cls: d.cls, score: d.score, row: true, rowOf: d.box, rowBox: inkBox(img, box) })) : undefined;
}
/**
 * A short label under `TEXT_FLOOR` (a button, a stat in a status window) is taken only when a kept free text box vouches for it (`weakLabels`): in the same window
 * (the paper round both is one area, `sharePaper` at `SENTENCE_WALL`), lettered at the same size (`LINE_ALIKE`), and on its row (their middles level) or in its
 * column (their left sides or their middles in line, as menus set them), no further off than `LABEL_ALIGN` of its height and no further apart than `LABEL_GAP` of
 * its heights. Its reading must be sure too (`read1` in `readPage`). Art read as text is worse than a missed label. THIN.
 */
const LABEL_ALIGN = 0.5, LABEL_GAP = 2;
/** Whether the label `b` stands on the row of `k` or in its column (`LABEL_ALIGN`, `LABEL_GAP`). */
const beside = (b: Box, k: Box) => {
  const off = LABEL_ALIGN * (b.y2 - b.y1), near = LABEL_GAP * (b.y2 - b.y1);
  const row = Math.abs(b.y1 + b.y2 - k.y1 - k.y2) / 2 < off && Math.max(b.x1 - k.x2, k.x1 - b.x2) <= near;
  return row || (Math.min(Math.abs(b.x1 - k.x1), Math.abs(b.x1 + b.x2 - k.x1 - k.x2) / 2) < off && Math.max(b.y1 - k.y2, k.y1 - b.y2) <= near);
};
/** The height of the ink of a box's lines (the box's own when it shows none). */
const inkHeight = (img: Img, b: Box) => { const runs = inkRuns(img, b); return runs.length ? median(runs.map(([y1, y2]) => y2 - y1)) : b.y2 - b.y1; };
/** The detections under `TEXT_FLOOR` (at least `WEAK_FLOOR`) that are labels of a window: wider than tall, in no bubble and no kept box, and vouched for by a kept free text box that is wider than tall (`LABEL_ALIGN`). */
function weakLabels(img: Img, raw: Det[], kept: Det[]): Det[] {
  const bubbles = kept.filter((k) => k.cls === 0), texts = kept.filter((k) => k.cls !== 0);
  const peers = texts.filter((k) => k.box.x2 - k.box.x1 > k.box.y2 - k.box.y1 && !bubbleOf(k.box, bubbles));
  const out: Det[] = [], tried: Det[] = [];
  for (const d of raw.filter((d) => d.cls === 2 && d.score >= WEAK_FLOOR && d.score < TEXT_FLOOR).sort((a, b) => b.score - a.score)) {
    const b = d.box;
    // the best view of a label is the one judged: a weaker view of the same lettering, cut short, would stand where the whole line was not vouched for
    if (tried.some((k) => sameDet(k, d))) continue;
    tried.push(d);
    if (b.x2 - b.x1 <= b.y2 - b.y1 || bubbleOf(b, bubbles) || texts.some((k) => sameDet(k, d))) continue;
    let height: number | undefined;
    const vouches = (k: Det) => {
      if (!beside(b, k.box)) return false;
      const ratio = inkHeight(img, k.box) / (height ??= inkHeight(img, b));
      return ratio >= LINE_ALIKE.min && ratio <= LINE_ALIKE.max && sharePaper(img, b, k.box, SENTENCE_WALL);
    };
    if (peers.some(vouches)) out.push({ ...d, vouched: true });
  }
  return out;
}

/**
 * The detections of each chunk. A chunk shorter than a square tile (`side`: the image's width, the model's square) is squashed into one tile by `detectChunk`, and
 * the cut that made it can slice a balloon (a chunk edge is a seam the next tile never looks past). The model finds a big balloon in one aspect or the other, so
 * such a chunk is detected a second time on a square tile reaching past it (memoised: neighbouring chunks share it) and the two views are joined: a detection only
 * the square view has (and whose centre the chunk holds) is added, a box of the chunk cut at its edge (within `SEAM_TOL`) is replaced by the square view's box
 * that is the same detection (`DUP_IOU`, `DUP_CONTAIN`: the whole one it is half of), the rest of the squashed view stands. No number of its own. Chunks as tall
 * as the square (every strip) are detected once, as before. Cost: one more tile per such chunk, shared between neighbours.
 */
async function detectChunks(env: Env, img: Img, chunks: Box[]): Promise<Det[][]> {
  const side = Math.min(img.width, img.height), windows = new Map<number, Promise<Det[]>>();
  return Promise.all(chunks.map(async (c) => {
    const own = await detectChunk(env, img, c.y1, c.y2);
    if (c.y2 - c.y1 >= side) return own;
    const top = Math.min(c.y1, img.height - side), seen = await (windows.get(top) ?? windows.set(top, detectChunk(env, img, top, top + side)).get(top)!);
    const view = seen.filter((d) => centre(d.box)[1] >= c.y1 && (centre(d.box)[1] < c.y2 || c.y2 === img.height));
    const cut = (d: Det) => (c.y1 > 0 && Math.abs(d.box.y1 - c.y1) <= SEAM_TOL) || (c.y2 < img.height && Math.abs(d.box.y2 - c.y2) <= SEAM_TOL);
    const kept = own.filter((d) => !(cut(d) && seen.some((w) => sameDet(w, d))));
    return [...kept, ...view.filter((w) => !kept.some((d) => sameDet(w, d)))];
  }));
}
/** The rows [from, to) of `img`, as a view (no copy). */
const rowsOf = (img: Img, from: number, to: number): Img => from === 0 && to === img.height ? img : { data: img.data.subarray(from * img.width * 4, to * img.width * 4), width: img.width, height: to - from };
/** One detection seen in two views of the image. */
const sameDet = (a: Det, b: Det) => (a.cls === 0) === (b.cls === 0) && (iou(a.box, b.box) > DUP_IOU || overlap(a.box, b.box) >= DUP_CONTAIN * Math.min(area(a.box), area(b.box)));

/**
 * The balloons a join of the page with a neighbour's rows cuts, found whole by a square tile across the join; `from`, `to`: the page's own rows of
 * `img`, `chunks`: their detections. Only what straddles the join counts, with the lettering inside such a balloon: it joins the piece of it the page's rows showed
 * (their chunk at that edge gets what they did not show at all). The page's own rows are detected as without neighbours, so those change no other reading; a box of
 * the tile that is two of the page's own (two joined lobes) is dropped, as `detectChunk` does. Returns the neighbours' lettering on that tile that stays theirs: not
 * read, never erased.
 */
async function detectJoins(env: Env, img: Img, from: number, to: number, chunks: Det[][], strip: boolean): Promise<Box[]> {
  const side = Math.min(img.width, img.height), theirs: Box[] = [];
  for (const [join, edge] of [[from, 0], [to, chunks.length - 1]] as const) {
    if (join <= 0 || join >= img.height) continue;
    const top = Math.max(0, Math.min(join - (side >> 1), img.height - side));
    const tile = withoutLogos(img, strip)(await detectChunk(env, img, top, top + side));
    const across = tile.filter((d) => d.box.y1 < join && d.box.y2 > join), balloons = across.filter((d) => d.cls === 0);
    for (const d of tile) {
      if (across.includes(d) || (d.cls !== 0 && bubbleOf(d.box, balloons))) {
        const pieces = chunks.flat().filter((o) => sameDet(o, d));
        if (!pieces.length) chunks[edge]!.push(d);
        else if (pieces.length === 1 && across.includes(d)) pieces[0]!.box = union(pieces[0]!.box, d.box); // lettering the join does not cut keeps the page's own box (and reading)
      } else if (d.cls !== 0 && (d.box.y2 <= from || d.box.y1 >= to)) theirs.push(round(d.box));
    }
  }
  return theirs;
}

/**
 * What `stylised` calls ink and what it counts as a hue. `ink`: a pixel is ink when one of its channels differs from the box's median colour by more than this;
 * `sat`: it has a hue when its channels spread by at least this (not tuned: that logo's two colours spread 140 and 150); no measured margin on either. `share`:
 * each of two hues holds at least this share of the ink; `conc`: and the two biggest of the six 60 degree bins hold at least this share of the coloured ink (a
 * gradient spreads over many hues, a logo has two). THIN.
 */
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

/**
 * A free text box is a margin strip of a book page (a publisher's column down the page edge: a Jump page's logo, issue number, blurb and release date are one
 * detector box 73 x 1123 px of 870 x 1270; a zh-soshiki-2 ad strip is 66 x 1033 of 1114 x 1600) when it is at least `span` of the page's height and at least
 * `aspect` times as tall as wide. Its lettering is the publisher's, not the story's: the box and every text box inside it are never read, translated or erased,
 * and stay `logos` ignore boxes. Book pages only (`STRIP`): no webtoon was measured. A frame signal does not find it: the panel net cuts the strip into slivers of
 * its own and the ring round it is as flat as a title's (0.62 to 0.74). THIN.
 */
const MARGIN_STRIP = { span: 0.5, aspect: 12 };
/** A chunk's detections without its logos: the text boxes that are `stylised`, and the free ones that are a `MARGIN_STRIP` with every text box inside one (its logo, its issue number); and a bubble that held only those (the detector boxes a logo as a bubble too; a bubble with a text box of its own is kept: its art may be coloured, a food ad round a balloon). */
const withoutLogos = (img: Img, strip: boolean) => (ds: Det[]): Det[] => {
  const bubbles = ds.filter((d) => d.cls === 0), isStrip = (d: Det) => d.cls !== 0 && !bubbleOf(d.box, bubbles) && !strip && d.box.y2 - d.box.y1 >= MARGIN_STRIP.span * img.height && d.box.y2 - d.box.y1 >= MARGIN_STRIP.aspect * (d.box.x2 - d.box.x1);
  const strips = ds.filter(isStrip), logos = ds.filter((d) => d.cls !== 0 && (stylised(img, d.box) || strips.some((s) => s === d || inside(d.box, s.box))));
  const held = (d: Det, texts: Det[]) => texts.some((t) => bubbleOf(t.box, bubbles) === d);
  return ds.filter((d) => (d.cls === 0 ? !held(d, logos) || held(d, ds.filter((t) => t.cls !== 0 && !logos.includes(t))) : !logos.includes(d)));
};
/** Kinds that get no lettering. A bubble holds dialogue even when it is a lone sound ("아!", "아흣♥"): only a drawn sfx is junk. */
const blank = (kind: string, free: boolean) => kind === "credit" || kind === "watermark" || kind === "noise" || (kind === "sfx" && free);
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u, CJK_LETTER = new RegExp(CJK, "gu");
/** The CJK letters a label taken under the detector's floor must read as (`weakLabels`): one glyph read off a button or art is no label. */
const LABEL_LETTERS = 2;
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
 * English that is only the Hepburn spelling of its own kana ("ルツ" → "Rutsu") is a drawn sound effect that was romanized, not translated. Spellings made only of
 * voiced-interjection letters (h a e i o u n m: Ha, Haa, Nn, Hehe) are kept: those are real laughs and gasps. Only free text is tested (`applyReply`): a bubble is
 * dialogue, and a breath the model spelled "Fuu…♥" or a cut-off "Sa—♥" is still its line. No length floor is needed: a spelling of one letter (a i u e o n) is
 * always such a voiced letter, so it never passes the last test.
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
/**
 * `boxy` calls a bubble box a rectangular caption frame when all four corner squares are mostly the box's median luminance: a pixel counts when it is within
 * `BOXY_LUMA` levels (of 255) of that median, a square when `BOXY_SHARE` of its pixels count. An ellipse covers at most π/4 of its box, so its corners are paper
 * and score near 0. THIN.
 */
const BOXY_LUMA = 40, BOXY_SHARE = 0.9;
/**
 * A rectangular frame (a caption box) fills its detector box into the corners; an elliptical balloon leaves them to the
 * panel (an ellipse covers at most π/4 of its box), and a tilted frame leaves them too. True when all four corner
 * squares are mostly the box's median luminance.
 */
const boxy = ({ data: px, width: W, height: H }: Img, b: Box, text?: Box) => {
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
    // the outline of an oval balloon cuts its corners off, white page or not (on paper too dark for `sharePaper` the corners' colour has to do)
    return near >= BOXY_SHARE * s * s && (!text || 3 * bg < PAPER_INK || sharePaper({ data: px, width: W, height: H }, text, { x1: cx!, y1: cy!, x2: cx! + s, y2: cy! + s }, SENTENCE_WALL));
  });
};
/**
 * A caption box of fewer letters than this (any script) never opens or joins a run: a fragment of one to three letters ("はあ", "No") is its own item, not the head
 * of a sentence that goes on in the next box (`runsOf`).
 */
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
/**
 * A new glossary name is believed when `NAME_BLOCKS` (2) separate source blocks write it; a key with a title or suffix round the name (女帝ヴェグナリア) may stand for its
 * longest single-script run (the core) when that has `NAME_CORE_MIN` (3) characters.
 */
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

/** The longest run of one repeated character the model is sent; a longer run is cut to this many (a drawn stretch like いやああ…, 61 あ). */
export const MAX_RUN = 12;
const cutRuns = (s: string) => s.replace(new RegExp(`(.)\\1{${MAX_RUN},}`, "gsu"), (m, c: string) => c.repeat(MAX_RUN));

/** The translation prompt. Editing it asks the provider again (`PROMPT_ID`). */
const SYSTEM = `You translate manga and webtoon text (Korean, Japanese, Chinese including simplified/traditional, or Spanish) into natural, concise English, like a good scanlation.
- Sentence case, never ALL CAPS (interjections excepted). Preserve names and address terms, including unnie/eonni, hyung/hyeong, noona/nuna, oppa, sunbae, senpai and honorific suffixes (-ssi, -san, -kun, -chan, -sama). Never replace an uncertain address term with a guessed name, referent or exclamation. Keep its source spelling when the story does not establish a referent; genuine exclamations still translate normally.
- Japanese manga/doujin dialogue: preserve each speaker's register (rough, teasing, hesitant, formal) consistently. Sentence-final particles express attitude, not extra literal words; avoid stiff literal syntax and invented subjects. Translate meaningful onomatopoeia spoken inside bubbles naturally; drawn sound effects outside bubbles remain sfx. Read vertical columns top-to-bottom, right-to-left (OCR has already ordered them).
- Coarse words keep the register of the source word, in any language: never soften, censor or upgrade. Clinical words stay clinical, crude slang stays crude.
- A bare duration (N秒, N分, N時間) says how long something lasts ("next round: 5 seconds"); write "in N seconds" only when the source has an after/within word (後, で, 以内, 経ったら).
- Chinese names normally use pinyin, surname first, unless the glossary or a Japanese work's established names indicate otherwise. Chinese doujin scanlations may retain Japanese names/honorifics: preserve that setting, not an invented Chinese relocation. Do not invent explanatory translation notes or missing story details.
- Chat messages: one message per line (separate lines with \n). Keep usernames, @handles and emotes unchanged; translate only the message.
- Never add chat usernames, handles, groups, sites, or credits to the glossary.
- Narration must be especially concise so it fits the original line.
- Keep it short enough to fit the original space.
- Moans, gasps, laughs and other voiced sounds, in any language (아앙, 흐읏, 헉, あっ, んっ, はぁ, ¡HNNG!…), become short English interjections (Ah!, AHN♥, HAAH…, NGH!, Ugh), keeping the stretch of the original. Laughs become English laughs, whatever the source sounds like: うふ…♥ / うふふ / ふふ / JUJU → "Hehe…♥", ははは / JAJA → "Haha", ㅋㅋ → "Heh heh", and a trailing w / ww / ｗ / 草 after Japanese text → "lol" (or "haha"), never a kept letter w. Never words, never romanized syllables ("Yah-hae Aeng", "Ufu", "Haing" are wrong), never the original letters. A sound you cannot clearly read as a click, hum or other specific noise is a plain moan (Ah, Hah, Ngh), never Tch, Mmm or Bow. Hearts (♥ ♡) mark pleasure or affection: a bare ッ/っ or other cut-off sound beside a heart is a gasp or moan ("Ah♥", "Hah♥", "Ngh♥"), never annoyance like "Tch"; keep the hearts. Only meaningless sounds are interjections: short names, address terms and real words stay words (아니 is "No", 네/응 "Yes/Yeah", 비다 "It's raining").
- Output English. Only names and honorifics stay romanized (김민수 → Kim Min-su, 田中 → Tanaka; Japanese family name first) when their reading is supported by the source or glossary; if it is uncertain keep the source lettering. Slang, loanwords and mimetic words are translated, never romanized (ざまあ → "Serves you right", マゾ → "masochist"). A word is a name only if the glossary or the story uses it as one and it is clearly readable: never turn an ordinary word or garbled OCR into a name or guessed reading (translate around the fragment), and never silently assign a plausible different name. glossary_add: only names clearly written in src.
- Korean and Japanese often omit the subject: for the speaker's own feelings, thoughts and reactions it is "I" (살아 있길 잘했어 → "Glad I'm alive"), not "you".
- Don't guess a gender: Korean, Japanese and Spanish often leave it out. Use he/she only when the glossary, the context or the text itself (Spanish endings like cansada/cansado) gives it; otherwise rephrase without a pronoun.
- "src" comes from OCR and may hold misread characters or stray symbols (^, •, V): read it charitably. Real decorative symbols (♪ ♫ ☆ ★ ♡ ♥ ※ ~) are part of the line: keep each in the English at the matching place (usually the end), and never add one the src lacks. Letters the OCR separated by spaces, dots or ・ belong to one word (S・E X is "SEX"): never copy the separators.
- Cut-off or interrupted speech (broken mid-word or mid-phrase, an abrupt stop, often ッ or a dash in the src, or the next speaker cutting in) ends with an em dash ("Wai—", "I'm gonna—"). A src ending in a small ッ/っ, even after …, with or without a following ! or ?, is a cut-off: "But—", "But—!", never "…" or "…!". "…" only for trailing off, hesitation or silence: never at line breaks or on every line end. One "…" is the only ellipsis mark: a src "……" or "‥" is one pause, so write "then…", never "then……" or "then...". A line starts with "…" only when its src starts with …, ‥ or ・・: never add a leading "…".
- Label every item's "kind": speech|thought|shout|whisper|narration|sign|chat|sfx|credit|watermark|noise.
  Text "where":"box" stands in a caption box without a tail; like a bubble it always gets English.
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
Also give every item a "voice", decided apart from its kind: speech|thought|narration|other. speech: said aloud by somebody present, also shouted, muttered or said to oneself. thought: a character thinks it silently: text on the art or in a box that is that character's own reaction, doubt, plan or self-talk in the moment. narration: told to the reader, by a narrator or a character looking back: time, place, background facts, recaps, explanations. Slanting a line that is spoken is a worse mistake than missing a thought: in a "bubble" answer speech unless the words cannot be said aloud there (a remark about the person being talked to, a plan kept secret, a reaction the others must not hear). Talking to oneself, muttering, sighs, gasps and single words in a "bubble" are speech. other: signs, screens, menus, system messages, sound effects, titles, credits, noise.
Output JSON only: {"items":[{"id":1,"kind":"speech","en":"...","same_as":null,"voice":"speech"}],"glossary_add":{"<name exactly as written in src>":"<English spelling; gender; how others address them>"}}`;

/** The voice prompt, verbatim from the measured picture request; editing it asks for voices again. */
export const VOICE_SYSTEM = `You label the voice of each line of a manga page, so it can be lettered in a matching font.
Input JSON: {"items":[{"id","where","src"}]}: "src" is the OCR text of one item, in reading order; "where" is "bubble" or "free" (outside a balloon).
Give every item a "voice". Decide from what is said, how it is spelled and the lines around it:
  "cry": the speaker is crying, wailing or sobbing (a child's drawn-out bawling, "ちち〜", うえーん, "I don't wanna die…" in tears).
  "monster": a demon, devil, ghost, beast or curse speaks as itself, in every line it says.
  "typed": writing that exists as an object inside the story and that a character reads at that moment: a game or status window, a menu, a phone or computer screen, a letter, a note, a coded message. Never the narrator's boxes, thoughts, anything the magazine prints, shop signs, posters, footnotes or sound effects.
  "device": the words come out of a phone, radio, TV, intercom or loudspeaker: one side of a call or broadcast, the speaker is not in the room.
  "none": everything else. Most lines are "none", but when a speaker is a monster or a call is going on, label all of those lines.
Output JSON only: {"items":[{"id":1,"voice":"none"}]}, one item per input item, same ids.
You also get one picture per panel of the page, in no particular order. Each red box is one item; the red number beside it is its id. Use the art too: who is speaking, whether that speaker is crying, a monster or at the other end of a call, and the outline of the balloon (black ragged or wavering outlines often mean a monster; clipped corners with small ticks often mean a phone; windows, screens and ruled paper mean typed).`;

/** A Japanese reading with the break after a stretched ending removed: a word drawn out over two columns (やぁー/だぁーっ, "I don't wanna") was translated as two noises. Japanese has no spaces, so two phrases joined so still read as two. */
export const joinStretched = (src: string) => src.replace(/(?<=[ぁぃぅぇぉァィゥェォー]|[\u3041-\u30fe][〜~])\n(?=[\u3041-\u30ff\u4e00-\u9fff])/g, "");
/** The request's items: what the provider is asked to translate. */
const itemsOf = (parts: Part[]) => { const run = runsOf(parts); return parts.map(({ id, free, caption, src, continues }) => ({ id, where: free ? "free" : caption ? "box" : "bubble", src: joinStretched(cutRuns(src)), ...(continues ? { continues } : {}), ...(run[id] != null ? { run: run[id] } : {}) })); };
/** Which prompt a stored reply answered (FNV-1a of `SYSTEM`): a prompt edit asks the provider again, and the stores drop replies of other prompts. */
export const PROMPT_ID = [...SYSTEM].reduce((h, c) => Math.imul(h ^ c.codePointAt(0)!, 16777619) >>> 0, 2166136261).toString(16);
/** The key of a window's stored reply within its page (sha256 of the request items, the OCR text): never the model, the context or the extension version, so a new
 * model, a re-render or an update keeps the English and a changed reading asks again. */
const hash = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const replyKey = async (parts: Part[]) => hash(JSON.stringify(itemsOf(parts)));
/** Added to `SYSTEM` when the panel pictures go along ("More voices"). Not part of `PROMPT_ID`: turning the switch on or off keeps the stored English. */
export const PICTURE_NOTE = `
You also get one picture per panel of the page, in no particular order. Each red box is one item; the red number beside it is its id. Use the pictures to see who speaks to whom and what is happening, and to read a "src" the OCR got wrong. Translate only the text inside an item's red box: never describe a picture, never add text from outside the box.`;
/** Which prompt a stored voice reply answered (FNV-1a of `VOICE_SYSTEM`), part of its key. */
export const VOICE_PROMPT_ID = [...VOICE_SYSTEM].reduce((h, c) => Math.imul(h ^ c.codePointAt(0)!, 16777619) >>> 0, 2166136261).toString(16);
/** How long (ms) after the translation is done the lettering waits for the voice answer, asked when the page was read. Live on a desktop DeepSeek answered 1.9 to 2.5 s after the pictures were sent, and 3 s cut most answers off. */
export const VOICE_WAIT = 8000;
const voiceItems = (parts: Part[]) => parts.map(({ id, free, src }) => ({ id, where: free ? "free" : "bubble", src }));
const voiceKey = async (parts: Part[]) => `voice:${VOICE_PROMPT_ID}:${await hash(JSON.stringify(voiceItems(parts)))}`;
/** The user message exactly as Python's json.dumps wrote it in the measured request (`", "` and `": "`). */
const voiceJson = (items: { id: number; where: string; src: string }[]) =>
  `{"items": [${items.map((i) => `{"id": ${i.id}, "where": ${JSON.stringify(i.where)}, "src": ${JSON.stringify(i.src)}}`).join(", ")}]}`;
function parseVoice(s: string): VoiceReply {
  const out = json(s);
  if (!Array.isArray(out.items)) throw new Error(`voice reply has no items list: ${s.slice(0, 80)}`);
  const items = out.items.flatMap((t: { id?: unknown; voice?: unknown }): VoiceReply["items"] => {
    const id = typeof t?.id === "number" ? t.id : typeof t?.id === "string" && /^\d+$/.test(t.id) ? Number(t.id) : NaN;
    if (!Number.isFinite(id)) return [];
    return [{ id, voice: t.voice === "cry" || t.voice === "monster" || t.voice === "typed" ? t.voice : "none" }];
  });
  if (!items.length) throw new Error(`voice reply has no usable items: ${s.slice(0, 80)}`);
  return { items };
}
const voiceMap = (reply: VoiceReply) => new Map(reply.items.flatMap(({ id, voice }): [number, PicVoice][] => (voice === "none" ? [] : [[id, voice]])));
async function askVoices(env: Env, parts: Part[], draw: () => Promise<string[]>, stop: AbortSignal): Promise<Map<number, PicVoice> | undefined> {
  try {
    const key = await voiceKey(parts), stored = env.temperature === undefined ? await env.replies?.getVoice?.(key) : undefined;
    if (stored) return voiceMap(stored);
    const pictures = await draw();
    if (!pictures.length) return undefined;
    const reply = await complete(env.settings, VOICE_SYSTEM, voiceJson(voiceItems(parts)), parseVoice, env.log, 0, undefined, pictures, stop);
    await env.replies?.setVoice?.(key, reply);
    return voiceMap(reply);
  } catch (e) { env.log(`voices: ${e instanceof Error ? e.message : e}`); return undefined; } // the page is lettered without them
}
function applyVoices(parts: Part[], voices: Map<number, PicVoice>) {
  for (const p of parts) {
    const v = voices.get(p.id);
    if (v && !p.noVoice && (v === "typed" ? /^(?:speech|shout|whisper|thought|narration|sign|chat)$/ : /^(?:speech|shout|whisper|thought|narration)$/).test(p.kind)) p.voice = v;
  }
}
async function waitAtMost<T>(p: Promise<T>, ms: number, stop: () => void): Promise<T | undefined> {
  const timeout = Promise.withResolvers<void>();
  const timer = setTimeout(() => { stop(); timeout.resolve(); }, ms);
  try { return await Promise.race([p, timeout.promise.then(() => undefined)]); } finally { clearTimeout(timer); }
}
/** Reads the items of a reply still arriving: given the text so far, the items of its own `items` list that became whole since the last call. */
export function itemReader(): (soFar: string) => TlItem[] {
  let at = 0, from = 0, depth = 0, quoted = false, listed = false, name = 0, key = ""; // `key`: the last string of the reply's own object as written, before a list its key
  return (soFar) => {
    const out: TlItem[] = [];
    for (; at < soFar.length; at++) {
      const c = soFar[at]!;
      if (quoted) { if (c === "\\") { if (at + 1 === soFar.length) break; at++; } else if (c === '"') { quoted = false; if (depth === 1) key = soFar.slice(name, at + 1); } }
      else if (c === '"') { quoted = depth > 0; name = at; } // prose before the reply's object may hold a stray quote
      else if (c === "{" || c === "[") {
        if (depth === 1) try { listed = c === "[" && JSON.parse(key || '""') === "items"; } catch { listed = false; }
        if (depth++ === 2 && listed) from = at;
      } else if ((c === "}" || c === "]") && depth) {
        depth--;
        if (depth === 1) listed = false;
        else if (depth === 2 && listed) try { out.push(JSON.parse(unbroken(soFar.slice(from, at + 1)))); } catch { /* the whole reply is judged at the end */ }
      }
    }
    return out;
  };
}
async function translate(env: Env, parts: Part[], ctx: Context, redo: string[] = [], lead?: (soFar: string) => void, draw?: () => Promise<string[]>): Promise<Reply> {
  const user = JSON.stringify({ glossary: ctx.glossary, previous: ctx.previous.slice(-SENT_LINES).map(cutRuns), items: itemsOf(parts), ...(redo.length ? { redo } : {}) });
  // the provider layer (hedging, retries, fallback) lives in providers.ts; an unusable reply is retried like a network error
  return complete(env.settings, SYSTEM, user, reply, env.log, env.temperature, lead, await draw?.().catch(() => []), undefined, PICTURE_NOTE);
}

/** The page cut into full-width chunks at gutters (or quiet rows), so a chunk never slices a bubble. */
const chunksOf = (img: Img): Box[] => {
  const cuts = planCuts(gutterRows(img.data, img.width, img.height), img.height, undefined, undefined, (from, to, want) => quietRow(img.data, img.width, from, to, want));
  return cuts.slice(0, -1).map((y1, k) => ({ x1: 0, y1, x2: img.width, y2: cuts[k + 1]! }));
};

/**
 * The edge bands of `watermarks`: a text box starting left of 12% of the page width, or ending right of 88%, is at the edge. There a stamp needs three repeats
 * instead of four and may be 0.4 W wide instead of 0.25 W (`WM_REPEAT`, `STAMP_W`), and its column is carved out of the ignore band (`CARVE_REACH`). Two numbers,
 * 88% is not 100 - 12. THIN.
 */
const EDGE = { left: 0.12, right: 0.88 };
/**
 * The widest a stamp may be, as a share of the page width: 0.4 at the edge, 0.25 elsewhere (`stampShape`; a wider box is dialogue or a banner, not a repeated
 * stamp). Strips only. THIN.
 */
const STAMP_W = { edge: 0.4, inner: 0.25 };
/**
 * Boxes of one signature (`sig`: position and height on a coarse grid) that make a stamp on a strip: three at the edge, four mid-page (to avoid mistaking
 * similarly sized dialogue for credits), one for a tall line hugging the edge (`STAMP_TALL`; the box counts itself, so that test cannot fail: a tall edge line
 * needs no repeat).
 */
const WM_REPEAT = { edge: 3, inner: 4, tall: 1 };
/** An edge box taller than this many widths is a tall vertical line, a stamp on its own (`WM_REPEAT.tall`): webtoon dialogue is horizontal. THIN. */
const STAMP_TALL = 3;
/**
 * The carve of a stamp column: a text row is cut out of it (its rows stay un-ignored) when its own detected box enters the column and is wider than the column by
 * more than this many px: wide text can cross the column, a stamp cut by a chunk edge stays inside it. THIN.
 */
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
export function watermarks(dets: Det[], W: number, H: number, strip = H > STRIP * W) {
  const sig = (b: Box) => `${Math.round((b.x1 / W) * 20)},${Math.round((b.x2 / W) * 20)},${Math.round(((b.y2 - b.y1) / W) * 5)}`; // not tuned: signature grid, 1/20 of the width across and 1/5 of the width high
  const atEdge = (b: Box) => b.x1 < W * EDGE.left || b.x2 > W * EDGE.right;
  const stampShape = (b: Box) => b.x2 - b.x1 < W * (atEdge(b) ? STAMP_W.edge : STAMP_W.inner);
  const sigCount: Record<string, number> = {};
  for (const d of dets) if (d.cls !== 0 && stampShape(d.box)) sigCount[sig(d.box)] = (sigCount[sig(d.box)] ?? 0) + 1;
  const isWatermark = (d: Det) =>
    strip && d.cls !== 0 && stampShape(d.box) && sigCount[sig(d.box)]! >= (!atEdge(d.box) ? WM_REPEAT.inner : d.box.y2 - d.box.y1 > STAMP_TALL * (d.box.x2 - d.box.x1) ? WM_REPEAT.tall : WM_REPEAT.edge);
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
/**
 * The share of a detected bubble's size cut from every side before the bubble is read whole, so the drawn outline is not read as a glyph: an empty bubble
 * (`regionsOf`) and the re-read of a short reading (`readPage`, twice). One value, three sites.
 */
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

/**
 * The OCR crop's margin: `CROP_MARGIN` of the box's short side, at least `CROP_PAD_MIN` px. The detector's box can stop a few px short of the lettering and OCR
 * takes ink touching the crop's edge for outline (a fixed 6 px read two clean vertical bubbles as 2-3 stray glyphs).
 */
const CROP_MARGIN = 0.15, CROP_PAD_MIN = 6;
/**
 * A text box that the OCR margin of another one (`crop`) takes in for at least this share of its area, and that lies mostly outside that other box, is lettering
 * of its own: what of it lies in the margin is painted over with the crop's border colour even when the box is read for PP-OCR.
 */
const CROP_NEIGHBOUR = 0.78;
/**
 * The pixels of `b` plus a margin, for OCR, and the margin's origin. The detector's box can stop a few px short of the lettering, and the OCR takes ink touching
 * the crop's edge for outline: the margin is 15% of the box's short side (a fixed 6 px read two clean vertical bubbles as 2-3 stray glyphs). A text box of
 * `others` that lies mostly outside `b` is lettering of its own: what of it lies in the margin is painted over with the crop's border colour, else its last
 * characters are read as this box's first column (the margin stays as large, so the crop keeps its size). PP-OCR keeps the old >= `CROP_NEIGHBOUR` painting;
 * CharSpot reads the returned `spot` crop where slivers of any neighbour in the margin are painted too (on a flat surface, only the neighbour's ink pieces
 * outside `b`; on art, the whole sliver when its box does not overlap `b`). This box's own ink pieces are never painted. `cut`: the detector's box of a `b`
 * that `growGlyphs` grew over glyphs.
 */
const crop = (img: Img, b: Box, others: Box[] = [], cut: Box = b): [Img, number, number, Img?] => {
  const W = img.width, H = img.height, pad = Math.max(CROP_PAD_MIN, Math.round(CROP_MARGIN * Math.min(cut.x2 - cut.x1, cut.y2 - cut.y1))), side = (grown: boolean) => (grown ? CROP_PAD_MIN : pad);
  const x1 = Math.max(0, Math.round(b.x1) - side(b.x1 < cut.x1)), y1 = Math.max(0, Math.round(b.y1) - side(b.y1 < cut.y1));
  const x2 = Math.min(W, Math.round(b.x2) + side(b.x2 > cut.x2)), y2 = Math.min(H, Math.round(b.y2) + side(b.y2 > cut.y2)), w = x2 - x1, h = y2 - y1;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) data.set(img.data.subarray(((y1 + y) * W + x1) * 4, ((y1 + y) * W + x2) * 4), y * w * 4);
  const padded: Box = { x1, y1, x2, y2 };
  const near = others.filter((n) => !sameBox(b, n) && overlap(b, n) < 0.5 * area(n) && overlap(padded, n) > 0);
  const taken = near.filter((n) => overlap(padded, n) >= CROP_NEIGHBOUR * area(n));
  const slivers = near.filter((n) => !taken.includes(n)), sliverAt = slivers.map((n) => near.indexOf(n));
  const border = () => {
    const frame: number[][] = [[], [], []];
    for (let x = 0; x < w; x++) for (const y of [0, h - 1]) for (let k = 0; k < 3; k++) frame[k]!.push(data[(y * w + x) * 4 + k]!);
    for (let y = 1; y < h - 1; y++) for (const x of [0, w - 1]) for (let k = 0; k < 3; k++) frame[k]!.push(data[(y * w + x) * 4 + k]!);
    return frame.map((v) => median(v));
  };
  const bg = near.length ? border() : [];
  const inBox = (px: number, py: number, n: Box) => px >= n.x1 && px < n.x2 && py >= n.y1 && py < n.y2;
  // On a flat surface, a sliver box's lettering is erased piece by piece, not as a rectangle: pieces that are this box's own or another bubble's
  // background stay. On art or a box mostly ink (`undefined`), the sliver is painted as a rectangle only where it does not overlap the box.
  const sliverPieces = (): Uint8Array | undefined => {
    const idx: number[] = [];
    for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) { const px = x + x1, py = y + y1; if (inBox(px, py, b)) idx.push((y * w + x) * 4); }
    if (!idx.length) return undefined;
    const paper = medianRgb(data, idx), dist = (i: number) => Math.abs(data[i]! - paper[0]) + Math.abs(data[i + 1]! - paper[1]) + Math.abs(data[i + 2]! - paper[2]);
    if (idx.filter((i) => dist(i) > INK).length > idx.length * MOSTLY_INK) return undefined;
    const ink = new Uint8Array(w * h);
    for (let p = 0; p < ink.length; p++) if (dist(p * 4) > INK) ink[p] = 1;
    const pieces = components(ink, w, h, 1).comps.map((pixels) => {
      const inN = near.map(() => 0);
      let inB = 0;
      for (const p of pixels) {
        const px = (p % w) + x1, py = ((p / w) | 0) + y1;
        if (inBox(px, py, b)) inB++;
        near.forEach((n, i) => { if (inBox(px, py, n)) inN[i]!++; });
      }
      let owner = -1, max = 0;
      for (let i = 0; i < near.length; i++) if (inN[i]! > max) { max = inN[i]!; owner = i; }
      return { pixels, inB, owner: inB >= max ? -1 : owner };
    });
    const paint = new Uint8Array(w * h), keep = new Uint8Array(w * h);
    for (const pc of pieces) {
      if (sliverAt.includes(pc.owner)) for (const p of pc.pixels) paint[p] = 1;
      if (pc.inB) for (const p of pc.pixels) keep[p] = 1;
    }
    const out = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) if (paint[p]) {
      const x = p % w, y = (p / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const qx = x + dx, qy = y + dy;
        if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
        const q = qy * w + qx, px = qx + x1, py = qy + y1;
        if (!keep[q] && !inBox(px, py, b)) out[q] = 1;
      }
    }
    return out;
  };
  const prep = slivers.length ? sliverPieces() : undefined;
  const paint = (to: Uint8ClampedArray, boxes: Box[]) => {
    for (const n of boxes) for (let y = Math.max(y1, Math.floor(n.y1)); y < Math.min(y2, Math.ceil(n.y2)); y++) for (let x = Math.max(x1, Math.floor(n.x1)); x < Math.min(x2, Math.ceil(n.x2)); x++) {
      if (inBox(x, y, b)) continue; // the box's own pixels stay
      to.set(bg, ((y - y1) * w + (x - x1)) * 4);
    }
  };
  if (taken.length) paint(data, taken);
  if (!slivers.length) return [{ data, width: w, height: h }, x1, y1];
  const spot = new Uint8ClampedArray(data);
  if (prep) {
    for (let p = 0; p < prep.length; p++) if (prep[p]) spot.set(bg, p * 4);
  } else paint(spot, slivers.filter((n) => overlap(b, n) === 0));
  return [{ data, width: w, height: h }, x1, y1, { data: spot, width: w, height: h }];
};
/** `lineStrips` cuts a box only when it is at least this many times wider than tall (a tall narrow box is vertical columns, which the recognizer reads). THIN. */
const LINES_WIDE = 2;
/** A pixel is ink when its grey differs from the box's median grey by more than this. THIN. */
const LINE_INK = 100;
/**
 * A row is part of a line when at least this many of its pixels are ink (`LINE_INK`); fewer ends the line. Whole numbers: rows of exactly 3 ink pixels and of 2
 * both occur in the wide CJK boxes.
 */
const LINE_INK_PX = 3;
/** A line is at least this many rows tall: shorter runs of ink are specks, not lines. THIN. */
const LINE_MIN_H = 8;
/**
 * The lines of one box are alike when none is shorter than `min` or taller than `max` times their median height; otherwise the box is not lines at all (a title
 * beside a paragraph, a stamp over art).
 */
const LINE_ALIKE = { min: 0.5, max: 2 };
/** The runs of rows of a box that hold ink (`LINE_INK`, `LINE_INK_PX`, `LINE_MIN_H`), top first: its lines of lettering. */
const inkRuns = (img: Img, b: Box): [number, number][] => {
  const W = img.width, x1 = Math.max(0, Math.round(b.x1)), y1 = Math.max(0, Math.round(b.y1)), x2 = Math.min(W, Math.round(b.x2)), y2 = Math.min(img.height, Math.round(b.y2));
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
  return runs;
};
/** The lines of a box, each as wide as the box: nothing unless it holds ≥2 lines of alike height (`LINE_ALIKE`). */
const textLines = (img: Img, b: Box): Box[] => {
  const runs = inkRuns(img, b), med = median(runs.map(([y1, y2]) => y2 - y1));
  const x1 = Math.max(0, Math.round(b.x1)), x2 = Math.min(img.width, Math.round(b.x2));
  // not tuned: `runs.length >= 2` is the definition of "lines" (one run is the whole box, there is nothing to cut); with the box holding one line the cut is the box trimmed to its ink rows, which only moved crops (L409.lines -1: 2 worse examples)
  return runs.length >= 2 && runs.every(([y1, y2]) => y2 - y1 >= LINE_ALIKE.min * med && y2 - y1 <= LINE_ALIKE.max * med) ? runs.map(([y1, y2]) => ({ x1, y1, x2, y2 })) : [];
};
/**
 * A row of a table crop is lettering when at least this share of its width (or `LINE_INK_PX` px, whichever is more) differs from its paper: a box round a
 * window's text also holds its frame and art, whose stray pixels inked every row and joined the lines into one run. THIN.
 */
const TABLE_ROW_INK = 0.02;
/** Table lines: like `textLines`, but a rule or bar far shorter than a line's median height is no line of its text (a stat window's bar inside its text box). */
const tableLines = (img: Img, b: Box): Box[] => {
  const W = img.width, x1 = Math.max(0, Math.round(b.x1)), y1 = Math.max(0, Math.round(b.y1)), x2 = Math.min(W, Math.round(b.x2)), y2 = Math.min(img.height, Math.round(b.y2));
  const grey = (x: number, y: number) => { const i = (y * W + x) * 4; return (img.data[i]! + img.data[i + 1]! + img.data[i + 2]!) / 3; };
  const sample: number[] = [];
  for (let y = y1; y < y2; y += 2) for (let x = x1; x < x2; x += 2) sample.push(grey(x, y));
  const bg = median(sample), minInk = Math.max(LINE_INK_PX, (x2 - x1) * TABLE_ROW_INK), runs: [number, number][] = [];
  let start = -1;
  for (let y = y1; y <= y2; y++) {
    let ink = 0;
    if (y < y2) for (let x = x1; x < x2; x++) if (Math.abs(grey(x, y) - bg) > LINE_INK) ink++;
    if (ink >= minInk && start < 0) start = y;
    else if (ink < minInk && start >= 0) { if (y - start >= LINE_MIN_H) runs.push([start, y]); start = -1; }
  }
  const med = median(runs.map(([a, c]) => c - a));
  const lines = runs.filter(([a, c]) => c - a >= LINE_ALIKE.min * med && c - a <= LINE_ALIKE.max * med); // a bar, frame or art run is no line of its text
  return lines.length >= 2 ? lines.map(([a, c]) => ({ x1, y1: a, x2, y2: c })) : [];
};
/** A wide box of CJK text is horizontal lines (an afterword, a caption), but the recognizer reads a block of tight
 * lines as stacked vertical columns and returns garbage for it. Its lines are cut at the blank rows between them and
 * each read alone (`textLines`). */
export const lineStrips = (img: Img, d: Det): Det[] =>
  d.box.x2 - d.box.x1 < LINES_WIDE * (d.box.y2 - d.box.y1) ? [] : textLines(img, d.box).map((box): Det => ({ box, cls: d.cls, score: d.score }));
/**
 * A line of a table: a label and the value it ends in ("体力 30", "敏捷:10→25", "髪型43"). A free text box whose every line reads so is a table, and each line is its
 * own text, like a list's row (`listRows`): joined, the labels and numbers were re-wrapped as one paragraph. A wrapped sentence does not end each of its lines in a
 * number.
 */
const VALUE_LINE = /\p{L}.*\p{N}$/u;

const letters = (s: string) => (s.match(/\p{L}/gu) ?? []).length;
const hangul = (s: string) => (s.match(/\p{Script=Hangul}/gu) ?? []).length;
/**
 * A reading is Latin when fewer than this share of its letters are Hangul. Asked only when no language was voted (every probe read nothing) and the page was read
 * as Korean first: a Latin page then reads as at most a few stray Hangul glyphs.
 */
const HANGUL_SHARE = 0.3;
const latinLooking = (s: string) => hangul(s) < letters(s) * HANGUL_SHARE;
/**
 * A reading is fragments when its words of three or more letters hold at most this share of its letters ("V / É -ESP E" for "¡E-ESPERA...!": the box covered half
 * the lettering); Korean words are too short for it, so only Latin pages ask. THIN.
 */
const FRAGMENT_SHARE = 0.6;
// not tuned: guard, `l > 0`: an empty reading is not fragments (it has its own re-read below)
const fragmented = (s: string) => { const l = letters(s); return l > 0 && (s.match(/\p{L}{3,}/gu) ?? []).join("").length <= l * FRAGMENT_SHARE; };
/**
 * With the series language known, a probe votes only with this many letters of its own: one or two stray glyphs read off art ("한\n안" off a Spanish page's artwork)
 * are too weak a reading to overrule it.
 */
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
/** How many of the largest regions (by box area) are asked which language their text is; they vote with the mass of their reading (`languageVote`). */
const PROBES = 3;
/**
 * On a page that is not Latin, a reading of this many letters or fewer inside a bubble is read again over the bubble (`BUBBLE_INSET`: a lone "아" for a longer
 * "…아니"); the re-read is kept only if it has more letters.
 */
const SHORT_READING = 2;
/** Readings with a Han character Japanese lacks (`foreignHan`) that make a page Chinese when most of its readings are without kana (see `readPage`); one may be a misread. */
const CHINESE_READS = 2;
/**
 * OCR needs no story context, so every region is read now, in parallel (the background runs it in its worker pool); translation stays in order. Language: the
 * three largest regions are each asked which language their text is ("auto": all three recognizers read the crop and the one reading it most confidently wins, see
 * ocr.ts) and vote with the confidence mass of that reading. Nothing readable in them (a page of sound effects, a one-word page): the language of the previous
 * pages (`env.lang`), else Korean first: Latin when what it read has no Hangul, Korean when it has `VOTE_LETTERS` Hangul letters, and none when it has fewer
 * (`lang` undefined, read as Korean: a lone stray glyph says nothing of the language, and a reading of it that was `faint` is dropped as scribble at any crop
 * size). A text box in a bubble that reads as fragments, or Korean of one or two syllables ("…아니" read as "아"), is read again as the whole bubble interior (and
 * `regions` then holds that box), kept if that finds more letters. A Chinese probe has no reading of its own ("auto" answers the bare id): such a region is read
 * as Chinese, and kept on the same terms. A crop whose OCR fails reads as nothing (a failed probe casts no vote); the page fails only when every crop of it
 * failed. `ruby`: furigana boxes by region box; `garbled`: the region boxes read as scribble. `onLang` sees the page language as soon as it is known, so
 * a caller can start work that depends only on it while the rest is read.
 */
async function readPage(env: Env, img: Img, dets: Det[][], regions: Det[][], onLang?: (lang: Lang | undefined) => void) {
  const W = img.width, ruby = new Map<string, Box[]>(), tilt = new Map<string, number>(), garbled = new Set<string>(), faint = new Set<string>(), checked = new Set<string>(), doubt = new Map<string, number>(), auto = new Map<string, OcrResult>();
  // A crop whose OCR fails (worker error, deadline) reads as nothing: the region stays as drawn and the rest of the page is read; a failed probe says nothing, so it casts no vote.
  // Only when no crop of the page was read at all does the page fail (an engine that is down must not give an empty page, cached as one).
  let calls = 0, failures = 0, firstError: unknown;
  const read1 = async (d: Det, lang: Lang | "auto", series?: Lang) => {
    const [crop1, ox, oy, spot] = crop(img, d.box, regions.flatMap((rs) => rs.map((o) => o.box)), d.cut);
    calls++;
    const r = await env.ocr(crop1, lang, series, spot).catch((e): OcrResult => { env.log(`ocr failed: ${e}`); if (!failures++) firstError = e; return { text: "", ruby: [] }; });
    ruby.set(key(d.box), r.ruby.map((b): Box => ({ x1: b.x1 + ox, y1: b.y1 + oy, x2: b.x2 + ox, y2: b.y2 + oy })));
    if (r.garbled || (r.faint && crop1.width * crop1.height >= FAINT_SCRIBBLE * W * W)) garbled.add(key(d.box)); else garbled.delete(key(d.box));
    if (r.faint) faint.add(key(d.box)); else faint.delete(key(d.box));
    if (r.doubt !== undefined) doubt.set(key(d.box), r.doubt); else doubt.delete(key(d.box));
    if (r.tilt) tilt.set(key(d.box), r.tilt); else tilt.delete(key(d.box));
    if (r.checked) checked.add(key(d.box));
    if (lang === "auto") auto.set(key(d.box), r);
    // a label taken under the detector's floor (`weakLabels`) stands only on a sure reading of LABEL_LETTERS CJK letters or more
    if (d.vouched && (r.garbled || r.faint || r.weak || r.doubt !== undefined || (r.text.match(CJK_LETTER)?.length ?? 0) < LABEL_LETTERS)) return "";
    return r.text;
  };
  const ocr = async (d: Det, lang: Lang | "auto", series?: Lang) => {
    const strips = lang !== "auto" && cjk(lang) ? lineStrips(img, d) : [];
    if (!strips.length) return read1(d, lang, series);
    ruby.set(key(d.box), []); tilt.delete(key(d.box)); // its lines were cut apart along level rows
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
  const probes = (await Promise.all(big.map((d) => ocr(d, "auto", env.lang)))).map((v) => v.split("\n"));
  // a reading without a confidence (a test double) counts its letters
  let lang = languageVote(probes.map(([l, ...text], i) => { const r = auto.get(key(big[i]!.box)), n = letters(text.join("")); return { lang: l!, mass: r?.mass ?? n, letters: r?.letters ?? n }; }), env.lang);
  onLang?.(lang);
  // `own`: a region whose probe read another language than the page's, with the state of that reading (the page-language read below overwrites it)
  const snap = (d: Det, text: string) => ({ text, ruby: ruby.get(key(d.box))!, tilt: tilt.get(key(d.box)) ?? 0, garbled: garbled.has(key(d.box)), doubt: doubt.get(key(d.box)) });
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
  // A Chinese scanlation with a Japanese ad in its margin votes Japanese by the ad: a page most of whose readings hold no kana (`kanaPoor`), CHINESE_READS of them with a character Japanese lacks, is read as Chinese
  if (lang === "japanese") {
    const said = read.flat().filter((t) => letters(t) > SHORT_READING), poor = said.filter(kanaPoor);
    if (poor.length * 2 > said.length && poor.filter(foreignHan).length >= CHINESE_READS) { lang = "chinese"; probed.clear(); own.clear(); read = await readAll(lang); }
  }
  const final: Lang = lang ?? "korean"; // what the page is read as
  onLang?.(final);
  await Promise.all(regions.flatMap((rs, k) => rs.map(async (d, i) => {
    const b = bubbleOf(d.box, dets[k]!.filter((x) => x.cls === 0)), s = read[k]![i]!;
    if (b && (final === "latin" ? fragmented(s) : letters(s) <= SHORT_READING)) {
      const alt = await ocr({ box: inset(b.box, BUBBLE_INSET), cls: 1, score: d.score }, final);
      if (letters(alt) > letters(read[k]![i]!)) { read[k]![i] = alt; rs[i] = { ...d, box: inset(b.box, BUBBLE_INSET) }; }
    }
    // Nothing, or less than its own probe read, in the page's language: the lettering may be another one (a title, signs, borrowed words, a bubble in a
    // second language), which a page-language vote must not discard. Only an identified different language counts; a region nobody probed is asked now when it
    // read no letter or digit and its mark (`*`) came from a reader of a language that cannot read Japanese/CJK lettering (on a CJK page a mark is a mark).
    const unread = !/[\p{L}\p{N}]/u.test(read[k]![i]!) && (!read[k]![i]!.trim() || !READS[final].includes("japanese"));
    let a = own.get(d);
    if (!a && unread && !(checked.has(key(d.box)) && final === "japanese" && env.lang === final)) { // in a series known to be Japanese both of its readers found nothing: the others would only find strokes
      const [l, ...text] = (await ocr(d, "auto")).split("\n");
      if (l === "chinese") { if (!READS[final].includes("chinese") && auto.get(key(d.box))?.letters) a = snap(d, await ocr(d, "chinese")); } // a CJK page's recognizer has read it already; a bare id is all "auto" says of Chinese
      else if (l !== final && LANGS.includes(l!) && text.join("\n").trim()) a = snap(d, text.join("\n"));
    }
    // scribble has the most letters of all (halftone read as Hangul): it never replaces a reading that is none
    if (a && (!read[k]![i]!.trim() || (letters(a.text) > letters(read[k]![i]!) && (!a.garbled || garbled.has(key(d.box)))))) {
      read[k]![i] = a.text; rs[i] = d; ruby.set(key(d.box), a.ruby); tilt.set(key(d.box), a.tilt);
      if (a.garbled) garbled.add(key(d.box)); else garbled.delete(key(d.box));
      if (a.doubt !== undefined) doubt.set(key(d.box), a.doubt); else doubt.delete(key(d.box));
    }
  })));
  // A free box whose every line is a label with its value is a table (`VALUE_LINE`): its lines are read alone and each is its own region. A table read as columns
  // gives its numbers as columns of digits, so any CJK reading with a digit is tried.
  if (cjk(final)) await Promise.all(regions.map(async (rs, k) => {
    const bubbles = dets[k]!.filter((x) => x.cls === 0);
    const split = await Promise.all(rs.map(async (d, i): Promise<[Det, string][]> => {
      const s = read[k]![i]!, lines = !d.row && /\p{N}/u.test(s) && !bubbleOf(d.box, bubbles) ? tableLines(img, d.box) : [];
      if (!lines.length) return [[d, s]];
      const rows = lines.map((box): Det => ({ box, cls: d.cls, score: d.score, row: true, rowOf: d.box, rowBox: inkBox(img, box) }));
      // a row is one line of ink: what else its reading holds is a sliver of a neighbour or of the window's frame
      const said = (await Promise.all(rows.map((r) => ocr(r, final)))).map((t) => t.split("\n").find((l) => VALUE_LINE.test(l.normalize("NFKC").trim())));
      return said.every((l) => l !== undefined) ? rows.map((r, j) => [r, said[j]!]) : [[d, s]];
    }));
    if (!split.some((rows) => rows.length > 1)) return;
    // Band ordering expects top edges in order, including rows from adjacent columns.
    const found = split.flat().sort(([a], [b]) => a.box.y1 - b.box.y1 || a.box.x1 - b.box.x1);
    rs.splice(0, rs.length, ...found.map(([d]) => d));
    read[k] = found.map(([, s]) => s);
  }));
  // No language voted and the Korean guess found no language either (fewer than VOTE_LETTERS Hangul): a reading it was unsure of (`faint`) is a stray glyph at any crop size; FAINT_SCRIBBLE spares small crops only where the page's language is known
  if (!lang) for (const rs of regions) for (const d of rs) if (faint.has(key(d.box))) garbled.add(key(d.box));
  // `unsure` (ocr.ts) is judged on the text that stands: its letters, and the weakest letter any part of it was read with
  const doubtful = new Set<string>();
  for (const [k, rs] of regions.entries()) for (const [i, d] of rs.entries()) if (unsure(letters(read[k]![i]!), doubt.get(key(d.box)))) doubtful.add(key(d.box));
  // ponytail: a page with some failed crops is cached like any other, its unread regions as drawn (PLAN §9); "translate again" reads it afresh. Carry a flag to the page cache if such failures turn out to be common.
  if (failures && failures === calls) throw firstError;
  return { lang, final, read, ruby, tilt, garbled, unsure: doubtful };
}

/** `panels`: the page's panels in reading order (the panel net's boxes passed through `orderPanels`), once per page. */
type Page = { img: Img; /** the page's own rows are a webtoon strip's (`STRIP`; a neighbour's rows make no page one) */ strip: boolean; dets: Det[][]; regions: Det[][]; read: string[][]; final: Lang; ruby: Map<string, Box[]>; tilt: Map<string, number>; garbled: Set<string>; unsure: Set<string>; ignore: Box[]; texts: Box[]; panels: Box[]; /** vertical bands and the panels of a row read right to left (`Env.dir` is not "ltr") */ rtl: boolean };

const sets = (n: number) => {
  const parent = Array.from({ length: n }, (_, i) => i), root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  return { root, join: (i: number, j: number) => { parent[root(j)] = root(i); } };
};
/**
 * `aligned`: two columns side by side may be one sentence cut in two. `ALIGN_SPAN`: the shorter column's height is covered by the other more than this share;
 * `ALIGN_GAP`: the space between them is under this many widths of the narrower one (an overlap is negative); both must hold. THIN.
 */
const ALIGN_SPAN = 0.8, ALIGN_GAP = 1;
// Two columns side by side that span ≥80% alike may be one sentence cut in two: one part. (Staggered or stacked columns
// are separate utterances of the balloon.)
const aligned = (a: Box, b: Box) => {
  const gx = Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2), gy = Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2);
  return gy < -ALIGN_SPAN * Math.min(a.y2 - a.y1, b.y2 - b.y1) && gx < ALIGN_GAP * Math.min(a.x2 - a.x1, b.x2 - b.x1);
};
/**
 * `framed`: a straight dark line down the gap between the lettering of two overlapping caption boxes is the side of a frame, and the boxes stay two. A pixel is
 * dark when its three channels sum under `FRAME_INK` (mean 110); the line is a column run of dark pixels at least `FRAME_RUN` px (the floor) and `FRAME_RUN_SHARE`
 * of the shorter lettering's height long: for lettering of 120 px or more the share governs, under it the floor (27). Passes (framed) at a run of 1.0 times that
 * need. THIN.
 */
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
/**
 * `sharePaper`: a pixel is ink (outline, grown into a wall) when its three channels sum under this (mean 200); lighter is paper. A light-grey fuzz line counts as
 * an outline, a pale tint as paper. THIN.
 */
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
 * Which detector bubbles are one balloon, and which of its text boxes are one part. One balloon the detector boxed twice or more (a spike holding lettering of
 * another size, the lobes of a peanut, the columns of a cloud) gives overlapping bubbles. They are one balloon (`whole`) when the paper round the lettering of two
 * of them is one connected area, and no straight dark line (the side of a frame: much longer than a glyph stroke) runs down the gap between the lettering: two
 * rectangular caption boxes side by side share paper where their frames overlap, but each keeps its own side. `utterance`: text boxes joined into one part, so one
 * request item and one lettered block. Two boxes join when one covers the other (`sameBox`: the same lines found twice), or when they are one sentence cut in two:
 * each is a single column of lettering, they stand side by side (`aligned`), the column read first does not end an utterance (`COLUMN_END`), no frame side runs
 * between them and the paper round them is one area at `SENTENCE_WALL`. A box of two columns or more is an utterance of its own. The paper test cannot tell the
 * kinds apart: the waist between the texts of a peanut is 0.15 to 0.98 of the narrower text's height, a shout's 0.66. Each text is its own request item and none
 * is offered as a "continues" the translator may link away: a link puts the whole translation on the first item, which once translated only its own text and lost
 * the second lobe's. Only free lines continue (`markCaptions`); a reply that links a balloon's text is defective (`checkReply`): retried, then each keeps its own
 * English.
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
    if (sentence || cut) { if (sentence) utterance.join(i, j); whole.join(a, b); } else if (!together && !(framed(img, p, q) && boxy(img, bubbles[a]!.box) && boxy(img, bubbles[b]!.box)) && sharePaper(img, p, q, BALLOON_WALL)) whole.join(a, b);
  }
  return { utterance, whole };
}

// A Japanese book, and any CJK page lettered in columns, is manga: the panels (the panel net, ordered by `orderPanels`) read one after another, rows top to bottom, a row right
// to left; inside a panel, bands of boxes with overlapping heights (a row of bubbles) read top to bottom, each band right to left, stacked boxes
// (`STACKED`) top to bottom. Bands over the whole page put a bubble of the left panel of a row ahead of the lower bubbles of the right panel; sorting
// every tall box by x alone put the bubbles of a page's lower rows ahead of its upper ones. A page with no panels found reads in bands over the page.
// Everything else reads by top edge.
/**
 * A box is a vertical column when it is at least this many times as high as wide, and a row when it is at least this many times as wide as high (`readingOrder`;
 * `growFree` leaves a tall free box alone: it already spans its column). THIN.
 */
const TALL_BOX = 1.6;
/**
 * A page of Japanese or Chinese is read in vertical bands only when more than this share of its directional boxes are tall (a directional box is tall, or wide: at
 * least `TALL_BOX` times as wide as high; a squarish one, such as a title line of single characters or a two-column caption, is neither and does not vote: the six
 * single-character boxes of a title line outvoted the five columns below it, so a page of vertical captions was read by top edge and a row of columns came out
 * left to right). At exactly half (a tie) the detector's order by top edge stands.
 */
const VERTICAL_PAGE = 0.5;
/**
 * In a vertical page a box joins the band above it when it overlaps the band's lowest edge by more than this share of its own height, or is level with the box that
 * began the band (`LEVEL_START`); otherwise it starts the next band. Two speech bubbles join when their lettering overlaps by more than this share of the shorter
 * box, so a tall balloon beside a shorter one is read in the same row. In a wide horizontal frame, boxes whose top edges differ by less than this share of the
 * shorter box's height are one row, read left to right (tall vertical boxes keep their own top-edge positions). THIN.
 */
const BAND_OVERLAP = 0.25;
/**
 * A frame (or a page without frames) whose boxes are at least half wide horizontal ones, with wide boxes outnumbering tall ones and at least this many wide and
 * this many other boxes, reads in rows top to bottom, each row left to right: menus, stat tables and caption collages are rows of horizontal text, not
 * right-to-left columns; a frame with a single caption beside one other box keeps the band order. Not in Latin script, where every balloon's lines are wide.
 */
const HORIZONTAL_FRAME = 2;
/**
 * A box that starts less than this share of the band's first box down that box is level with it, however tall it is: a balloon 4 px below a short 'あ' was a band of
 * its own, read after it. THIN.
 */
const LEVEL_START = 0.5;
/**
 * Two boxes of a band are stacked, one over the other and not beside it, when their middles are at most this share of the narrower width apart: each middle lies
 * within the other box. THIN.
 */
const STACK_SHIFT = 0.5;
const tall = (b: Box) => b.y2 - b.y1 >= TALL_BOX * (b.x2 - b.x1);
const wide = (b: Box) => b.x2 - b.x1 >= TALL_BOX * (b.y2 - b.y1);
/**
 * A free box (in no bubble) that overlaps this many rows (boxes stacked one above another that would not join a band together: each starts below the one above it,
 * up to `BAND_OVERLAP` of its own height) spans rows: a margin strip (an ad or credit column down the page edge). It stands alone in the order at its top edge and
 * never joins or lengthens a band: it chained the rows of panels it ran along into one band, read right to left across all of them (a row's lower bubbles came
 * after the next row's). A tall balloon beside as many rows is dialogue and keeps its place in its band.
 */
const SPAN_ROWS = 3;
const spansRows = (box: Box, others: Box[]) => {
  let rows = 0, end = -Infinity;
  for (const u of others.filter((u) => Math.min(box.y2, u.y2) - Math.max(box.y1, u.y1) > BAND_OVERLAP * (u.y2 - u.y1)).sort((a, b) => a.y1 - b.y1)) if (u.y1 >= end - BAND_OVERLAP * (u.y2 - u.y1)) { rows++; end = u.y2; }
  return rows >= SPAN_ROWS;
};
type Ordered = readonly [Det, number];
const stacked = (a: Box, b: Box) => Math.abs(a.x1 + a.x2 - b.x1 - b.x2) / 2 <= STACK_SHIFT * Math.min(a.x2 - a.x1, b.x2 - b.x1);
/**
 * `items` (top edge first) in bands: boxes of overlapping heights are one band; bands read top to bottom. A band reads right to left (left to right when `!rtl`),
 * and a box stacked on every box of a column (a skill's title over its description, one crowd shout over another, chained into the band by a tall neighbour) is
 * read in that column, top to bottom: by x alone a few px decided which of the two came first. A wide horizontal frame (`HORIZONTAL_FRAME`) reads rows top to
 * bottom and each row left to right instead.
 */
const bandOrder = (items: Ordered[], bubbles: Det[], rtl: boolean, latin: boolean) => {
  const horizontal = latin ? 0 : items.filter(([d]) => wide(d.box)).length;
  if (horizontal > items.filter(([d]) => tall(d.box)).length && horizontal >= HORIZONTAL_FRAME && items.length - horizontal >= HORIZONTAL_FRAME && horizontal >= items.length - horizontal) {
    const rows: Ordered[][] = [];
    let row: Ordered[] | undefined;
    for (const r of items) {
      const box = r[0].box, first = row?.[0]![0].box;
      if (row && first && !tall(first) && !tall(box) && box.y1 - first.y1 < BAND_OVERLAP * Math.min(first.y2 - first.y1, box.y2 - box.y1)) row.push(r);
      else rows.push(row = [r]);
    }
    return rows.flatMap((line) => line.sort((a, b) => a[0].box.x1 - b[0].box.x1));
  }
  const bands: Ordered[][] = [];
  let open: Ordered[] | undefined;
  for (const r of items) {
    const { box } = r[0];
    if (!bubbleOf(box, bubbles) && spansRows(box, items.filter((o) => o !== r).map(([d]) => d.box))) { bands.push([r]); continue; }
    const first = open?.[0]![0].box, paired = bubbleOf(box, bubbles) && open?.some(([d]) => bubbleOf(d.box, bubbles) && Math.min(box.y2, d.box.y2) - Math.max(box.y1, d.box.y1) > BAND_OVERLAP * Math.min(box.y2 - box.y1, d.box.y2 - d.box.y1));
    if (open && (paired || box.y1 < first!.y1 + LEVEL_START * (first!.y2 - first!.y1) || box.y1 < Math.max(...open.map(([d]) => d.box.y2)) - BAND_OVERLAP * (box.y2 - box.y1))) open.push(r); else bands.push(open = [r]);
  }
  return bands.flatMap((band) => {
    const columns: Ordered[][] = [];
    for (const r of band.sort((a, b) => (b[0].box.x1 - a[0].box.x1) * (rtl ? 1 : -1))) {
      const column = columns.find((c) => c.every(([d]) => stacked(d.box, r[0].box)));
      if (column) column.push(r); else columns.push([r]);
    }
    return columns.flatMap((c) => c.sort((a, b) => a[0].box.y1 - b[0].box.y1));
  });
};
/** The panel (`Env.panels`) a box overlaps most, the smaller of two that hold it alike (one laid over the other), -1 when it overlaps none. */
const panelOf = (box: Box, frames: Box[]) => {
  let best = -1, most = 0;
  frames.forEach((f, k) => {
    const held = Math.max(0, Math.min(box.x2, f.x2) - Math.max(box.x1, f.x1)) * Math.max(0, Math.min(box.y2, f.y2) - Math.max(box.y1, f.y1));
    if (held > most || (held && held === most && area(f) < area(frames[best]!))) { best = k; most = held; }
  });
  return best;
};
/**
 * Whether a page reads as manga (panels and bands, right to left unless the site's `dir` says otherwise). A page of a Japanese book does, whatever the shape of its
 * boxes: balloons of short columns are squarish and a game screen's labels are wide, and such pages read by top edge put a left panel before the right one. A Latin-script
 * page with panels (a Spanish scan of a manga) reads panel by panel too; a strip, and a Chinese page (which may be a left to right manhua), only when lettered in columns
 * (`VERTICAL_PAGE`).
 */
const inColumns = (regions: Det[], final: Lang, strip: boolean, panels: Box[]) => {
  if (final === "japanese" && !strip) return true;
  if (final === "latin" && !strip && panels.length) return true;
  const columns = regions.filter((d) => tall(d.box)).length, rows = regions.filter((d) => wide(d.box)).length;
  return cjk(final) && columns > VERTICAL_PAGE * (columns + rows);
};
const readingOrder = (regions: Det[], bubbles: Det[], vertical: boolean, panels: Box[], rtl: boolean, latin: boolean) => {
  const order = regions.map((d, i) => [d, i] as const); // already sorted by top edge
  if (!vertical) return order;
  if (!panels.length) return bandOrder(order, bubbles, rtl, latin);
  // panels in reading order, each read in bands; a box in no panel (a margin strip, a masthead) stands at its top edge among the panels
  const inside = panels.map(() => [] as Ordered[]), loose: Ordered[] = [], out: Ordered[] = [];
  for (const r of order) { const k = panelOf(r[0].box, panels); (k < 0 ? loose : inside[k]!).push(r); }
  panels.forEach((f, k) => {
    while (loose.length && loose[0]![0].box.y1 <= f.y1) out.push(loose.shift()!);
    out.push(...bandOrder(inside[k]!, bubbles, rtl, latin));
  });
  return [...out, ...loose];
};

/** `sameBlock`: two touching free boxes are one block read twice when at least this share of the shorter reading's words occur in the longer. THIN. */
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
/** Lettering turned less than this (radians, 5°) is set level: hand lettering is this uneven, and a smaller turn of the English only looks like a mistake. */
const TILT_LEAST = 0.087;
/** The tilt of two texts lettered as one block: the flatter one, none where they lean different ways. */
const flatter = (a: number, b: number) => (a * b > 0 ? (Math.abs(a) < Math.abs(b) ? a : b) : 0);
const mergeBlocks = (parts: Part[]) => {
  for (let i = parts.length - 1; i >= 0; i--) {
    const a = parts[i]!, b = parts.find((x) => x !== a && sameBlock(x, a));
    if (!b) continue;
    if (a.src.length > b.src.length) { b.src = a.src; b.kind = a.kind; } // not tuned: keeps the longer of the two readings
    if (a.row && !b.row) { b.row = true; b.rowOf = a.rowOf; b.rowBox = a.rowBox; }
    b.text = union(b.text, a.text); b.layout = union(b.layout, a.layout); b.ruby.push(...a.ruby); b.garbled &&= a.garbled; b.tilt = flatter(b.tilt, a.tilt);
    parts.splice(i, 1);
  }
};
/**
 * `growFree` keeps a free line's own box when growing it takes more than `GROW_MAX` times its area (a credits list under one title line). Passes (grows) up to 4
 * times. `GROW_NEST`: …or when the grown box covers more than this share of another detected text box (the detector already boxed that line). THIN.
 */
const GROW_MAX = 4, GROW_NEST = 0.25;
/** Free text grows over the rest of its block (a box covering one line of two left the other untouched). Growth past 4× the area swallowed
 * a whole credits list or recruiting block under one title line: keep the box then. A vertical CJK column's box already spans the whole
 * column, and growing by rows (horizontal lines) walked it up over the artwork (a free column beside a blurred figure grew from 277 to
 * 552 px and the figure's face was erased with it). */
const growFree = (img: Img, parts: Part[], final: Lang, ignore: Box[]) => {
  const before = new Map(parts.map((p) => [p, p.text]));
  for (const p of parts.filter((p) => p.free && !p.row && !(cjk(final) && tall(p.text)))) {
    const box = round(p.text), g = growBlock(img.data, img.width, img.height, box, ignore);
    if (area(g) > GROW_MAX * area(p.text)) continue;
    // the growth must bridge to other lines of the same block, not to a bar, frame or drawn line: lines of one box are alike in height (`LINE_ALIKE`)
    if (g.y1 !== box.y1 || g.y2 !== box.y2) {
      const runs = inkRuns(img, g), h = median(runs.map(([y1, y2]) => y2 - y1));
      if (runs.length < 2 || !runs.every(([y1, y2]) => y2 - y1 >= LINE_ALIKE.min * h && y2 - y1 <= LINE_ALIKE.max * h)) continue;
    }
    // …nor over another text box: the detector already boxed that line, and the two boxes then nested on a paragraph page
    if (parts.some((q) => q !== p && overlap(g, before.get(q)!) > GROW_NEST * area(before.get(q)!))) continue;
    p.text = p.layout = g;
  }
};
/**
 * A free line "continues" the one above it when the columns overlap by more than this share of the narrower one (and the gap is under the shorter line height, and
 * the surface under both is flat). THIN.
 */
const CONTINUE_OVERLAP = 0.3;
/** Free text on a flat surface is a caption; a free line directly below another on the same surface continues it (two boxed narration
 * captions stacked on a black page were merged and the white boxes were painted black under the joined English). */
const markCaptions = (img: Img, parts: Part[], ignore: Box[]) => {
  const flat = (b: Box) => ringStats(img.data, img.width, img.height, round(b), ignore).flat >= CAPTION_FLAT;
  for (const p of parts) if (p.free) p.caption = !p.row && flat(p.text); // a row of a list is no sentence's part: in no run, continuing nothing
  for (const [i, p] of parts.entries()) {
    const q = parts[i - 1];
    if (!q || !q.free || !p.free || p.row || q.row) continue;
    const lineH = Math.min(q.text.y2 - q.text.y1, p.text.y2 - p.text.y1);
    const xOverlap = Math.min(q.text.x2, p.text.x2) - Math.max(q.text.x1, p.text.x1);
    // not tuned: geometry, the line below starts less than one (shorter) line height under the one above
    p.continues = p.text.y1 - q.text.y2 < lineH && xOverlap > CONTINUE_OVERLAP * Math.min(q.text.x2 - q.text.x1, p.text.x2 - p.text.x1) && flat(union(q.text, p.text));
  }
};

/**
 * A bubble's lettering area when no interior is known (`Unit.area`, what lettering falls back to) is the detector box shrunk by this share on every side: the
 * outline and the tail lie inside the box's edge. An allowance, not a decision, so it has no pass or fail side.
 */
const LAYOUT_INSET = 0.12;
/** One chunk's parts: lines inside one bubble become one part; free text stays per line (the translator may merge via same_as). Ids come from `id`, one counter for the whole page. */
function chunkParts(pg: Page, k: number, id: () => number) {
  const { img, final, garbled, unsure, ignore } = pg, regions = pg.regions[k]!, read = pg.read[k]!, bubbles = pg.dets[k]!.filter((d) => d.cls === 0);
  const { utterance, whole } = balloonSets(img, bubbles, regions, read), columns = inColumns(regions, final, pg.strip, pg.panels);
  const balloons = new Map<number, Balloon>();
  bubbles.forEach((d, i) => {
    const g = whole.root(i), balloon = balloons.get(g) ?? balloons.set(g, { members: new Map() }).get(g)!;
    balloon.members.set(i, { box: d.box, owned: [...pg.texts, ...regions.map((r) => r.box)].filter((t) => bubbleOf(t, bubbles) === d) });
  });
  const parts: Part[] = [], byUtterance: Record<number, Part> = {};
  const add = (idx: number, text: Box, src: string, ruby: Box[]) => {
    const tilt = (src.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= TILT_LETTERS ? pg.tilt.get(key(text)) ?? 0 : 0;
    if (!src.trim() || isCredit(src) || (pg.strip && inEdgeStrip(text, img.width))) return;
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
      p.tilt = flatter(p.tilt, tilt);
      return;
    }
    const b = own >= 0 ? bubbles[own]!.box : null;
    // provisional kind; the translator labels the real one
    const rd = regions[idx]!;
    const p: Part = { id: id(), kind: b ? "speech" : "narration", src, text, layout: b ? inset(b, LAYOUT_INSET) : text, free: !b, ruby: [...ruby], columns, tilt, caption: b ? boxy(img, b, text) : false, garbled: bad, ...(own >= 0 && { balloon: balloons.get(whole.root(own)), members: new Set([own]) }), ...(rd.row && { row: true }), ...(rd.rowOf && { rowOf: rd.rowOf }), ...(rd.rowBox && { rowBox: rd.rowBox }), ...(rd.vouched && { label: true }) };
    parts.push(p);
    if (own >= 0) byUtterance[bi] = p;
  };
  for (const [d, i] of readingOrder(regions, bubbles, columns, pg.panels, pg.rtl, final === "latin")) add(i, d.box, read[i]!, pg.ruby.get(key(d.box)) ?? []);
  mergeBlocks(parts);
  // Scribble (a drawn sound effect in a bubble, read as a few unrelated letters) is no text: left out of the request, never erased, so its
  // lettering stays as drawn. The translator would otherwise be told a bubble is always dialogue and invent a line for it.
  for (let i = parts.length - 1; i >= 0; i--) if (parts[i]!.garbled) parts.splice(i, 1);
  growFree(img, parts, final, ignore);
  if (!cjk(final) && !columns) parts.sort((a, b) => a.text.y1 - b.text.y1);
  markCaptions(img, parts, ignore);
  return parts;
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
/**
 * The English as the lettering faces draw it, or "" when it is no English. Letters of a CJK script are no translation: none of the faces draws them, so they came
 * out in a fallback font among the English; such a part stays as drawn. The brackets CJK text quotes with (〈〉《》「」『』【】) and its wave dash (〜 ～) are not in the
 * faces either. They become curly quotes and a tilde. Emoji are not in the faces either and drew a box where no emoji font is installed: they are dropped, with
 * the space before them. A double quote with no partner is dropped (`paired`).
 */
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
/** A line's kind by its voice, the surer of the two answers for who says it: thought and narration are lettered slanted, speech is not. A shout, a sign and what is not lettered keep their kind. */
const voiced = (kind: string, voice?: string) =>
  !/^(?:speech|whisper|thought|narration)$/.test(kind) ? kind
  : voice === "thought" || voice === "narration" ? voice
  : /^(?:thought|narration)$/.test(kind) && (voice === "speech" || voice === "other") ? (voice === "speech" ? "speech" : "sign") : kind;
/** The reply's kinds and English onto the parts. Returns the junk parts (romanized sounds, blank kinds and English with CJK letters), which a run never fills. */
function applyReply(parts: Part[], byId: Record<number, TlItem>) {
  const junk = new Set<Part>();
  for (const p of parts) {
    const t = byId[p.id], kind = t?.kind ?? p.kind;
    if (/^(?:sfx|credit|watermark|noise)$/.test(kind)) p.noVoice = true;
    p.kind = kind === "sfx" ? "shout" : voiced(kind, t?.voice);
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
/** Translate the parts and settle the reply onto them. A defective reply is retried once, and an item only the first reply has is kept (a model may
 * answer nothing but the item it was told to correct); after that every valid item is kept and a
 * defective one stays untranslated (omitted, unusable en) or independent (invalid same_as). A shifted reply (an id the request never had)
 * fails the window instead: its ids no longer say which balloon a line belongs to. */
async function settle(env: Env, parts: Part[], ctx: Context, lead?: (soFar: string) => void, draw?: () => Promise<string[]>) {
  let redo: string[] = [], first: TlItem[] = [];
  const run = runsOf(parts), key = env.replies && parts.length ? await replyKey(parts) : undefined;
  for (let attempt = 0; parts.length && attempt < 2; attempt++) { // not tuned: structural, one retry after a defective reply
    // "translate again" (a temperature) skips the stored reply and replaces it
    const stored = attempt === 0 && key && env.temperature === undefined ? await env.replies!.get(key) : undefined;
    const reply = stored ?? await translate(env, parts, ctx, redo, lead, attempt ? undefined : draw), tl = { ...reply, items: [...reply.items, ...first.filter((f) => !reply.items.some((t) => t?.id === f.id))] };
    const { byId, issues, merges, shifted } = checkReply(parts, tl.items, run);
    if (key && !stored && !issues.length) await env.replies!.set(key, tl); // only a clean reply is kept: a defective one is asked again next time
    if (issues.length) {
      if (attempt === 0) { env.log(`translation reply defective (${issues.join(", ")}), retranslating`); redo = issues; if (!shifted) first = Object.values(byId); lead?.(""); continue; }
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
      target.text = union(target.text, p.text); target.layout = union(target.layout, p.layout); target.ruby.push(...p.ruby); target.tilt = flatter(target.tilt, p.tilt); p.en = ""; p.merged = true;
    }
    break;
  }
}

/** Whether a balloon's lettering is read right to left (its first words go in the right lobe): the site's `dir` when the user set one, else a page lettered in `columns` (a Japanese book in
 * Chinese too) or Japanese in rows (the source has kana). Chinese in rows may be a webtoon: left to right. */
export const lobesRtl = (dir: Dir | undefined, src: string, columns: boolean) => dir ? dir === "rtl" : columns || /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(src);
/** `floods`: where a balloon of several utterances (not a peanut, which has its lobes) keeps one erase, the room each utterance has on its own (see `unitsOf`). */
export type Lettering = { said: string[]; seeds: [number, number][]; texts: Box[]; srcs: string[]; /** how each of `said` is spoken */ spoken?: Spoken[]; floods?: (Interior | undefined)[]; bubble: boolean; rtl: boolean };
/** What each balloon holds once erased: the flood of one balloon can run through a neck into its neighbour's box, so rooms that share pixels
 * are cut apart between the units' lettering. Then each balloon says how it may be lettered: a peanut (lobes) one part per lobe; several
 * utterances without lobes one part per utterance (`rooms`: `content.ts` letters them as parts unless the parts cannot clear each other). */
export function letterRooms(units: Unit[], lettering: Lettering[], cleaned: Pick<Cleaned, "interior">[]) {
  const rooms = apart(units.map((u) => u.interior), lettering.map((l) => [l.seeds.reduce((s, v) => s + v[0], 0) / l.seeds.length, l.seeds.reduce((s, v) => s + v[1], 0) / l.seeds.length]));
  for (const [k, u] of units.entries()) {
    const room = rooms[k], { said, seeds, texts, srcs, spoken, floods, bubble, rtl } = lettering[k]!;
    if (!room) continue;
    u.interior = room;
    // a peanut's lobes come from the cleaner's uncut interior: they give up what `apart` gave the neighbours, too
    const others = rooms.flatMap((r, j) => (r && j !== k ? [r] : [])), lobes = cleaned[k]!.interior?.lobes?.map((l) => without(l, others));
    // the lobes lie side by side: with a text for each, each goes to the lobe it sits in, whatever order the page read them in (a page not read in vertical bands reads by top edge)
    const byLobe = lobes?.length === said.length ? said.map((_, n) => n).sort((a, b) => (seeds[a]![0] - seeds[b]![0]) * (rtl ? -1 : 1)) : said.map((_, n) => n);
    const parts = bubble ? balloonParts({ ...room, lobes }, byLobe.map((n) => said[n]!), rtl) : undefined;
    // a lobe with its own text has its own voice; one text spread over the lobes has the balloon's
    if (parts) { u.parts = parts.map((p, n) => ({ ...p, ...(parts.length === said.length ? spoken?.[byLobe[n]!] : { ...(u.emphasis && { emphasis: true as const }), ...(u.voice && { voice: u.voice }) }) })); if (parts.length !== said.length) u.spread = true; }
    else if (bubble && said.length > 1 && floods?.every(Boolean)) {
      // each utterance in the room of its own flood, cut against its sibling's (between the lettering) and against the neighbouring units' rooms
      const own = apart(floods, seeds);
      u.rooms = said.map((en, n) => { const r = without(own[n]!, others); return { en, box: texts[n]!, src: srcs[n]!, room: { y0: r.y0, step: r.step, spans: r.spans }, ...spoken?.[n] }; });
    }
  }
}

/**
 * A unit is a chat (left-aligned "name: message" lines, `Unit.chat`) when the translator calls it chat and gives `CHAT_MIN_LINES` lines or more, or calls it
 * anything else and gives `CHAT_MIN_LINES_PLAIN`, and at least `CHAT_NAMED` of the lines start with a name of 1 to `CHAT_NAME_MAX` characters and a colon (a gasp
 * in a speech bubble once came back as "chat" and was lettered left-aligned and overflowing).
 */
const CHAT_MIN_LINES = 2, CHAT_MIN_LINES_PLAIN = 3, CHAT_NAMED = 0.5, CHAT_NAME_MAX = 24;
const CHAT_LINE = new RegExp(`^[^:]{1,${CHAT_NAME_MAX}}:`), CHAT_BREAK = new RegExp(`\\s+(?=[^\\s:\\n]{1,${CHAT_NAME_MAX}}:\\s)`, "g");
/**
 * A bulleted or numbered list is lettered like a chat, one row per item (`Unit.chat`; a row wraps only when an item is wider than the room): at least `LIST_ITEMS`
 * lines of the English start with a bullet mark or a number, and at least `LIST_MARKED` of all its lines do (an item whose bullet the translator dropped stays a
 * row of its own). Before, every line break of a balloon was flattened and the items ran together as prose.
 */
const LIST_BULLET = "[•·・∙⋅‧●○▪◦‣]", LIST_ITEMS = 2, LIST_MARKED = 0.5, LIST_LINE = new RegExp(`^\\s*(?:${LIST_BULLET}|-\\s|\\d{1,2}[.)]\\s)`), LIST_MARK = new RegExp(`^\\s*${LIST_BULLET}\\s*`);
/**
 * Erased free text without a validated container may be lettered beyond its own box: by `FREE_GROW_X` of its width on each side and `FREE_GROW_Y` of its height
 * above and below, the room its surroundings leave. An allowance, not a decision: no pass or fail side, no nearest value.
 */
const FREE_GROW_X = 0.08, FREE_GROW_Y = 0.35;
/**
 * The share of the lettering's width that a row (a column: its height) beyond it must hold of drawing (over `SOFT` from the paper) to end the area free text grows
 * into (`paperRoom`): a band of art, a panel line or another text is no room for the English, and the area stops short of it by the air a bubble keeps off its
 * outline (`airFor` of `AIR_DEFAULT`). THIN.
 */
const ART_ROW = 0.5;
/** `k` without `t`: up to four boxes. */
const outside = (k: Box, t: Box): Box[] => (k.x1 >= t.x2 || k.x2 <= t.x1 || k.y1 >= t.y2 || k.y2 <= t.y1 ? [k] : [
  { x1: k.x1, y1: k.y1, x2: k.x2, y2: Math.min(k.y2, t.y1) }, { x1: k.x1, y1: Math.max(k.y1, t.y2), x2: k.x2, y2: k.y2 },
  { x1: k.x1, y1: Math.max(k.y1, t.y1), x2: Math.min(k.x2, t.x1), y2: Math.min(k.y2, t.y2) }, { x1: Math.max(k.x1, t.x2), y1: Math.max(k.y1, t.y1), x2: k.x2, y2: Math.min(k.y2, t.y2) },
].filter((b) => b.x2 > b.x1 && b.y2 > b.y1));
/** How far (px) past its lettering, its balloon and what it paints an erase reads the page (the most is the 32 px the trace looks past a text box). A size, twice that. */
const PLAN_LOOKS = 64;
type Planned = { ps: Part[]; plan: Plan; floods?: (Interior | undefined)[] };
/** The page's cleaner with the plans made so far. A plan needs no English, only which parts are erased together, so `ahead` makes them while the translator answers and `unitsOf` finds them made. `theirs`: lettering of the images or windows beside, never this erase's to take. */
function planner(env: Env, img: Img, parts: Part[], ignore: Box[], theirs: Box[]) {
  const painted: Mask[] = [], cleaner = makeCleaner(img, { ignore, net: env.inpaint, log: env.log, trace: painted }), plans = new Map<string, Plan>();
  const insides = new Map<Balloon, Mask | undefined>(), asked = new Map<Balloon, Promise<void>>(), failed = new Set<Balloon>();
  /** Has the balloon net look at every balloon, once, while the translator answers: at all its boxes together (given half of a two-lobe balloon it sees less than half), in the pixels of `img`, a
   * neighbour's rows included. Not before the translation starts: a window dropped before that needs none. A balloon is planned only once its mask is there (`ready`). */
  const look = () => {
    const net = env.shape;
    if (net) for (const b of new Set(parts.flatMap((p) => p.balloon ?? []))) {
      // the balloon as the cleaner takes it: its detector boxes and its lettering (the detector may box a tall balloon only in part)
      const members = [...b.members.values()], texts = members.flatMap((m) => m.owned);
      asked.set(b, balloonInside(img, round([...members.map((m) => m.box), ...texts].reduce(union)), texts.map(round), net)
        .then((m) => void insides.set(b, m), (e: unknown) => { failed.add(b); env.log(`balloon net failed: ${e instanceof Error ? e.message : e}`); }));
    }
  };
  /** Resolves once every balloon of `ps` has its mask (or the net saw none, or failed). */
  const ready = async (ps: Part[]): Promise<void> => { await Promise.all(ps.map((p) => p.balloon && asked.get(p.balloon))); };
  const jobOf = (ps: Part[], keeps: Box[]): Job => {
    const balloon = ps[0]!.balloon, members = balloon && [...new Set(ps.flatMap((p) => [...p.members!]))].map((i) => balloon.members.get(i)!), text = round(ps.map((p) => p.text).reduce(union));
    // `bubble` is the balloon's box: its detector boxes and its lettering (a tall balloon the detector boxed only in part has lettering, grown over the glyphs the box cut, in the rest, and
    // its room is flooded over all of it); `detected` is the detector's boxes alone, where the flood is seeded
    const detected = members && round(members.map((m) => m.box).reduce(union)), bubble = detected && round(union(detected, text));
    return { text, keep: [...theirs, ...keeps].flatMap((k) => outside(k, text)), free: !balloon, ruby: ps.flatMap((p) => p.ruby).map(round), ...(members && { bubble, detected, columns: members.flatMap((m) => m.owned).map(round), inside: insides.get(balloon!) }) };
  };
  // Text that stays as drawn is known only from the reply, and only takes away from what a plan paints: the plan made without it stands unless some of it lies where that plan may paint or look.
  const planOf = (ps: Part[], keeps: Box[]): Plan => {
    const at = (kept: Box[]) => {
      const job = jobOf(ps, kept), key = JSON.stringify([ps.map((p) => p.id), job.text, job.keep]), plan = plans.get(key) ?? cleaner.plan(job);
      plans.set(key, plan);
      return { job, plan };
    };
    const { job, plan } = at([]), seen = [job.text, job.bubble, plan.out.area, ...(job.ruby ?? [])].reduce<Box>((a, b) => (b ? union(a, b) : a), plan.out.box);
    return keeps.some((k) => touch(k, seen, PLAN_LOOKS)) ? at(keeps).plan : plan;
  };
  // `floods`: where a balloon of several utterances (not a peanut, which has its lobes) keeps one erase, the room each utterance has on its own: the
  // flood from its own lettering inside its own detector box, measured before anything is painted (the neighbours' erase changes the pixels).
  /** The erase of the parts `ps` of one balloon (or one free part), in one plan or one per utterance; `keeps`: text that stays as drawn. */
  const planned = (ps: Part[], keeps: Box[]): Planned[] => {
    const plan = planOf(ps, keeps), split = ps.length > 1 && (!plan.out.interior || plan.art);
    return split ? ps.map((p) => ({ ps: [p], plan: planOf([p], keeps) })) : [{ ps, plan, floods: ps.length > 1 && !plan.out.interior!.lobes ? ps.map((p) => planOf([p], keeps).out.interior) : undefined }];
  };
  /** Plans every balloon and free text as if all of it gets English, one at a time with a pause between them, each once its mask is there, until `over`. */
  const ahead = async (over: () => boolean) => {
    let turn = Promise.resolve();
    await Promise.all([...Map.groupBy(parts, (p) => p.balloon ?? p).values()].map(async (ps) => {
      await ready(ps);
      await (turn = turn.then(async () => {
        const pause = Promise.withResolvers<void>();
        setTimeout(pause.resolve);
        await pause.promise;
        if (!over()) planned(ps, []);
      }));
    }));
  };
  return { painted, cleaner, jobOf, planned, look, ready, failed, ahead };
}

/** The unit of the translated parts `ps` that `c` erases together, and how it may be lettered (`letterRooms`). */
function unitOf(env: Env, img: Img, ps: Part[], c: Cleaned, floods?: (Interior | undefined)[]): { unit: Unit; letters: Lettering } {
  const W = img.width, H = img.height, p = ps[0]!, chatKind = p.kind === "chat";
  if (chatKind) p.en = p.en!.replace(CHAT_BREAK, "\n");
  const lines = p.en!.split("\n");
  // left-aligned rows only for text that is actually "name: message" lines (the translator sometimes calls an ordinary bubble "chat": seen, a gasp in a speech
  // bubble rendered left-aligned and overflowing) or a bulleted/numbered list
  const marked = lines.filter((l) => LIST_LINE.test(l)).length, list = marked >= LIST_ITEMS && marked >= LIST_MARKED * lines.length;
  // a free post that slants is lettered along its slant, which the level rows of a chat cannot be
  const slanted = p.free && Math.abs(p.tilt) >= TILT_LEAST;
  const chat = ps.length === 1 && (!slanted && (chatKind ? lines.length >= CHAT_MIN_LINES : lines.length >= CHAT_MIN_LINES_PLAIN) && lines.filter((l) => CHAT_LINE.test(l)).length >= CHAT_NAMED * lines.length || list);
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
  const text = round(ps.map((q) => q.text).reduce(union)), tilt = ps.map((q) => q.tilt).reduce(flatter), voice = mostlyVoice(ps);
  const unit: Unit = { box: c.box, area: a, ...(p.free && c.area && { contained: true as const }), bg: c.bg, fg: c.fg, patch: c.erased ? "pending" : undefined, en: said.join(" "), src: ps.map((q) => q.src).join("\n"), text, kind: p.kind, ...(mostlyLoud(ps) && { emphasis: true as const }), ...(voice && { voice }), chat, glyphH: c.glyphH, interior, stroke: c.stroke, style: c.style, ...(p.row && { row: true }), ...(p.rowOf && { rowOf: p.rowOf }), ...(p.rowBox && { rowBox: p.rowBox }), ...(p.label && { label: true }), ...(!chat && (p.free || interior) && Math.abs(tilt) >= TILT_LEAST && { tilt }) }; // a balloon whose inside was not measured has no room to turn: lettered level. Free text has its own area, whatever kind the translator calls it.
  return { unit, letters: { said, seeds: ps.map((q): [number, number] => centre(q.text)), texts: ps.map((q) => round(q.text)), srcs: ps.map((q) => q.src), spoken: ps.map((q) => ({ ...(/^(?:speech|thought|shout|whisper)$/.test(q.kind) && { kind: q.kind }), ...(isLoud(q) && { emphasis: true as const }), ...(q.voice && { voice: q.voice }) })), floods, bubble: !p.free && !chat, rtl: lobesRtl(env.dir, p.src, p.columns) } };
}
/** The erase of a text reaches at most this many px past its box (the tracing margins, the growth, the seam), and further only where it glows: `GLOW_REACH` lines of text, here its box's longer side. A size. */
const EARLY_CLEAR = 40;
/**
 * Balloons whose English is whole before the reply is, each handed to `show` as a unit once. Only a balloon nothing later in the reply can change: one utterance on flat paper, no item of a run or
 * a chain, its erase clear of its neighbours'. Nothing is painted on `img` (the erase of the page plans on untouched pixels): the patch is cut from a copy.
 */
function earlyUnits(env: Env, img: Img, parts: Part[], { planned, ready }: ReturnType<typeof planner>, show: (u?: Unit) => void, over: () => boolean) {
  const run = runsOf(parts), seen = new Set<number>();
  let read = itemReader(), attempt = 0, shown = false, turn = Promise.resolve();
  /** The balloons and free parts whose erase may share ground with a balloon whose patch is `b`: those within reach. */
  const near = (p: Part, b: Box) => parts.filter((o) => o !== p && touch([...(o.balloon?.members.values() ?? [])].map((m) => m.box).reduce(union, o.text), b, EARLY_CLEAR + GLOW_REACH * Math.max(o.text.x2 - o.text.x1, o.text.y2 - o.text.y1)));
  /** Whether `o` changes the balloon erased as `c`: their patches share ground (cut together, once both are painted) or their rooms do (cut apart). */
  const beside = (o: Part, c: Cleaned) => planned(o.balloon ? parts.filter((q) => q.balloon === o.balloon) : [o], []).some(({ plan: { out } }) => touch(out.box, c.box) || (!!out.interior && (meet(out.interior, c.interior!) || meet(c.interior!, out.interior))));
  const early = async (t: TlItem, mine: number) => {
    const i = parts.findIndex((p) => p.id === t?.id), p = parts[i];
    if (over() || mine !== attempt || !p?.balloon || seen.has(p.id) || typeof t.en !== "string" || t.same_as != null || run[p.id] != null || p.continues || parts[i + 1]?.continues || parts.some((o) => o !== p && o.balloon === p.balloon)) return;
    seen.add(p.id);
    const said = { ...p };
    applyReply([said], { [p.id]: t });
    if (!said.en?.trim()) return;
    const [{ plan }] = planned([p], []) as [Planned], c = plan.out;
    if (c.rejected || !c.interior || c.interior.shape || plan.art || plan.planes.length) return;
    // its neighbours' plans want their masks: a slow one holds up only the balloons beside it (`later`)
    const around = near(p, c.box);
    later(ready(around), mine, () => hand(said, plan, around, mine));
  };
  const hand = async (said: Part, plan: Plan, around: Part[], mine: number) => {
    const c = plan.out;
    if (over() || mine !== attempt || around.some((o) => beside(o, c))) return;
    const { unit, letters } = unitOf(env, img, [said], c), { x1, y1, x2, y2 } = unit.box, width = x2 - x1, height = y2 - y1, copy = copyOf({ d: img.data, w: img.width, h: img.height }, x1, y1, x2, y2).d;
    letterRooms([unit], [letters], [c]);
    const fills = plan.fills.map(([m, colour]): [Mask, Rgb] => [{ ...m, x: m.x - x1, y: m.y - y1 }, colour]);
    for (const [m, colour] of fills) paint(copy, width, m, colour);
    const png = await env.patch({ data: new Uint8ClampedArray(copy.buffer, copy.byteOffset, copy.length), width, height }, { x1: 0, y1: 0, x2: width, y2: height }, fills.map(([m]) => m));
    if (mine !== attempt) return;
    shown = true;
    show({ ...unit, patch: `data:image/png;base64,${png}` });
  };
  /** `run` in its turn (one balloon at a time) once `waited`: what still waits for a mask holds up no other. */
  const later = (waited: Promise<void>, mine: number, run: () => Promise<void>) => {
    void waited.then(() => { turn = turn.then(() => (mine === attempt ? run() : undefined)).catch((e: unknown) => env.log(`early balloon failed: ${e instanceof Error ? e.message : e}`)); });
  };
  return (soFar: string) => {
    if (!soFar) { // a reply starts: what an earlier one that failed gave is void
      attempt++; read = itemReader(); seen.clear();
      if (shown) { shown = false; show(); }
      return;
    }
    const mine = attempt;
    for (const t of read(soFar)) {
      const p = parts.find((q) => q.id === t?.id);
      later(ready(p ? [p] : []), mine, () => early(t, mine));
    }
  };
}
/**
 * One unit per balloon (its translated parts together, in reading order: one erase, one block of lettering) and per free part. A
 * balloon the erase cannot flood as one room (a lobe with no validated interior, or glyphs left to rebuild as art: that is inpainted with
 * the lobes beside it, which then smear) is erased and lettered one utterance at a time. Free text that is already English (a game UI
 * line) stays as drawn, and so does a balloon or a line without one letter ("……", "!?", "♥", "50%"): it reads the same in English. Any other bubble is
 * redrawn, so a laugh the translator echoes ("JUJU ♥") isn't left untranslated.
 */
async function unitsOf(env: Env, img: Img, parts: Part[], { painted, cleaner, jobOf, planned, ready, failed }: ReturnType<typeof planner>) {
  const W = img.width, H = img.height;
  const bare = (t: string) => t.replace(/\s+/g, "").toLowerCase(); // "HP30/30" and "HP 30/30" are the same text
  const worded = new Set(parts.filter((p) => letters(p.src)).map((p) => p.balloon ?? p)); // a balloon with words is erased and lettered whole, its marks too
  const todo = parts.filter((p) => p.en?.trim() && worded.has(p.balloon ?? p) && (!p.free || bare(p.en) !== bare(p.src)));
  // Text that stays as drawn (a credit, a watermark, noise, free English) is no erase's to take, wherever a neighbouring unit's trace or flood reaches: a job keeps the boxes of
  // every such part but those of its own balloons (the leftovers of its own lettering) and of parts merged into it, minus its own text box (what lies inside that is its to erase).
  const balloons = new Set(todo.flatMap((p) => p.balloon ?? [])), keeps = parts.filter((p) => !todo.includes(p) && !p.merged && !(p.balloon && balloons.has(p.balloon))).map((p) => round(p.text));
  await ready(todo);
  if (todo.some((p) => p.balloon && failed.has(p.balloon))) env.partial?.(); // erased without its mask: not the page's last word
  const made = [...Map.groupBy(todo, (p) => p.balloon ?? p).values()].flatMap((ps) => planned(ps, keeps)), groups = made.map((g) => g.ps), plans = made.map((g) => g.plan), floods = made.map((g) => g.floods);
  // lettering the tracing did not find: the glyph net may (nothing is painted yet)
  await Promise.all(plans.map(async (p, i) => { if (p.out.rejected) plans[i] = await cleaner.rescue(jobOf(groups[i]!, keeps), p); }));
  if (plans.some((p) => p.late)) env.partial?.();
  cleaner.paint(plans);
  const cleaned = plans.map((p) => p.out), finished = cleaner.finish(plans);
  env.trace?.push(...painted);
  // A job the cleaner rejected keeps its original lettering and gets no unit; `finished` still indexes every job. Only these final refusals are logged (the harness reports them as text left untranslated).
  for (const [i, ps] of groups.entries()) if (cleaned[i]!.rejected) { const t = round(ps.map((p) => p.text).reduce(union)); env.log(`clean: kept original lettering at ${t.x1},${t.y1}-${t.x2},${t.y2} (${ps[0]!.free ? "free" : "bubble"}): ${cleaned[i]!.rejected}`); }
  const kept = groups.flatMap((_, i) => cleaned[i]!.rejected ? [] : [i]), cs = kept.map((i) => cleaned[i]!);
  const units: Unit[] = [], lettering: Lettering[] = [];
  for (const [k, i] of kept.entries()) {
    const { unit, letters } = unitOf(env, img, groups[i]!, cs[k]!, floods[i]);
    units.push(unit); lettering.push(letters);
  }
  letterRooms(units, lettering, cs);
  // Patches of neighbouring units overlap, so a patch cut before its neighbour was erased would bring the neighbour's
  // original glyphs back on top. Units whose box touches a pending one wait for the inpainting too; the rest are cut now.
  const cut = async (u: Unit) => `data:image/png;base64,${await env.patch(img, u.box, painted)}`;
  const waiting = units.flatMap((u, i) => (u.patch && (cs[i]!.pending || units.some((o, j) => cs[j]!.pending && j !== i && touch(u.box, o.box))) ? [i] : []));
  for (const i of waiting) { units[i]!.pending = true; units[i]!.patch = undefined; }
  for (const u of units) if (u.patch) u.patch = await cut(u);
  const patches = finished.then(async (ok) => {
    if (cs.some((c) => c.rough)) env.partial?.();
    const out: Record<number, string | null> = {};
    for (const i of waiting) out[i] = ok[kept[i]!] ? await cut(units[i]!).catch(() => null) : null;
    return out;
  });
  return { units, patches };
}

/** Lettered in the shout face: drawn thicker than the page's speech, or a balloon the model calls a shout (a crowd's shouts are often drawn thinner; a cut-off one ends without "!"). */
const isLoud = (q: Part) => !!q.emphasis || (q.kind === "shout" && !q.free);
/** Several utterances lettered as one block have one face: emphasis needs the loud ones to hold most of the text. Lobes and rooms have their own (`letterRooms`). */
const mostlyLoud = (ps: Part[]) => ps.reduce((n, q) => n + (isLoud(q) ? 1 : -1) * q.src.length, 0) > 0;
/** A voice lettered as one block needs most of its text to carry it; lobes and rooms have their own (`letterRooms`). */
const mostlyVoice = (ps: Part[]) => {
  const votes = new Map<PicVoice, number>(); let total = 0;
  for (const q of ps) { total += q.src.length; if (q.voice) votes.set(q.voice, (votes.get(q.voice) ?? 0) + q.src.length); }
  const best = [...votes].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] * 2 > total ? best[0] : undefined;
};
/** Stroke thickness relative to the page median separating ordinary from emphasized balloon lettering. THIN. */
const BOLD_PEN = 1.5;
/** Twice ink area / boundary pixels estimates the width of a long stroke. The minority side of
 * mid-grey is ink, so reversed lettering works too. Use the tight OCR box, before erasure. */
function penWidth({ data, width, height }: Img, text: Box) {
  const b = round(text), x = Math.max(0, b.x1), y = Math.max(0, b.y1);
  const w = Math.min(width, b.x2) - x, h = Math.min(height, b.y2) - y;
  if (w <= 0 || h <= 0) return 0;
  const pixels = new Uint8Array(w * h);
  let dark = 0;
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const k = ((y + j) * width + x + i) * 4;
    if (luma(data[k]!, data[k + 1]!, data[k + 2]!) < 128) { pixels[j * w + i] = 1; dark++; }
  }
  const ink = dark <= pixels.length / 2 ? 1 : 0, area = ink ? dark : pixels.length - dark;
  if (!area) return 0;
  let edge = 0;
  for (let p = 0; p < pixels.length; p++) {
    if (pixels[p] !== ink) continue;
    if (p % w === 0 || p % w === w - 1 || pixels[p - 1] !== ink || pixels[p + 1] !== ink || pixels[p - w] !== ink || pixels[p + w] !== ink) edge++;
  }
  return 2 * area / edge;
}

/** Thick lettering alone is no shout: strange voices, names and calm lines are drawn thick too. One that is has an exclamation mark. */
const RAISED = /[!！‼⁉]/;
/** Before streaming so the first preview, final page and replay use the same evidence. */
function markEmphasis(img: Img, parts: Part[]) {
  const samples = parts.filter((p) => !p.free && !p.garbled && /\p{L}/u.test(p.src));
  if (samples.length < 3) return; // need a pair of peers to establish ordinary weight
  const pens = samples.map((p) => penWidth(img, p.text)), widths = pens.filter(Boolean).sort((a, b) => a - b);
  if (widths.length < 3) return;
  const mid = widths.length >> 1, typical = (widths[mid]! + widths[(widths.length - 1) >> 1]!) / 2;
  for (const [i, pen] of pens.entries()) if (pen >= BOLD_PEN * typical && RAISED.test(samples[i]!.src)) samples[i]!.emphasis = true;
}

/**
 * Detect and read the text of one image (no story context needed, so callers run this ahead for the next images and
 * windows). `translate` then translates it with `ctx`: pages don't wait for each other's translations, because the
 * context is original text, not English. The translator's new glossary entries are added to `ctx.glossary`.
 *
 * `rows` (background.ts): `page`, the rows [from, to) of `img` that are the image read, where the rest are rows of the images
 * drawn above and below it (absent: all of it); `own`, the rows that are this call's (the neighbours, or the windows beside
 * this one, have the rest). A balloon (or a part outside every balloon) belongs to the one that holds the centre of its
 * lettering; the others are neither sent to the translator nor erased.
 */
export async function analyzeImage(env: Env, whole: Img, rows?: { own: [from: number, to: number]; page: [from: number, to: number]; /** the image these rows are a window of is a strip (`STRIP`), however short the window */ strip?: boolean }): Promise<Analysis> {
  const [start, end] = rows?.page ?? [0, whole.height];
  // the page's rows read as without neighbours, then moved down to where they are in `img`
  const page = rowsOf(whole, start, end), strip = rows?.strip ?? page.height > STRIP * page.width;
  const chunks = chunksOf(page);
  const raw = await detectChunks(env, page, chunks), kept = raw.map(withoutLogos(page, strip));
  // a logo is kept as drawn, not forgotten: its boxes are no erase's to take (the stamps' `ignore`), and stamps repeat over every detection, so dropping a coloured one leaves its group a stamp
  const logos = raw.flat().filter((d) => d.cls !== 0 && !kept.some((ds) => ds.includes(d))).map((d) => d.box);
  const wm = watermarks(raw.flat(), page.width, page.height, strip), { isWatermark } = wm;
  // A neighbour's rows stay only across a join the page's own rows show something at (`JOIN_EDGE`). The others go unread and unpainted: with them an erase
  // flooded on through a joined balloon into the neighbour's lettering, and needed a net where the page alone had a flat fill.
  const reaches = (gap: (b: Box) => number) => kept.some((ds) => ds.some((d) => gap(d.box) <= JOIN_EDGE * page.width));
  const ends = { above: reaches((b) => b.y1), below: reaches((b) => page.height - b.y2) };
  const top = start && ends.above ? 0 : start, bottom = end < whole.height && ends.below ? whole.height : end;
  const img = rowsOf(whole, top, bottom), from = start - top, to = end - top, own = rows && ([rows.own[0] - top, rows.own[1] - top] as const);
  const down = (b: Box): Box => ({ ...b, y1: b.y1 + from, y2: b.y2 + from });
  const dets = from ? kept.map((ds) => ds.map((d): Det => ({ ...d, box: down(d.box) }))) : kept;
  const theirs = await detectJoins(env, img, from, to, dets, strip);
  const ignore = [...wm.ignore, ...logos.map(round)].map(down), texts = dets.flat().filter((d) => d.cls !== 0 && !isWatermark(d)).map((d) => d.box);
  const regions = dets.map((ds) => regionsOf(img, ds, isWatermark, ignore));
  const rtl = env.dir !== "ltr", lettered = regions.some((rs) => rs.length);
  let panelJob: Promise<Box[]> | undefined, panelLogged = false;
  const logPanel = (msg: string) => { if (!panelLogged) { panelLogged = true; env.log(msg); } };
  const wantsPanels = (lang: Lang | undefined) => !!lang && !strip && lettered && (lang === "latin" ? !!env.panels : regions.some((rs) => inColumns(rs, lang, strip, [])));
  const startPanels = () => {
    if (panelJob || !env.panels) return;
    panelJob = Promise.resolve().then(() => env.panels!(img)).catch((e: unknown) => { logPanel(`panel net failed: ${e instanceof Error ? e.message : e}`); return []; });
  };
  // Start the panel net early when the series language already says the page uses panels; otherwise as soon as the page's own language does.
  if (env.panels && !strip && lettered && (env.lang === "japanese" || env.lang === "latin" || (env.lang === "chinese" && regions.some((rs) => inColumns(rs, "chinese", strip, []))))) startPanels();
  const { lang, final, read, ruby, tilt, garbled, unsure } = await readPage(env, img, dets, regions, (lang) => { if (wantsPanels(lang)) startPanels(); });
  // a label not read surely stays as drawn: no neighbour's growth or erase takes it, but for what lies in that neighbour's own box
  const isRead = (k: number, i: number) => read[k]![i]!.trim() !== "", boxes = regions.flatMap((rs, k) => rs.filter((_, i) => isRead(k, i)).map((d) => round(d.box)));
  ignore.push(...regions.flatMap((rs, k) => rs.filter((d, i) => d.vouched && !isRead(k, i))).flatMap((d) => boxes.reduce((ks, t) => ks.flatMap((b) => outside(b, t)), [round(d.box)])));
  const usePanels = wantsPanels(final);
  if (usePanels && !env.panels) logPanel("panel net unavailable");
  if (usePanels && env.panels && !panelJob) startPanels();
  const panels = usePanels && panelJob ? orderPanels(await panelJob, rtl) : [];
  const pg: Page = { img, strip, dets, regions, read, final, ruby, tilt, garbled, unsure, ignore, texts, rtl, panels };
  let nextId = 1;
  // one translate call for the whole window: chunks were translated one call each, ~2 s apiece, strictly in series
  const built = chunks.map((_, k) => chunkParts(pg, k, () => nextId++)), parts = built.flat();
  const others = new Set(own && [...Map.groupBy(parts, (p) => p.balloon ?? p).values()].flatMap((ps) => {
    const y = centre(ps.map((p) => p.text).reduce(union))[1];
    return y >= own[0] && y < own[1] ? [] : ps;
  }));
  const mine = parts.filter((p) => !others.has(p));
  markEmphasis(img, mine);
  const desk = planner(env, img, mine, ignore, [...theirs, ...[...others].map((p) => round(p.text))]);
  let later: Promise<Record<number, string | null>> = Promise.resolve({});
  // asked now, not with the translation: pages wait their turn for that one, and it is when the page is painted
  const stop = new AbortController();
  // measured on book pages: a strip has no panels, and a picture of a whole window of it is too small to read
  let drawn: Promise<string[]> | undefined;
  const draw = env.settings.pictures && env.pictures && mine.length && !strip
    ? async () => ((await env.picturesOn?.()) === false ? [] : (drawn ??= env.pictures!(img, mine.map((p) => ({ id: p.id, box: p.text })), panels.length ? panels : [{ x1: 0, y1: 0, x2: img.width, y2: img.height }]))) : undefined;
  const voice = draw && askVoices(env, mine, draw, stop.signal);
  return {
    ends,
    lang,
    overArt: mine.some((p) => p.free),
    sources: mine.map((p) => p.src),
    regions: regions.flatMap((rs, k) => rs.map((d, i) => ({ box: round({ ...d.box, y1: d.box.y1 + top, y2: d.box.y2 + top }), src: read[k]![i]! }))),
    patches: () => later,
    translate: async (ctx, early) => {
      let over = false;
      const down = (u: Unit) => (top ? shifted(u, top) : u); // from the rows of `img` to those of the caller's image
      desk.look();
      void desk.ahead(() => over).catch(() => undefined); // a plan that fails here fails again, and is reported, in `unitsOf`
      try { try { await settle(env, mine, ctx, early && earlyUnits(env, img, mine, desk, (u) => { if (!over) early(u && down(u)); }, () => over), draw); } catch (e) { stop.abort(); throw e; } } finally { over = true; }
      if (voice) { const heard = await waitAtMost(voice, VOICE_WAIT, () => stop.abort()); if (heard) applyVoices(mine, heard); }
      const out = await unitsOf(env, img, mine, desk);
      later = out.patches;
      return out.units.map(down);
    },
  };
}
