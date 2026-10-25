// Image → translated text units. Environment-agnostic: runs in the extension background page and under Bun.
// detect (on-device model) → drop watermarks → read crops with on-device OCR → translate and label with the chosen
// provider (rolling context; drops credits, watermarks, sound effects and OCR noise) → colors + cleaned patches.
import { gutterRows, planCuts } from "./strip";
import { clean, type Interior } from "./clean";
import { growBlock, ringStats, type Box, type Mask, type Rgb } from "./pixels";
import type { Inpainter } from "./inpaint";
import type { LetterStyle } from "./style";
import { complete } from "./providers";
import type { Settings } from "./settings";
import type { Lang, OcrResult } from "./ocr";

export type Img = { data: Uint8ClampedArray | Uint8Array; width: number; height: number };
/** Story so far for the translator: original-language lines of earlier pages (available as soon as they are read, so
 * pages translate in parallel) and the series glossary. */
export type Context = { previous: string[]; glossary: Record<string, string>; lang?: Lang };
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
export type Unit = { box: Box; area: Box; bg: Rgb; fg: Rgb; patch?: string; pending?: boolean; en: string; src: string; kind: string; chat: boolean; interior?: Interior; glyphH?: number; stroke?: boolean; style?: LetterStyle };
export type DetectFn = (chw: Float32Array, w: number, h: number) => Promise<{ labels: ArrayLike<number | bigint>; boxes: ArrayLike<number>; scores: ArrayLike<number> }>;
export interface Env {
  detect: DetectFn;
  /** Language of the previous pages of this series: used when a page has nothing readable to tell from */
  lang?: Lang;
  /** `text`: the crop's text (lines joined with \n); `"auto"` instead returns the language of its text ("" when unreadable),
   * optionally followed by `\n` and the text as that language reads it (what `ocr(img, lang)` would return). `ruby`:
   * furigana columns beside it, in crop pixels. The image's pixels may be transferred away */
  ocr(img: Img, lang: Lang | "auto"): Promise<OcrResult>;
  /** base64 lossless PNG (no data: prefix), opaque only where the cleaning painted */
  patch(img: Img, box: Box, masks: Mask[]): Promise<string>;
  /** AOT inpainting for text over art; absent: such text gets a solid box */
  inpaint?: Inpainter;
  /** diagnostics: receives every mask the cleaning paints */
  trace?: Mask[];
  settings: Settings;
  log(msg: string): void;
}

type B = [number, number, number, number];
type Det = { box: B; cls: number; score: number }; // cls 0 bubble, 1 text_bubble, 2 text_free
/** `ruby`: furigana boxes (page px) beside the part's lettering, erased with it. */
type Part = { id: number; kind: string; src: string; text: B; layout: B; free: boolean; ruby: B[]; en?: string; continues?: boolean };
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

