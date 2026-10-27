// Image → translated text units. Environment-agnostic: runs in the extension background page and under Bun.
// detect (on-device model) → drop watermarks → read crops with on-device OCR → translate and label with the chosen
// provider (rolling context; drops credits, watermarks, sound effects and OCR noise) → colors + cleaned patches.
import { gutterRows, planCuts, quietRow } from "./strip";
import { cleaner as makeCleaner, type Job, type Plan } from "./clean";
import { apart, balloonParts, partition, within, without, type Rows } from "./typeset";
import { growBlock, ringStats, type Box, type Mask, type Rgb } from "./pixels";
import type { Inpainter } from "./inpaint";
import type { LetterStyle } from "./style";
import { complete } from "./providers";
import type { Settings } from "./settings";
import type { Lang, OcrResult } from "./ocr";
import { isPinned, SENT_LINES, type Pins } from "./glossary";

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
 * English goes, in `fg`. For a flat-filled bubble `interior` gives the room for lettering row by row (absent: use
 * `area`). `pending`: the patch isn't ready yet (see `Analysis.patches`). `glyphH`: median source line height (a cap for the English font size). `stroke`: the surface is rebuilt art,
 * so English needs an outline in `bg`.
 */
export type Unit = { box: Box; area: Box; bg: Rgb; fg: Rgb; patch?: string; pending?: boolean; en: string; parts?: { en: string; room: Rows }[]; spread?: true; rooms?: { en: string; room: Rows }[]; src: string; text?: Box; kind: string; chat: boolean; interior?: Rows; glyphH?: number; stroke?: boolean; style?: LetterStyle };
/** `u` moved `dy` px down: a window of a taller image is analysed in its own coordinates. */
export const shifted = (u: Unit, dy: number): Unit => {
  const down = (b: Box): Box => ({ ...b, y1: b.y1 + dy, y2: b.y2 + dy }), rows = (r: Rows): Rows => ({ ...r, y0: r.y0 + dy }), each = (l: { en: string; room: Rows }[]) => l.map((p) => ({ ...p, room: rows(p.room) }));
  return { ...u, box: down(u.box), area: down(u.area), ...(u.text && { text: down(u.text) }), ...(u.interior && { interior: rows(u.interior) }), ...(u.parts && { parts: each(u.parts) }), ...(u.rooms && { rooms: each(u.rooms) }) };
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

type B = [number, number, number, number];
type Det = { box: B; cls: number; score: number }; // cls 0 bubble, 1 text_bubble, 2 text_free
/** `ruby`: furigana boxes (page px) beside the part's lettering, erased with it. `garbled`: every box read into it is scribble. */
type Part = { id: number; kind: string; src: string; text: B; layout: B; free: boolean; ruby: B[]; en?: string; continues?: boolean; caption?: boolean; garbled: boolean; balloon?: Balloon; members?: Set<number> };
/** A drawn balloon, decided once per page: the detector bubbles that are one balloon, each with its box and every lettering box in it.
 * Its translated parts (one per utterance, see `analyzeImage`) are erased and lettered together, over the members they sit in. */
type Balloon = { members: Map<number, { box: B; owned: B[] }> };
/** A `faint` reading (no sure letter, see ocr.ts) is scribble when its crop is a large balloon: at least this share of the page width squared,
 * which stays the same at any resolution of the page. Over 1746 Japanese readings of three works (445 pages) 42 were faint and 13 stray: the
 * 12 in crops of 3.5% or more are 11 drawn effects, scribbles and art and one notice board read as "要"; the 38 below (0.3% to 2.5%) are bold
 * gasps the recognizer cannot read and small art, which still go to the translator. Nearest dropped 3.5%, nearest kept 2.5% (both about
 * 17% from the cut-off). Tuning: ja-fix p68/p69 (fixture size and 0.4x to 0.9x copies). Held-out (ja-b1, ja-b2, zh, kuaikan,
 * 0.4.2 sweep of 512 pages): 8 texts no longer sent, all drawn effects; the notice board is not among them in the final sweep. */
const FAINT_SCRIBBLE = 0.03;
/** Ink is grown by this many px into the walls of the paper test of `connected`: the narrowest neck that still joins two lettering boxes
 * is a little over twice that wide. `SENTENCE_WALL`: two columns of one sentence join into one part (a hole in a printed line or two
 * outlines touching must not join two sentences); phase-0 value, not retuned: nearest pass 3, nearest fail 2, within 10%: needs more
 * evidence. `BALLOON_WALL`: bubbles are one balloon (a layout and erase decision). Of the 64 overlapping pairs of lettering the suite
 * logged, the 14 that stop connecting at a wall of 1 to 3 (6 + 6 + 2) are all two balloons touching, by eye: speech bubbles whose tail or
 * edge meets the next (es-120 p2 'Repair?' and its neighbour, es-121 p1-p3, korean-116 p1 and p3), joined by a sliver of paper between
 * their outlines. Every pair that connects at 4 or more (one pair at 4, the kuaikan p3 cloud; the rest at 5 or more: every ja-fix column
 * pair, the stepped captions) is one balloon. Nearest pass 4 (1 pair), nearest fail 3 (2 pairs): one px of the cut-off, within 10%,
 * needs more evidence; the classes do not overlap on the suite. */
const SENTENCE_WALL = 3, BALLOON_WALL = 4;
type TlItem = { id: number; kind?: string; en: string; same_as?: number | null };

const overlap = (a: B, b: B) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const area = (a: B) => (a[2] - a[0]) * (a[3] - a[1]);
const iou = (a: B, b: B) => overlap(a, b) / (area(a) + area(b) - overlap(a, b) || 1);
const union = (a: B, b: B): B => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const toBox = (b: B): Box => ({ x1: Math.round(b[0]), y1: Math.round(b[1]), x2: Math.round(b[2]), y2: Math.round(b[3]) });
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
// sits inward); stamps cut by a chunk edge slipped past the repeat check.
const inEdgeStrip = (b: B, W: number) => b[2] <= W * 0.15 || b[0] >= W * 0.85;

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
      raw.push({ box: [r.boxes[i * 4]!, r.boxes[i * 4 + 1]! + t + y0, r.boxes[i * 4 + 2]!, r.boxes[i * 4 + 3]! + t + y0], cls: Number(r.labels[i]), score: r.scores[i]! });
  }));
  // floors: 0.5 for bubbles (a 0.44 false bubble swallowed narration), 0.4 for text (real narration scored 0.47).
  // A box cut by an internal tile seam (t or t + th) can score higher than the full box from the neighbouring tile
  // (the full box was dropped as a duplicate, leaving half a bubble or column): such a pair is unioned. The seam is
  // horizontal, so the pair shares its x-extent; a duplicate that doesn't (a box spanning two joined lobes) is only
  // dropped, as before: unioned, it made the upper lobe's box cover both lobes.
  const seams = tops.flatMap((t) => [y0 + t, y0 + t + th]).filter((y) => y > y0 && y < y1);
  const atSeam = (b: B) => seams.some((s) => Math.abs(b[1] - s) <= 4 || Math.abs(b[3] - s) <= 4);
  const clipPair = (a: B, b: B) => (atSeam(a) || atSeam(b)) && Math.abs(a[0] - b[0]) + Math.abs(a[2] - b[2]) <= 0.25 * Math.max(a[2] - a[0], b[2] - b[0]);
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
const boxy = (px: Uint8Array | Uint8ClampedArray, W: number, b: B) => {
  const [x1, y1, x2, y2] = b.map(Math.round) as B, side = Math.min(x2 - x1, y2 - y1), s = Math.max(2, Math.round(0.1 * side)), gap = Math.max(3, Math.round(0.06 * side));
  const lum = (x: number, y: number) => { const i = (y * W + x) * 4; return (px[i]! + px[i + 1]! + px[i + 2]!) / 3; };
  if (side < 12) return false;
  const inner: number[] = [];
  for (let y = y1 + gap; y < y2 - gap; y += 3) for (let x = x1 + gap; x < x2 - gap; x += 3) inner.push(lum(x, y));
  const bg = inner.sort((a, c) => a - c)[inner.length >> 1]!;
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
    if (q && q.free === p.free && !/[。．.!?！？…‥」』"”~～♥♡]\s*$/u.test(q.src)) run[p.id] = run[q.id] ??= q.id;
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

/**
 * Detect and read the text of one image (no story context needed, so callers run this ahead for the next images and
 * windows). `translate` then translates it with `ctx`: pages don't wait for each other's translations, because the
 * context is original text, not English. The translator's new glossary entries are added to `ctx.glossary`.
 */
export async function analyzeImage(env: Env, img: Img): Promise<Analysis> {
  const W = img.width, H = img.height;
  const cuts = planCuts(gutterRows(img.data, W, H), H, undefined, undefined, (from, to, want) => quietRow(img.data, W, from, to, want));
  const chunks: B[] = [];
  for (let k = 0; k < cuts.length - 1; k++) chunks.push([0, cuts[k]!, W, cuts[k + 1]!]);
  const dets = await Promise.all(chunks.map((c) => detectChunk(env, img, c[1], c[3])));

  // Repeated narrow text is a watermark. A tall vertical line hugging the page edge is one on its own (webtoon
  // dialogue is horizontal; left/right stamps differ in size, so they never matched); other edge stamps need three
  // matches; middle-page stamps need four to avoid
  // mistaking similarly sized dialogue boxes for credits. Keep exact middle boxes; edge columns are ignored full-height
  // (stamps cut by chunk boundaries go undetected) except on rows of detected text reaching past the column, whose
  // glyphs can cross it. A cut stamp stays inside its column, so it never opens a gap.
  const sig = (b: B) => `${Math.round((b[0] / W) * 20)},${Math.round((b[2] / W) * 20)},${Math.round(((b[3] - b[1]) / W) * 5)}`;
  const atEdge = (b: B) => b[0] < W * 0.12 || b[2] > W * 0.88;
  const stampShape = (b: B) => b[2] - b[0] < W * (atEdge(b) ? 0.4 : 0.25);
  const sigCount: Record<string, number> = {};
  for (const d of dets.flat()) if (d.cls !== 0 && stampShape(d.box)) sigCount[sig(d.box)] = (sigCount[sig(d.box)] ?? 0) + 1;
  const isWatermark = (d: Det) =>
    H > 3 * W && d.cls !== 0 && stampShape(d.box) && sigCount[sig(d.box)]! >= (!atEdge(d.box) ? 4 : d.box[3] - d.box[1] > 3 * (d.box[2] - d.box[0]) ? 1 : 3);
  const wm = dets.flat().filter(isWatermark).map((d) => d.box);
  const ignore: Box[] = wm.map(toBox);
  const texts = dets.flat().filter((d) => d.cls !== 0 && !isWatermark(d)).map((d) => d.box);
  for (const side of [wm.filter((b) => b[0] < W * 0.12), wm.filter((b) => b[2] > W * 0.88)]) {
    if (!side.length) continue;
    const x1 = Math.max(0, Math.round(Math.min(...side.map((b) => b[0])) - 4)), x2 = Math.min(W, Math.round(Math.max(...side.map((b) => b[2])) + 4));
    let y1 = 0;
    // carve only rows of wide text whose own detected box enters the column; nearby text leaves the stamps alone
    const reach = texts.filter((t) => t[2] - t[0] > x2 - x1 + 20 && t[0] < x2 && t[2] > x1);
    for (const t of reach.sort((a, b) => a[1] - b[1])) {
      if (t[1] - 8 > y1) ignore.push({ x1, y1, x2, y2: Math.round(t[1] - 8) });
      y1 = Math.max(y1, Math.round(t[3] + 8));
    }
    if (y1 < H) ignore.push({ x1, y1, x2, y2: H });
  }

  let nextId = 1;
  // a detected bubble with no text box in it is read whole (inset past its outline): the detector missed the lettering
  // of short shouts in jagged bubbles ("¡KYAAT...!"), which then stayed untranslated
  const inset = (b: B): B => [b[0] + (b[2] - b[0]) * 0.1, b[1] + (b[3] - b[1]) * 0.1, b[2] - (b[2] - b[0]) * 0.1, b[3] - (b[3] - b[1]) * 0.1];
  const inside = (t: B, b: B) => (t[0] + t[2]) / 2 > b[0] && (t[0] + t[2]) / 2 < b[2] && (t[1] + t[3]) / 2 > b[1] && (t[1] + t[3]) / 2 < b[3];
  // Joined lobes' boxes overlap: pick the bubble covering the largest share of `t` (ties: smaller bubble)
  const bubbleOf = (t: B, bs: Det[]) =>
    bs.filter((b) => inside(t, b.box)).sort((a, b) => overlap(t, b.box) / area(t) - overlap(t, a.box) / area(t) || area(a.box) - area(b.box))[0];
  const regionsOf = (k: number) => {
    const texts = dets[k]!.filter((d) => d.cls !== 0 && !isWatermark(d)), bubbles = dets[k]!.filter((d) => d.cls === 0);
    const empty = bubbles.filter((d) => !texts.some((t) => bubbleOf(t.box, bubbles) === d)).map((d): Det => ({ box: inset(d.box), cls: 1, score: d.score }));
    return [...texts, ...empty].sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  };
  // OCR needs no story context, so every region is read now, in parallel (the background runs it in its worker pool);
  // translation below stays in order. Language: the three largest regions are each asked which language their text is
  // ("auto": all three recognizers read the crop and the one reading it most confidently wins, see ocr.ts) and vote
  // with their area. Nothing readable in them (a page of sound effects, a one-word page): the language of the previous
  // pages (`env.lang`), else Korean first, switching to Latin when what it read has no Hangul.
  const regions = chunks.map((_, k) => regionsOf(k));
  // The detector's box can stop a few px short of the lettering, and the OCR takes ink touching the crop's edge for
  // outline: the margin is 15% of the box's short side (a fixed 6 px read two clean vertical bubbles as 2-3 stray glyphs)
  const crop = (d: Det): [Img, number, number] => {
    const pad = Math.max(6, Math.round(0.15 * Math.min(d.box[2] - d.box[0], d.box[3] - d.box[1])));
    const x1 = Math.max(0, Math.round(d.box[0]) - pad), y1 = Math.max(0, Math.round(d.box[1]) - pad);
    const x2 = Math.min(W, Math.round(d.box[2]) + pad), y2 = Math.min(H, Math.round(d.box[3]) + pad), w = x2 - x1, h = y2 - y1;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) data.set(img.data.subarray(((y1 + y) * W + x1) * 4, ((y1 + y) * W + x2) * 4), y * w * 4);
    return [{ data, width: w, height: h }, x1, y1];
  };
  // A wide box of CJK text is horizontal lines (an afterword, a caption), but the recognizer reads a block of tight
  // lines as stacked vertical columns and returns garbage for it. Its lines are cut at the blank rows between them and
  // each read alone. Returns nothing unless the box holds ≥2 lines of alike height.
  const lineStrips = (d: Det): Det[] => {
    const [x1, y1, x2, y2] = [Math.max(0, Math.round(d.box[0])), Math.max(0, Math.round(d.box[1])), Math.min(W, Math.round(d.box[2])), Math.min(H, Math.round(d.box[3]))];
    if (x2 - x1 < 2 * (y2 - y1)) return [];
    const grey = (x: number, y: number) => { const i = (y * W + x) * 4; return (img.data[i]! + img.data[i + 1]! + img.data[i + 2]!) / 3; };
    const sample: number[] = [];
    for (let y = y1; y < y2; y += 2) for (let x = x1; x < x2; x += 2) sample.push(grey(x, y));
    const bg = sample.sort((a, b) => a - b)[sample.length >> 1] ?? 255, runs: [number, number][] = [];
    let start = -1;
    for (let y = y1; y <= y2; y++) {
      let ink = 0;
      if (y < y2) for (let x = x1; x < x2; x++) if (Math.abs(grey(x, y) - bg) > 100) ink++;
      if (ink >= 3 && start < 0) start = y;
      else if (ink < 3 && start >= 0) { if (y - start >= 8) runs.push([start, y]); start = -1; }
    }
    const med = runs.map(([a, b]) => b - a).sort((a, b) => a - b)[runs.length >> 1] ?? 0;
    return runs.length >= 2 && runs.every(([a, b]) => b - a >= 0.5 * med && b - a <= 2 * med) ? runs.map(([a, b]): Det => ({ box: [x1, a, x2, b], cls: d.cls, score: d.score })) : [];
  };
  const rubyOf = new Map<string, B[]>(), garbled = new Set<string>();
  const read1 = async (d: Det, lang: Lang | "auto") => {
    const [crop1, ox, oy] = crop(d);
    const r = await env.ocr(crop1, lang).catch((e) => { env.log(`ocr failed: ${e}`); throw e; });
    rubyOf.set(d.box.join(), r.ruby.map((b): B => [b.x1 + ox, b.y1 + oy, b.x2 + ox, b.y2 + oy]));
    if (r.garbled || (r.faint && crop1.width * crop1.height >= FAINT_SCRIBBLE * W * W)) garbled.add(d.box.join()); else garbled.delete(d.box.join());
    return r.text;
  };
  const ocr = async (d: Det, lang: Lang | "auto") => {
    const strips = lang !== "auto" && cjk(lang) ? lineStrips(d) : [];
    if (!strips.length) return read1(d, lang);
    rubyOf.set(d.box.join(), []);
    const text = (await Promise.all(strips.map((s) => read1(s, lang)))).filter((t) => t.trim()).join("\n");
    if (strips.every((s) => garbled.has(s.box.join()))) garbled.add(d.box.join()); else garbled.delete(d.box.join());
    return text;
  };
  // a big region whose own language is the page's was read by its probe: it isn't read again (one split into lines is)
  const probed = new Map<Det, string>();
  const readAll = (lang: Lang) => Promise.all(regions.map((rs) => Promise.all(rs.map((d) => (cjk(lang) && lineStrips(d).length ? undefined : probed.get(d)) ?? ocr(d, lang)))));
  const hangul = (s: string) => (s.match(/\p{Script=Hangul}/gu) ?? []).length;
  const latinLooking = (s: string, min: number) => {
    const letters = s.match(/\p{L}/gu) ?? [];
    return letters.length >= min && hangul(s) < letters.length * 0.3;
  };
  const letters = (s: string) => (s.match(/\p{L}/gu) ?? []).length;
  const big = regions.flat().sort((a, b) => area(b.box) - area(a.box)).slice(0, 3);
  const votes: Partial<Record<Lang, number>> = {};
  const probes = (await Promise.all(big.map((d) => ocr(d, "auto")))).map((v) => v.split("\n"));
  // with the series language known, one or two stray glyphs read off art ("한\n안" from a Spanish page's artwork) are too
  // weak a reading to overrule it
  for (const [i, [l, ...text]] of probes.entries())
    if (LANGS.includes(l!) && (!env.lang || letters(text.join("")) >= 3)) votes[l as Lang] = (votes[l as Lang] ?? 0) + area(big[i]!.box);
  let lang = (Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0] ?? env.lang) as Lang | undefined;
  for (const [i, [l, ...text]] of probes.entries()) if (l === lang && text.length) probed.set(big[i]!, text.join("\n"));
  let read = await readAll(lang ?? "korean");
  if (!lang && latinLooking(read.flat().join(""), 1)) { lang = "latin"; read = await readAll("latin"); }
  const final: Lang = lang ?? "korean";
  // a text box in a bubble that reads as fragments ("V / É -ESP E" for "¡E-ESPERA...!": the box covered half the
  // lettering), or Korean of one or two syllables ("…아니" read as "아"), is read again as the whole bubble interior,
  // kept if that finds more letters. Korean words are too short for the fragment test.
  const fragmented = (s: string) => { const l = letters(s); return l > 0 && (s.match(/\p{L}{3,}/gu) ?? []).join("").length <= l * 0.6; };
  await Promise.all(regions.flatMap((rs, k) => rs.map(async (d, i) => {
    const b = bubbleOf(d.box, dets[k]!.filter((x) => x.cls === 0)), s = read[k]![i]!;
    if (b && (final === "latin" ? fragmented(s) : letters(s) <= 2)) {
      const alt = await ocr({ box: inset(b.box), cls: 1, score: d.score }, final);
      if (letters(alt) > letters(read[k]![i]!)) { read[k]![i] = alt; rs[i] = { ...d, box: inset(b.box) }; }
    }
    // Still nothing in the page's language: the lettering may be another one (signs, borrowed words, a bubble in a
    // second language), which a page-language vote must not discard. Only an identified different language counts.
    if (!read[k]![i]!.trim()) {
      const [l, ...text] = (await ocr(d, "auto")).split("\n");
      if (l !== final && LANGS.includes(l!) && text.join("\n").trim()) read[k]![i] = text.join("\n");
    }
  })));
  const all: Part[] = [], bubbleBoxes: B[] = [];
  for (let k = 0; k < chunks.length; k++) {
    const bubbles = dets[k]!.filter((d) => d.cls === 0);
    // parts: lines inside one bubble become one part; free text stays per line (the translator may merge via same_as)
    const parts: Part[] = [];
    const byBubble: Record<number, Part> = {};
    const layoutOf = (b: B): B => [b[0] + (b[2] - b[0]) * 0.12, b[1] + (b[3] - b[1]) * 0.12, b[2] - (b[2] - b[0]) * 0.12, b[3] - (b[3] - b[1]) * 0.12];
    // One balloon the detector boxed twice or more (a spike holding lettering of another size, the columns of a cloud) gives
    // overlapping bubbles. They are one balloon when the paper round the lettering of two of them is one connected area, and no
    // straight dark line (the side of a frame: much longer than a glyph stroke) runs down the gap between the lettering: two
    // rectangular caption boxes side by side share paper where their frames overlap, but each keeps its own side.
    const sets = () => { const parent = bubbles.map((_, i) => i), root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!))); return { root, join: (i: number, j: number) => { parent[root(j)] = root(i); } }; };
    // Two columns side by side that span ≥80% alike may be one sentence cut in two: one part. (Staggered or stacked columns
    // are separate utterances of the balloon.)
    const aligned = (a: B, b: B) => {
      const gx = Math.max(a[0], b[0]) - Math.min(a[2], b[2]), gy = Math.max(a[1], b[1]) - Math.min(a[3], b[3]);
      return gy < -0.8 * Math.min(a[3] - a[1], b[3] - b[1]) && gx < Math.min(a[2] - a[0], b[2] - b[0]);
    };
    // A straight dark line (the side of a frame: much longer than a glyph stroke) runs down the gap between the lettering of two
    // overlapping rectangular caption boxes: each keeps its own side, however the paper connects round the line's ends.
    const framed = (a: B, b: B) => {
      const y1 = Math.max(0, Math.round(Math.min(a[1], b[1]))), y2 = Math.min(H, Math.round(Math.max(a[3], b[3]))), minH = Math.min(a[3] - a[1], b[3] - b[1]);
      const bx1 = Math.round(Math.min(a[2], b[2])) - 8, bx2 = Math.round(Math.max(a[0], b[0])) + 8;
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
    const connected = (a: B, b: B, wall: number) => {
      const u = union(a, b), x1 = Math.max(0, Math.round(u[0])), y1 = Math.max(0, Math.round(u[1])), w = Math.min(W, Math.round(u[2])) - x1, h = Math.min(H, Math.round(u[3])) - y1;
      if (w * h > 600_000) return false;
      // ink grown by `wall` px stands for the outlines (also the light-grey fuzz of a thought cloud): a hole in a printed line
      // or two outlines touching must not join balloons
      const ink = new Uint8Array(w * h);
      for (let p = 0; p < w * h; p++) { const o = ((y1 + Math.floor(p / w)) * W + x1 + (p % w)) * 4; ink[p] = img.data[o]! + img.data[o + 1]! + img.data[o + 2]! < 600 ? 1 : 0; }
      const grow = (s: Uint8Array, dx: number, dy: number) => {
        const g = new Uint8Array(w * h);
        for (let p = 0; p < w * h; p++) if (s[p]) for (let t = -wall; t <= wall; t++) { const x = (p % w) + t * dx, y = Math.floor(p / w) + t * dy; if (x >= 0 && x < w && y >= 0 && y < h) g[y * w + x] = 1; }
        return g;
      };
      const blocked = grow(grow(ink, 1, 0), 0, 1), label = new Int32Array(w * h), paper = (p: number) => !blocked[p];
      let n = 0;
      for (let s = 0; s < w * h; s++) {
        if (label[s] || !paper(s)) continue;
        label[s] = ++n;
        for (const stack = [s]; stack.length; ) {
          const p = stack.pop()!, x = p % w;
          for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w])
            if (q >= 0 && q < w * h && !label[q] && paper(q)) { label[q] = n; stack.push(q); }
        }
      }
      // the paper component covering most of each text box
      const main = (t: B) => {
        const count = new Map<number, number>();
        for (let y = Math.round(t[1]) - y1; y < Math.round(t[3]) - y1; y++) for (let x = Math.round(t[0]) - x1; x < Math.round(t[2]) - x1; x++) { const l = label[y * w + x]!; if (l) count.set(l, (count.get(l) ?? 0) + 1); }
        return [...count].sort((p, q) => q[1] - p[1])[0]?.[0];
      };
      const m = main(a);
      return m !== undefined && m === main(b);
    };
    const owner = regions[k]!.map((d) => { const h = bubbleOf(d.box, bubbles); return h ? bubbles.indexOf(h) : -1; });
    const texted = regions[k]!.flatMap((_, i) => (read[k]![i]!.trim() && owner[i]! >= 0 ? [i] : []));
    // …and only one sentence cut in two: when the part read first (the right column) already ends an utterance (。？♥~ or a
    // closing bracket), the next column is a new utterance in the same balloon and keeps its own part.
    const ended = (i: number, j: number) => {
      const first = regions[k]![i]!.box[0] + regions[k]![i]!.box[2] > regions[k]![j]!.box[0] + regions[k]![j]!.box[2] ? i : j;
      return /[。？?♥♡~～」』）)]$/.test(read[k]![first]!.trim());
    };
    const utterance = sets(), whole = sets();
    for (const i of texted) for (const j of texted) {
      const a = owner[i]!, b = owner[j]!, p = regions[k]![i]!.box, q = regions[k]![j]!.box;
      if (i >= j || overlap(bubbles[a]!.box, bubbles[b]!.box) <= 0) continue;
      const together = whole.root(a) === whole.root(b), sentence = utterance.root(a) !== utterance.root(b) && !ended(i, j) && aligned(p, q) && !framed(p, q) && connected(p, q, SENTENCE_WALL);
      // …and two rectangular caption boxes that share a frame side are two balloons, however the paper connects
      if (sentence) { utterance.join(a, b); whole.join(a, b); } else if (!together && !(framed(p, q) && boxy(img.data, W, bubbles[a]!.box) && boxy(img.data, W, bubbles[b]!.box)) && connected(p, q, BALLOON_WALL)) whole.join(a, b);
    }
    const balloons = new Map<number, Balloon>();
    bubbles.forEach((d, i) => {
      const g = whole.root(i), balloon = balloons.get(g) ?? balloons.set(g, { members: new Map() }).get(g)!;
      balloon.members.set(i, { box: d.box, owned: [...texts, ...regions[k]!.map((r) => r.box)].filter((t) => bubbleOf(t, bubbles) === d) });
      bubbleBoxes.push(d.box);
    });
    const add = (text: B, src: string, ruby: B[]) => {
      if (!src.trim() || isCredit(src) || (H > 3 * W && inEdgeStrip(text, W))) return;
      const hit = bubbleOf(text, bubbles), own = hit ? bubbles.indexOf(hit) : -1, bi = own >= 0 ? utterance.root(own) : -1, bad = garbled.has(text.join());
      if (bi >= 0 && byBubble[bi]) {
        const p = byBubble[bi];
        // the same lines found as both text_bubble and text_free must not be translated twice
        const dup = overlap(p.text, text) >= 0.6 * Math.min(area(p.text), area(text)); // never by text: a bubble may repeat a line
        if (!dup) p.src += "\n" + src;
        else if (src.length > p.src.length) p.src = src;
        p.text = union(p.text, text);
        p.layout = union(p.layout, layoutOf(bubbles[own]!.box));
        p.members!.add(own);
        p.ruby.push(...ruby);
        p.garbled &&= bad;
        return;
      }
      const b = own >= 0 ? bubbles[own]!.box : null;
      const layout: B = b ? layoutOf(b) : text;
      // provisional kind; the translator labels the real one
      const p: Part = { id: nextId++, kind: b ? "speech" : "narration", src, text, layout, free: !b, ruby: [...ruby], caption: b ? boxy(img.data, W, b) : false, garbled: bad, ...(own >= 0 && { balloon: balloons.get(whole.root(own)), members: new Set([own]) }) };
      parts.push(p);
      if (bi >= 0) byBubble[bi] = p;
    };
    // Vertical lettering is manga: bands of boxes with overlapping heights (a row of panels or bubbles) read top to
    // bottom, each band right to left. Sorting every tall box by x alone put the bubbles of a page's lower rows ahead
    // of its upper ones. Everything else reads top to bottom, left to right.
    const tall = (b: B) => b[3] - b[1] >= 1.6 * (b[2] - b[0]);
    const order = regions[k]!.map((d, i) => [d, i] as const); // already sorted by top edge
    if (cjk(final) && order.filter(([d]) => tall(d.box)).length * 2 > order.length) {
      const bands: (typeof order)[] = [];
      for (const r of order) {
        const band = bands.at(-1);
        if (band && r[0].box[1] < Math.max(...band.map(([d]) => d.box[3])) - 0.25 * (r[0].box[3] - r[0].box[1])) band.push(r); else bands.push([r]);
      }
      order.splice(0, order.length, ...bands.flatMap((band) => band.sort((a, b) => b[0].box[0] - a[0].box[0])));
    }
    order.forEach(([d, i]) => add(d.box, read[k]![i]!, rubyOf.get(d.box.join()) ?? []));
    // overlapping boxes for one block get read twice, not always identically: same block = boxes touch and either
    // ≥60% of the smaller is covered or ≥70% of the shorter reading's words appear in the longer; keep the longer
    const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const sameBlock = (x: Part, a: Part) => {
      if (!x.free && !a.free) return false; // already grouped by bubble: separate bubbles remain separate IDs
      if (overlap(x.text, a.text) <= 0) return false;
      if (overlap(x.text, a.text) >= 0.6 * Math.min(area(x.text), area(a.text))) return true;
      const [short, long] = x.src.length < a.src.length ? [x, a] : [a, x];
      const longWords: Record<string, true> = {};
      for (const w of words(long.src)) longWords[w] = true;
      const sw = words(short.src);
      return sw.length > 0 && sw.filter((w) => longWords[w]).length >= 0.7 * sw.length;
    };
    for (let i = parts.length - 1; i >= 0; i--) {
      const a = parts[i]!, b = parts.find((x) => x !== a && sameBlock(x, a));
      if (!b) continue;
      if (a.src.length > b.src.length) { b.src = a.src; b.kind = a.kind; }
      b.text = union(b.text, a.text); b.layout = union(b.layout, a.layout); b.ruby.push(...a.ruby); b.garbled &&= a.garbled;
      parts.splice(i, 1);
    }
    // Scribble (a drawn sound effect in a bubble, read as a few unrelated letters) is no text: left out of the request, never erased, so its
    // lettering stays as drawn. The translator would otherwise be told a bubble is always dialogue and invent a line for it.
    for (let i = parts.length - 1; i >= 0; i--) if (parts[i]!.garbled) parts.splice(i, 1);
    // free text: grow over the rest of its block (a box covering one line of two left the other untouched). Growth past
    // 4× the area swallowed a whole credits list or recruiting block under one title line: keep the box then. A vertical
    // CJK column's box already spans the whole column, and growing by rows (horizontal lines) walked it up over the
    // artwork (a free column beside a blurred figure grew from 277 to 552 px and the figure's face was erased with it).
    const before = new Map(parts.map((p) => [p, p.text]));
    for (const p of parts.filter((p) => p.free && !(cjk(final) && tall(p.text)))) {
      const g = growBlock(img.data, W, H, toBox(p.text), ignore);
      if ((g.x2 - g.x1) * (g.y2 - g.y1) > 4 * (p.text[2] - p.text[0]) * (p.text[3] - p.text[1])) continue;
      // …nor over another text box: the detector already boxed that line, and the two boxes then nested on a paragraph page
      if (parts.some((q) => q !== p && overlap([g.x1, g.y1, g.x2, g.y2], before.get(q)!) > 0.25 * area(before.get(q)!))) continue;
      p.text = p.layout = [g.x1, g.y1, g.x2, g.y2];
    }
    if (!cjk(final)) parts.sort((a, b) => a.text[1] - b.text[1]);
    for (const p of parts) if (p.free) p.caption = ringStats(img.data, W, H, toBox(p.text), ignore).flat >= 0.85;
    for (const [i, p] of parts.entries()) {
      const q = parts[i - 1];
      if (!q || !q.free || !p.free) continue;
      const lineH = Math.min(q.text[3] - q.text[1], p.text[3] - p.text[1]);
      const xOverlap = Math.min(q.text[2], p.text[2]) - Math.max(q.text[0], p.text[0]);
      // …and on one surface: two boxed narration captions stacked on a black page were merged and the white boxes
      // were painted black under the joined English
      p.continues = p.text[1] - q.text[3] < lineH && xOverlap > 0.3 * Math.min(q.text[2] - q.text[0], p.text[2] - p.text[0])
        && ringStats(img.data, W, H, toBox(union(q.text, p.text)), ignore).flat >= 0.85;
    }
    all.push(...parts);
  }
  // one translate call for the whole window: chunks were translated one call each, ~2 s apiece, strictly in series
  const parts = all;
  let later: Promise<Record<number, string | null>> = Promise.resolve({});
  return {
    lang: final,
    sources: parts.map((p) => p.src),
    regions: regions.flatMap((rs, k) => rs.map((d, i) => ({ box: toBox(d.box), src: read[k]![i]! }))),
    patches: () => later,
    translate: async (ctx) => {
      // translate; merges only along an unbroken "continues" chain (the translator once joined blocks on opposite
      // sides of an art panel). A defective reply is retried once; after that every valid item is kept and a defective
      // one stays untranslated (omitted, unusable en) or independent (invalid same_as), never failing the whole window.
      let redo: string[] = [];
      const run = runsOf(parts);
      for (let attempt = 0; parts.length && attempt < 2; attempt++) {
        const tl = await translate(env, parts, ctx, redo);
        const byId: Record<number, TlItem> = {};
        const issues: string[] = [];
        for (const t of tl.items) {
          if (typeof t?.en !== "string" || byId[t.id]) issues.push(`${byId[t?.id] ? "duplicate" : "unusable"} #${t?.id}`);
          else byId[t.id] = t;
        }
        const merges: [Part, Part][] = [];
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
        if (issues.length) {
          if (attempt === 0) { env.log(`translation reply defective (${issues.join(", ")}), retranslating`); redo = issues; continue; }
          env.log(`translation reply still defective (${issues.join(", ")}): keeping the valid items`);
        }
        if (!Object.keys(byId).length) throw new Error("Translation returned no usable items");
        const junk = new Set<Part>();
        for (const p of parts) {
          const t = byId[p.id], kind = t?.kind ?? p.kind;
          p.kind = kind === "sfx" ? "shout" : kind;
          const roman = !!t && romanized(p.src, t.en);
          p.en = blank(kind, p.free) || roman ? "" : cutOffDash(p.src, t?.en ?? "");
          if (roman || (blank(kind, p.free) && !(kind === "noise" && CJK.test(p.src)))) junk.add(p);
        }
        // a run is one sentence over several boxes: a member still empty takes the second half of the member above, so no box keeps its Japanese
        const merged = new Set(merges.map(([, p]) => p));
        for (const p of parts) {
          const q = parts.slice(0, parts.indexOf(p)).findLast((x) => run[x.id] === run[p.id]), words = q?.en?.trim().split(/\s+/) ?? [];
          if (!q || run[p.id] == null || p.en?.trim() || words.length < 2 || junk.has(p) || merged.has(p) || merged.has(q)) continue;
          let cut = 1, best = Infinity, at = 0;
          for (const [k, w] of words.slice(0, -1).entries()) { at += w.length + 1; const off = Math.abs(at - words.join(" ").length / 2); if (off < best) { best = off; cut = k + 1; } }
          q.en = words.slice(0, cut).join(" "); p.en = words.slice(cut).join(" ");
        }
        for (const [key, value] of Object.entries(tl.glossary_add)) if (!isPinned(ctx.pinned, key) && (Object.hasOwn(ctx.glossary, key) || attested(key, ctx.previous, parts))) ctx.glossary[key] = value; // a term the user fixed or deleted is theirs (glossary.ts)
        // reverse order: in a chain C→B→A, C joins B before B joins A, so A's union ends up covering all three
        for (const [target, p] of merges.reverse()) { target.text = union(target.text, p.text); target.layout = union(target.layout, p.layout); target.ruby.push(...p.ruby); p.en = ""; }
        break;
      }

      // free text that is already English (a game UI line) stays as drawn; a bubble is always redrawn, so a laugh the
      // translator echoes ("JUJU ♥") isn't left untranslated
      const todo = parts.filter((p) => p.en?.trim() && (!p.free || p.en.trim().toLowerCase() !== p.src.replace(/\s+/g, " ").trim().toLowerCase()));
      // One unit per balloon (its translated parts together, in reading order: one erase, one block of lettering) and per free part. A
      // balloon the erase cannot flood as one room (a lobe with no validated interior, or glyphs left to rebuild as art: that is inpainted with the lobes beside it, which
      // then smear) is erased and lettered one utterance at a time.
      const painted: Mask[] = [], cleaner = makeCleaner(img, { bubbles: bubbleBoxes.map(toBox), ignore, net: env.inpaint, log: env.log, trace: painted });
      const jobOf = (ps: Part[]): Job => {
        const balloon = ps[0]!.balloon, members = balloon && [...new Set(ps.flatMap((p) => [...p.members!]))].map((i) => balloon.members.get(i)!);
        return { text: toBox(ps.map((p) => p.text).reduce(union)), free: !balloon, ruby: ps.flatMap((p) => p.ruby).map(toBox), ...(members && { bubble: toBox(members.map((m) => m.box).reduce(union)), columns: members.flatMap((m) => m.owned).map(toBox) }) };
      };
      const groups: Part[][] = [], plans: Plan[] = [];
      for (const ps of Map.groupBy(todo, (p) => p.balloon ?? p).values()) {
        const plan = cleaner.plan(jobOf(ps));
        for (const sub of ps.length > 1 && (!plan.out.interior || plan.art) ? ps.map((p) => [p]) : [ps]) { groups.push(sub); plans.push(sub === ps ? plan : cleaner.plan(jobOf(sub))); }
      }
      cleaner.paint(plans);
      const cleaned = plans.map((p) => p.out), finished = cleaner.finish(plans);
      env.trace?.push(...painted);
      // A job the cleaner rejected keeps its original lettering and gets no unit; `finished` still indexes every job.
      const kept = groups.flatMap((_, i) => cleaned[i]!.rejected ? [] : [i]), cs = kept.map((i) => cleaned[i]!);
      const units: Unit[] = [], lettering: { said: string[]; seeds: [number, number][]; boxes: B[][]; bubble: boolean; rtl: boolean }[] = [];
      for (const [k, i] of kept.entries()) {
        const ps = groups[i]!, p = ps[0]!, c = cs[k]!, chatKind = p.kind === "chat";
        if (chatKind) p.en = p.en!.replace(/\s+(?=[^\s:\n]{1,24}:\s)/g, "\n");
        const lines = p.en!.split("\n");
        // left-aligned message layout only for text that is actually "name: message" lines; the translator sometimes calls
        // an ordinary bubble "chat" (seen: a gasp in a speech bubble rendered left-aligned and overflowing)
        const chat = ps.length === 1 && (chatKind ? lines.length >= 2 : lines.length >= 3) && lines.filter((l) => /^[^:]{1,24}:/.test(l)).length * 2 >= lines.length;
        const said = ps.map((q) => (chat ? q.en! : q.en!.replace(/\s*\n\s*/g, " ")));
        const layout = ps.map((q) => q.layout).reduce(union);
        // Validated caption containers bound the lettering; only unbounded erased art may grow.
        const a = p.free && c.area ? c.area : p.free && c.erased && !chat
          ? toBox([Math.max(0, layout[0] - (layout[2] - layout[0]) * 0.08), Math.max(0, layout[1] - (layout[3] - layout[1]) * 0.35), Math.min(W, layout[2] + (layout[2] - layout[0]) * 0.08), Math.min(H, layout[3] + (layout[3] - layout[1]) * 0.35)])
          : p.free ? c.box : toBox(layout);
        // the patch covers whatever was painted, which can poke past the text box
        const interior = c.interior && { y0: c.interior.y0, step: c.interior.step, spans: c.interior.spans, ...(c.interior.shape && { shape: true as const }) };
        units.push({ box: c.box, area: a, bg: c.bg, fg: c.fg, patch: c.erased ? "pending" : undefined, en: said.join(" "), src: ps.map((q) => q.src).join("\n"), text: toBox(ps.map((q) => q.text).reduce(union)), kind: p.kind, chat, glyphH: c.glyphH, interior, stroke: c.stroke, style: c.style });
        lettering.push({ said, seeds: ps.map((q): [number, number] => [(q.text[0] + q.text[2]) / 2, (q.text[1] + q.text[3]) / 2]), boxes: ps.map((q) => [...(q.members ?? [])].map((m) => q.balloon!.members.get(m)!.box)), bubble: !p.free && !chat, rtl: /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(p.src) });
      }
      // The flood of one balloon can run through a neck into its neighbour's box: rooms that share pixels are cut apart between the
      // units' lettering. Then each balloon says how it may be lettered: a peanut (lobes) one part per lobe; one of several utterances without
      // lobes may be one block or one part per utterance (`rooms`, which `content.ts` keeps where they letter bigger).
      const rooms = apart(units.map((u) => u.interior), lettering.map((l) => [l.seeds.reduce((s, v) => s + v[0], 0) / l.seeds.length, l.seeds.reduce((s, v) => s + v[1], 0) / l.seeds.length]));
      for (const [k, u] of units.entries()) {
        const room = rooms[k], { said, seeds, boxes, bubble, rtl } = lettering[k]!;
        if (!room) continue;
        u.interior = room;
        // a peanut's lobes come from the cleaner's uncut interior: they give up what `apart` gave the neighbours, too
        const others = rooms.flatMap((r, j) => (r && j !== k ? [r] : [])), lobes = cs[k]!.interior?.lobes?.map((l) => without(l, others));
        const parts = bubble ? balloonParts({ ...room, lobes }, said, rtl) : undefined;
        if (parts) { u.parts = parts; if (parts.length !== said.length) u.spread = true; }
        else if (bubble && said.length > 1) u.rooms = partition(boxes.map((bs) => within(room, bs)), seeds).map((r, n) => ({ en: said[n]!, room: r }));
      }
      // Patches of neighbouring units overlap, so a patch cut before its neighbour was erased would bring the neighbour's
      // original glyphs back on top. Units whose box touches a pending one wait for the inpainting too; the rest are cut now.
      const cut = async (u: Unit) => `data:image/png;base64,${await env.patch(img, u.box, painted)}`;
      const touches = (a: Box, b: Box) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
      const waiting = units.flatMap((u, i) => (u.patch && (cs[i]!.pending || units.some((o, j) => cs[j]!.pending && j !== i && touches(u.box, o.box))) ? [i] : []));
      for (const i of waiting) { units[i]!.pending = true; units[i]!.patch = undefined; }
      for (const u of units) if (u.patch) u.patch = await cut(u);
      later = finished.then(async (ok) => {
        const out: Record<number, string | null> = {};
        for (const i of waiting) out[i] = ok[kept[i]!] ? await cut(units[i]!).catch(() => null) : null;
        return out;
      });
      return units;
    },
  };
}