async function translate(env: Env, parts: Part[], ctx: Context): Promise<{ items: TlItem[]; glossary_add: Record<string, string> }> {
  const system = `You translate manga and webtoon text (Korean, Japanese, Chinese including simplified/traditional, or Spanish) into natural, concise English, like a good scanlation.
- Sentence case, never ALL CAPS. Preserve names and address terms, including unnie/eonni, hyung/hyeong, noona/nuna, oppa, sunbae, senpai and honorific suffixes (-ssi, -san, -kun, -chan, -sama). Never replace an uncertain address term with a guessed name, referent or exclamation. Keep its source spelling when the story does not establish a referent; genuine exclamations still translate normally.
- Japanese manga/book dialogue: preserve each speaker's register (rough, teasing, hesitant, formal) consistently. Sentence-final particles express attitude, not extra literal words; avoid stiff literal syntax and invented subjects. Translate meaningful onomatopoeia spoken inside bubbles naturally; drawn sound effects outside bubbles remain sfx. Read vertical columns top-to-bottom, right-to-left (OCR has already ordered them).
- Chinese names normally use pinyin, surname first, unless the glossary or a Japanese work's established names indicate otherwise. Chinese book scanlations may retain Japanese names/honorifics: preserve that setting, not an invented Chinese relocation. Do not invent explanatory translation notes or missing story details.
- Chat messages: one message per line (separate lines with \n). Keep usernames, @handles and emotes unchanged; translate only the message.
- Never add chat usernames, handles, groups, sites, or credits to the glossary.
- Narration must be especially concise so it fits the original line.
- Keep it short enough to fit the original space.
- Moans, gasps and other interjections, in any language (아, 앗, 아앙, 하앙, 흐읏, 헉, 크윽, あっ, んっ, はぁ, ¡HAAANG!, ¡HNNG!…), become English interjections (Ah, Ahn, Hah, Ngh, Gasp, Ugh…), never words and never romanized syllables ("Yah-hae Aeng", "Haing", "Ovulhign" are wrong); keep ♥ and ~. Only meaningless sounds are gasps: short names and address terms are not exclamations just because they have a few syllables or punctuation. Real words stay words: 아니 is "No", 네/응 "Yes/Yeah", 비다 "It's raining".
- Laughs and giggles in any language (JUJU, JAJA, JEJE, JIJI, ㅋㅋ, ㅎㅎ, ふふ, ははは, ひひ) become English ("JUJU ♥" → "Hehe ♥", "JAJA" → "Haha", ㅋㅋ → "Heh heh"), never the original letters, and inside a bubble they are speech, never noise; keep ♥ and ~.
- Output English, romanizing Korean and Japanese names of people and places when their reading is supported by the source or glossary (김민수 → Kim Min-su, 田中 → Tanaka; Japanese family name first). If a name's reading is uncertain, preserve its original source lettering rather than inventing a spelling. A word is a name only if the glossary or the story uses it as one; never turn an ordinary word into a name. Do not treat an OCR-corrupted name as an ordinary phrase or silently assign a plausible different name.
- Korean and Japanese often omit the subject: for the speaker's own feelings, thoughts and reactions it is "I" (살아 있길 잘했어 → "Glad I'm alive"), not "you".
- Don't guess a gender: Korean, Japanese and Spanish often leave it out. Use he/she only when the glossary, the context or the text itself (Spanish endings like cansada/cansado) gives it; otherwise rephrase without a pronoun.
- "src" comes from OCR and may hold misread characters or stray symbols (^, •, V): read it charitably.
- Label every item's "kind": speech|thought|shout|whisper|narration|sign|chat|sfx|credit|watermark|noise.
  Text "where":"bubble" is dialogue (speech/thought/shout/whisper), even a lone sound like 아! or 쿵.
  sfx: a sound effect drawn in the art outside bubbles. credit: scanlation group credits, recruiting, donation or
  site ads, series promos. watermark: a site name or URL stamped on the page. noise: OCR garbage with no meaning (a laugh such as JUJU, JAJA or ㅋㅋ is dialogue, never noise).
  sfx, credit, watermark and noise get "en": "".
- Items marked "continues": true sit directly below the previous item, as the next line(s) of the same text block. If such an item continues the previous item's sentence, put the whole translation on the first id and give the continuing items "en": "" and "same_as": <that first id>. Never use same_as on an item without "continues": true (it is somewhere else on the page).
Input JSON: {"glossary":{...},"previous":["<original OCR of earlier pages, context only>"],"items":[{"id","where","src","continues"?}]}
Output JSON only: {"items":[{"id":1,"kind":"speech","en":"...","same_as":null}],"glossary_add":{"<name as written in source>":"<English spelling; gender; how others address them>"}}`;
  const user = JSON.stringify({ glossary: ctx.glossary, previous: ctx.previous.slice(-40), items: parts.map(({ id, free, src, continues }) => ({ id, where: free ? "free" : "bubble", src, ...(continues ? { continues } : {}) })) });
  // the provider layer (hedging, retries, fallback) lives in providers.ts; an unusable reply is retried like a network error
  const out = await complete(env.settings, system, user, json, env.log);
  return { items: (out.items ?? []) as TlItem[], glossary_add: (out.glossary_add ?? {}) as Record<string, string> };
}

/**
 * Detect and read the text of one image (no story context needed, so callers run this ahead for the next images and
 * windows). `translate` then translates it with `ctx`: pages don't wait for each other's translations, because the
 * context is original text, not English. The translator's new glossary entries are added to `ctx.glossary`.
 */
export async function analyzeImage(env: Env, img: Img): Promise<Analysis> {
  const W = img.width, H = img.height;
  const cuts = planCuts(gutterRows(img.data, W, H), H);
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
  const crop = (d: Det): [Img, number, number] => {
    const x1 = Math.max(0, Math.round(d.box[0]) - 6), y1 = Math.max(0, Math.round(d.box[1]) - 6);
    const x2 = Math.min(W, Math.round(d.box[2]) + 6), y2 = Math.min(H, Math.round(d.box[3]) + 6), w = x2 - x1, h = y2 - y1;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) data.set(img.data.subarray(((y1 + y) * W + x1) * 4, ((y1 + y) * W + x2) * 4), y * w * 4);
    return [{ data, width: w, height: h }, x1, y1];
  };
  // furigana of each region's latest reading, by its box (a re-read region may change its box: the key follows the box read)
  const rubyOf = new Map<string, B[]>();
  const ocr = async (d: Det, lang: Lang | "auto") => {
    const [crop1, ox, oy] = crop(d);
    const r = await env.ocr(crop1, lang).catch((e) => { env.log(`ocr failed: ${e}`); throw e; });
    rubyOf.set(d.box.join(), r.ruby.map((b): B => [b.x1 + ox, b.y1 + oy, b.x2 + ox, b.y2 + oy]));
    return r.text;
  };
  // a big region whose own language is the page's was read by its probe: it isn't read again
  const probed = new Map<Det, string>();
  const readAll = (lang: Lang) => Promise.all(regions.map((rs) => Promise.all(rs.map((d) => probed.get(d) ?? ocr(d, lang)))));
  const hangul = (s: string) => (s.match(/\p{Script=Hangul}/gu) ?? []).length;
  const latinLooking = (s: string, min: number) => {
    const letters = s.match(/\p{L}/gu) ?? [];
    return letters.length >= min && hangul(s) < letters.length * 0.3;
  };
  const big = regions.flat().sort((a, b) => area(b.box) - area(a.box)).slice(0, 3);
  const votes: Partial<Record<Lang, number>> = {};
  const probes = (await Promise.all(big.map((d) => ocr(d, "auto")))).map((v) => v.split("\n"));
  for (const [i, [l]] of probes.entries())
    if (LANGS.includes(l!)) votes[l as Lang] = (votes[l as Lang] ?? 0) + area(big[i]!.box);
  let lang = (Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0] ?? env.lang) as Lang | undefined;
  for (const [i, [l, ...text]] of probes.entries()) if (l === lang && text.length) probed.set(big[i]!, text.join("\n"));
  let read = await readAll(lang ?? "korean");
  if (!lang && latinLooking(read.flat().join(""), 1)) { lang = "latin"; read = await readAll("latin"); }
  const final: Lang = lang ?? "korean";
  // a text box in a bubble that reads as fragments ("V / É -ESP E" for "¡E-ESPERA...!": the box covered half the
  // lettering), or Korean of one or two syllables ("…아니" read as "아"), is read again as the whole bubble interior,
  // kept if that finds more letters. Korean words are too short for the fragment test.
  const letters = (s: string) => (s.match(/\p{L}/gu) ?? []).length;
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
  const all: Part[] = [];
  for (let k = 0; k < chunks.length; k++) {
    const bubbles = dets[k]!.filter((d) => d.cls === 0);
    // parts: lines inside one bubble become one part; free text stays per line (the translator may merge via same_as)
    const parts: Part[] = [];
    const byBubble: Record<number, Part> = {};
    const add = (text: B, src: string, ruby: B[]) => {
      if (!src.trim() || isCredit(src) || (H > 3 * W && inEdgeStrip(text, W))) return;
      const hit = bubbleOf(text, bubbles), bi = hit ? bubbles.indexOf(hit) : -1;
      if (bi >= 0 && byBubble[bi]) {
        const p = byBubble[bi];
        // the same lines found as both text_bubble and text_free must not be translated twice
        const dup = overlap(p.text, text) >= 0.6 * Math.min(area(p.text), area(text)); // never by text: a bubble may repeat a line
        if (!dup) p.src += "\n" + src;
        else if (src.length > p.src.length) p.src = src;
        p.text = union(p.text, text);
        p.ruby.push(...ruby);
        return;
      }
      const b = bi >= 0 ? bubbles[bi]!.box : null;
      const layout: B = b ? [b[0] + (b[2] - b[0]) * 0.12, b[1] + (b[3] - b[1]) * 0.12, b[2] - (b[2] - b[0]) * 0.12, b[3] - (b[3] - b[1]) * 0.12] : text;
      // provisional kind; the translator labels the real one
      const p: Part = { id: nextId++, kind: b ? "speech" : "narration", src, text, layout, free: !b, ruby: [...ruby] };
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
      b.text = union(b.text, a.text); b.layout = union(b.layout, a.layout); b.ruby.push(...a.ruby);
      parts.splice(i, 1);
    }
    // free text: grow over the rest of its block (a box covering one line of two left the other untouched). Growth past
    // 4× the area swallowed a whole credits list or recruiting block under one title line: keep the box then. A vertical
    // CJK column's box already spans the whole column, and growing by rows (horizontal lines) walked it up over the
    // artwork (a free column beside a blurred figure grew from 277 to 552 px and the figure's face was erased with it).
    for (const p of parts.filter((p) => p.free && !(cjk(final) && tall(p.text)))) {
      const g = growBlock(img.data, W, H, toBox(p.text), ignore);
      if ((g.x2 - g.x1) * (g.y2 - g.y1) > 4 * (p.text[2] - p.text[0]) * (p.text[3] - p.text[1])) continue;
      p.text = p.layout = [g.x1, g.y1, g.x2, g.y2];
    }
    if (!cjk(final)) parts.sort((a, b) => a.text[1] - b.text[1]);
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
      for (let attempt = 0; parts.length && attempt < 2; attempt++) {
        const tl = await translate(env, parts, ctx);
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
          const to = t.same_as;
          if (to == null) continue;
          const target = to !== p.id ? parts.find((x) => x.id === to) : undefined;
          const ti = target ? parts.indexOf(target) : -1;
          if (target && ti < pi && parts.slice(ti + 1, pi + 1).every((x) => x.continues)) merges.push([target, p]);
          // A repeated phrase elsewhere is still a separate visible bubble, not a continuation.
          else if (target && !p.free && !target.free && p.src === target.src && byId[target.id]?.en.trim()) t.en ||= byId[target.id]!.en;
          else issues.push(`same_as #${p.id}->#${to}`);
        }
        if (issues.length) {
          if (attempt === 0) { env.log(`translation reply defective (${issues.join(", ")}), retranslating`); continue; }
          env.log(`translation reply still defective (${issues.join(", ")}): keeping the valid items`);
        }
        if (!Object.keys(byId).length) throw new Error("Translation returned no usable items");
        for (const p of parts) {
          const t = byId[p.id], kind = t?.kind ?? p.kind;
          // bubbles hold dialogue even when the text is a lone sound ("아!", "아흣♥")
          const junk = kind === "credit" || kind === "watermark" || kind === "noise" || (kind === "sfx" && p.free);
          p.kind = kind === "sfx" ? "shout" : kind;
          p.en = junk ? "" : (t?.en ?? "");
        }
        const story = parts.filter((p) => p.kind !== "chat").map((p) => p.src).join("\n");
        for (const [key, value] of Object.entries(tl.glossary_add))
          if (!/^@|^[\p{Lu}\d_.-]{3,}$/u.test(key) || story.includes(key)) ctx.glossary[key] = value;
        // reverse order: in a chain C→B→A, C joins B before B joins A, so A's union ends up covering all three
        for (const [target, p] of merges.reverse()) { target.text = union(target.text, p.text); target.layout = union(target.layout, p.layout); target.ruby.push(...p.ruby); p.en = ""; }
        break;
      }

      // free text that is already English (a game UI line) stays as drawn; a bubble is always redrawn, so a laugh the
      // translator echoes ("JUJU ♥") isn't left untranslated
      const todo = parts.filter((p) => p.en?.trim() && (!p.free || p.en.trim().toLowerCase() !== p.src.replace(/\s+/g, " ").trim().toLowerCase()));
      const painted: Mask[] = [];
      const { cleaned, finished } = await clean(img, todo.map((p) => ({ text: toBox(p.text), free: p.free, ruby: p.ruby.map(toBox) })), {
        bubbles: dets.flat().filter((d) => d.cls === 0).map((d) => toBox(d.box)), texts: texts.map(toBox), ignore, net: env.inpaint, log: env.log, trace: painted,
      });
      env.trace?.push(...painted);
      // A job the cleaner rejected keeps its original lettering and gets no unit; `finished` still indexes every job.
      const kept = todo.flatMap((_, i) => cleaned[i]!.rejected ? [] : [i]), cs = kept.map((i) => cleaned[i]!);
      const units: Unit[] = [];
      for (const [k, i] of kept.entries()) {
        const p = todo[i]!, c = cs[k]!, chatKind = p.kind === "chat";
        if (chatKind) p.en = p.en!.replace(/\s+(?=[^\s:\n]{1,24}:\s)/g, "\n");
        const en = p.en!, lines = en.split("\n");
        // left-aligned message layout only for text that is actually "name: message" lines; the translator sometimes calls
        // an ordinary bubble "chat" (seen: a gasp in a speech bubble rendered left-aligned and overflowing)
        const chat = (chatKind ? lines.length >= 2 : lines.length >= 3) && lines.filter((l) => /^[^:]{1,24}:/.test(l)).length * 2 >= lines.length;
        // Validated caption containers bound the lettering; only unbounded erased art may grow.
        const a = p.free && c.area ? c.area : p.free && c.erased && !chat
          ? toBox([Math.max(0, p.layout[0] - (p.layout[2] - p.layout[0]) * 0.08), Math.max(0, p.layout[1] - (p.layout[3] - p.layout[1]) * 0.35), Math.min(W, p.layout[2] + (p.layout[2] - p.layout[0]) * 0.08), Math.min(H, p.layout[3] + (p.layout[3] - p.layout[1]) * 0.35)])
          : p.free ? c.box : toBox(p.layout);
        // the patch covers whatever was painted, which can poke past the text box
        units.push({ box: c.box, area: a, bg: c.bg, fg: c.fg, patch: c.erased ? "pending" : undefined, en: chat ? en : en.replace(/\s*\n\s*/g, " "), src: p.src, kind: p.kind, chat, glyphH: c.glyphH, interior: c.interior, stroke: c.stroke, style: c.style });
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
