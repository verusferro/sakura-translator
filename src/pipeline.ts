// Image → translated text units. Environment-agnostic: runs in the extension background page and under Bun.
// detect (on-device model) → drop watermarks → read crops with on-device OCR → translate and label with the chosen
// provider (rolling context; drops credits, watermarks, sound effects and OCR noise) → colors + cleaned patches.
import { gutterRows, planCuts } from "./strip";
import { cleaner, type Cleaned, type Interior, type Plan } from "./clean";
import { growBlock, ringStats, type Box, type Mask, type Rgb } from "./pixels";
import type { Inpainter } from "./inpaint";
import type { LetterStyle } from "./style";
import { complete } from "./providers";
import type { Settings } from "./settings";
import type { Lang } from "./ocr";

export type Img = { data: Uint8ClampedArray | Uint8Array; width: number; height: number };
/** Story so far for the translator: original-language lines of earlier pages (available as soon as they are read, so
 * pages translate in parallel) and the series glossary. */
export type Context = { previous: string[]; glossary: Record<string, string>; lang?: Lang };
/** Progress of `Analysis.translate`: `plan` once, before the first reply text is lettered, with every candidate unit as the
 * page will let it be (no English yet: `en` is empty, `patch` unset), for sizing; then `units` for each group of units
 * as their English is ready (each is also in the final list, in page order). A unit's `patch`/`pending` here are
 * provisional: the final list is authoritative. */
export type Progress = { plan(units: Unit[]): void; units(units: Unit[]): void };
/** A detected and read image: its original text, and the step that translates it and builds the overlay units.
 * `regions` are the detector's text boxes (image px) with what OCR read in each, before merging into parts. */
export type Analysis = {
  lang: Lang; sources: string[]; regions: { box: Box; src: string }[];
  /** the units, cleaned except those marked `pending` (text over art, still being inpainted); `on` sees them as the translation streams in */
  translate(ctx: Context, on?: Progress): Promise<Unit[]>;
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
export type Unit = { id?: number; box: Box; area: Box; bg: Rgb; fg: Rgb; patch?: string; pending?: boolean; en: string; src: string; kind: string; chat: boolean; interior?: Interior; glyphH?: number; stroke?: boolean; style?: LetterStyle };
export type DetectFn = (chw: Float32Array, w: number, h: number) => Promise<{ labels: ArrayLike<number | bigint>; boxes: ArrayLike<number>; scores: ArrayLike<number> }>;
export interface Env {
  detect: DetectFn;
  /** Language of the previous pages of this series: used when a page has nothing readable to tell from */
  lang?: Lang;
  /** text of a crop (lines joined with \n); `"auto"` instead returns the language of its text ("" when unreadable),
   * optionally followed by `\n` and the text as that language reads it (what `ocr(img, lang)` would return). The
   * image's pixels may be transferred away */
  ocr(img: Img, lang: Lang | "auto"): Promise<string>;
  /** base64 JPEG (no data: prefix) of `box` of `img` */
  jpeg(img: Img, box: Box): Promise<string>;
  /** AOT inpainting for text over art; absent: such text gets a solid box */
  inpaint?: Inpainter;
  /** diagnostics: receives every mask the cleaning paints */
  trace?: Mask[];
  settings: Settings;
  log(msg: string): void;
}

type B = [number, number, number, number];
type Det = { box: B; cls: number; score: number }; // cls 0 bubble, 1 text_bubble, 2 text_free
type Part = { id: number; kind: string; src: string; text: B; layout: B; free: boolean; en?: string; continues?: boolean };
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
export function json(s: string) {
  const t = s.replace(/<br\s*\/?>/gi, "\\n"), start = t.indexOf("{");
  for (let end = t.lastIndexOf("}"); start >= 0 && end > start; end = t.lastIndexOf("}", end - 1)) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch { /* try a shorter prefix */ }
  }
  throw new Error(`no JSON object in: ${s.slice(0, 80)}`);
}
/**
 * The completed objects of the reply's `items` array so far, taken from text that is still arriving: what
 * `json(text).items` holds, one object at a time as its closing brace comes in. Each call scans only the new text; text
 * that does not continue the previous call's (a retried request streams its reply again) starts over.
 */
export function itemScanner() {
  let seen = "", pos = 0, depth = 0, quote = -1, escaped = false, last = "", key = "", item = -1, inItems = false;
  return (text: string): TlItem[] => {
    if (!text.startsWith(seen)) { pos = depth = 0; quote = item = -1; escaped = inItems = false; last = key = ""; }
    seen = text;
    const out: TlItem[] = [];
    for (; pos < text.length; pos++) {
      const c = text[pos]!;
      if (quote >= 0) { // inside a string: only its end matters (and, at depth 1, its text: a key)
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') { if (depth === 1) last = text.slice(quote + 1, pos); quote = -1; }
      } else if (depth === 0) { if (c === "{") depth = 1; }
      else if (c === '"') quote = pos;
      else if (c === ":" && depth === 1) key = last;
      else if (c === "{") { if (++depth === 3 && inItems) item = pos; }
      else if (c === "[") { if (++depth === 2 && key === "items") inItems = true; }
      else if (c === "}") {
        if (depth-- === 3 && inItems && item >= 0) {
          try { out.push(JSON.parse(text.slice(item, pos + 1).replace(/<br\s*\/?>/gi, "\\n"))); } catch { /* the whole reply won't parse either: the retry decides */ }
          item = -1;
        }
      } else if (c === "]" && depth-- === 2) inItems = false;
    }
    return out;
  };
}
const isCredit = (s: string) => /(?:https?:\/\/|www\.|\b[\w-]{3,}\.(?:com|net|org|co|io|me|xyz|gg|to|cc|site|online)\b|discord(?:\.gg)?|patreon|lee(?:lo)? (?:antes|primero) en|read (?:it )?(?:first|earlier|ahead) at|(?:link|enlace).{0,40}(?:navegador|browser)|mejor calidad|best quality|(?:translation|translator|traduc(?:ción|ido|tor)|scanlation|typeset|cleaner|proofread|raw provider)\s*:)/iu.test(s);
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
    const same = kept.find((k) => k.cls === d.cls && (iou(k.box, d.box) > 0.4 || overlap(k.box, d.box) >= (clipPair(k.box, d.box) ? 0.55 : 0.8) * Math.min(area(k.box), area(d.box))));
    if (same) { if (clipPair(same.box, d.box)) same.box = union(same.box, d.box); continue; }
    if (d.cls !== 0 && kept.some((k) => k.cls !== 0 && iou(k.box, d.box) > 0.7)) continue; // same line as both text_bubble and text_free
    kept.push(d);
  }
  return kept;
}

async function translate(env: Env, parts: Part[], ctx: Context, onItem?: (item: TlItem) => void, onStart?: () => void): Promise<{ items: TlItem[]; glossary_add: Record<string, string> }> {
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
  // the provider layer (hedging, retries, fallback) lives in providers.ts; an unusable reply is retried like a network error.
  // `onItem` sees each item as soon as its object is complete; a retried or fallback reply repeats items it already saw.
  let scan = onItem && itemScanner();
  const out = await complete(env.settings, system, user, json, env.log, scan && ((text) => { for (const t of scan!(text)) onItem!(t); }), () => {
    scan = onItem && itemScanner();
    onStart?.();
  });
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
  const crop = (d: Det): Img => {
    const x1 = Math.max(0, Math.round(d.box[0]) - 6), y1 = Math.max(0, Math.round(d.box[1]) - 6);
    const x2 = Math.min(W, Math.round(d.box[2]) + 6), y2 = Math.min(H, Math.round(d.box[3]) + 6), w = x2 - x1, h = y2 - y1;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) data.set(img.data.subarray(((y1 + y) * W + x1) * 4, ((y1 + y) * W + x2) * 4), y * w * 4);
    return { data, width: w, height: h };
  };
  const ocr = (d: Det, lang: Lang | "auto") => env.ocr(crop(d), lang).catch((e) => { env.log(`ocr failed: ${e}`); return ""; });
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
    if (!b || !(final === "latin" ? fragmented(s) : letters(s) <= 2)) return;
    const alt = await ocr({ box: inset(b.box), cls: 1, score: d.score }, final);
    if (letters(alt) > letters(read[k]![i]!)) { read[k]![i] = alt; rs[i] = { ...d, box: inset(b.box) }; }
  })));
  const all: Part[] = [];
  for (let k = 0; k < chunks.length; k++) {
    const bubbles = dets[k]!.filter((d) => d.cls === 0);
    // parts: lines inside one bubble become one part; free text stays per line (the translator may merge via same_as)
    const parts: Part[] = [];
    const byBubble: Record<number, Part> = {};
    const add = (text: B, src: string) => {
      if (!src.trim() || isCredit(src) || (H > 3 * W && inEdgeStrip(text, W))) return;
      const hit = bubbleOf(text, bubbles), bi = hit ? bubbles.indexOf(hit) : -1;
      if (bi >= 0 && byBubble[bi]) {
        const p = byBubble[bi];
        // the same lines found as both text_bubble and text_free must not be translated twice
        const dup = overlap(p.text, text) >= 0.6 * Math.min(area(p.text), area(text)) || p.src.replace(/\s/g, "").includes(src.replace(/\s/g, ""));
        if (!dup) p.src += "\n" + src;
        else if (src.length > p.src.length) p.src = src;
        p.text = union(p.text, text);
        return;
      }
      const b = bi >= 0 ? bubbles[bi]!.box : null;
      const layout: B = b ? [b[0] + (b[2] - b[0]) * 0.12, b[1] + (b[3] - b[1]) * 0.12, b[2] - (b[2] - b[0]) * 0.12, b[3] - (b[3] - b[1]) * 0.12] : text;
      // provisional kind; the translator labels the real one
      const p: Part = { id: nextId++, kind: b ? "speech" : "narration", src, text, layout, free: !b };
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
    order.forEach(([d, i]) => add(d.box, read[k]![i]!));
    // overlapping boxes for one block get read twice, not always identically: same block = boxes touch and either
    // ≥60% of the smaller is covered or ≥70% of the shorter reading's words appear in the longer; keep the longer
    const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const sameBlock = (x: Part, a: Part) => {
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
      b.text = union(b.text, a.text); b.layout = union(b.layout, a.layout);
      parts.splice(i, 1);
    }
    // free text: grow over the rest of its block (a box covering one line of two left the other untouched). Growth past
    // 4× the area swallowed a whole credits list or recruiting block under one title line: keep the box then.
    for (const p of parts.filter((p) => p.free)) {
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
  const touches = (a: Box, b: Box) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
  const cut = async (u: Unit) => `data:image/jpeg;base64,${await env.jpeg(img, u.box)}`;
  const tick = () => new Promise<void>((res) => setTimeout(res));
  return {
    lang: final,
    sources: parts.map((p) => p.src),
    regions: regions.flatMap((rs, k) => rs.map((d, i) => ({ box: toBox(d.box), src: read[k]![i]! }))),
    patches: () => later,
    translate: async (ctx, on) => {
      // Only continuation chains can grow after the initial plan. Preserve their source pixels for re-analysis; ordinary
      // pages reuse the original buffer without another page-sized allocation.
      const source = parts.some((p) => p.continues) ? img.data.slice() : undefined;
      const cleaning = cleaner(img, { bubbles: dets.flat().filter((d) => d.cls === 0).map((d) => toBox(d.box)), texts: texts.map(toBox), ignore, net: env.inpaint, log: env.log, trace: env.trace, source });
      // Every part is analysed before the first paint; a merged block is analysed again on the preserved source.
      const planned = new Map<Part, { key: string; plan: Plan }>();
      const planOf = (p: Part): Plan => {
        const b = toBox(p.text), key = `${b.x1},${b.y1},${b.x2},${b.y2}`, hit = planned.get(p);
        if (hit?.key === key) return hit.plan;
        const plan = cleaning.plan({ text: b, free: p.free });
        planned.set(p, { key, plan });
        return plan;
      };
      // free text on an erased surface may spread a little past the original (English runs longer);
      // on a solid box it stays inside so it never covers art
      const unitOf = (p: Part, c: Cleaned): Unit => {
        const chatKind = p.kind === "chat";
        if (chatKind && p.en) p.en = p.en.replace(/\s+(?=[^\s:\n]{1,24}:\s)/g, "\n");
        const en = p.en ?? "", lines = en.split("\n");
        // left-aligned message layout only for text that is actually "name: message" lines; the translator sometimes calls
        // an ordinary bubble "chat" (seen: a gasp in a speech bubble rendered left-aligned and overflowing)
        const chat = (chatKind ? lines.length >= 2 : lines.length >= 3) && lines.filter((l) => /^[^:]{1,24}:/.test(l)).length * 2 >= lines.length;
        const a = p.free && c.erased && !chat
          ? toBox([Math.max(0, p.layout[0] - (p.layout[2] - p.layout[0]) * 0.08), Math.max(0, p.layout[1] - (p.layout[3] - p.layout[1]) * 0.35), Math.min(W, p.layout[2] + (p.layout[2] - p.layout[0]) * 0.08), Math.min(H, p.layout[3] + (p.layout[3] - p.layout[1]) * 0.35)])
          : p.free ? c.box : toBox(p.layout);
        // the patch covers whatever was painted, which can poke past the text box
        return { id: p.id, box: c.box, area: a, bg: c.bg, fg: c.fg, patch: c.erased ? "pending" : undefined, en: chat ? en : en.replace(/\s*\n\s*/g, " "), src: p.src, kind: p.kind, chat, glyphH: c.glyphH, interior: c.interior, stroke: c.stroke, style: c.style };
      };
      const ready = (async () => {
        await tick(); // the request is on its way before the (synchronous, ~0.2 s a bubble) analysis starts; it yields between parts so arriving text keeps being read
        for (const p of parts) { planOf(p); await tick(); }
        if (parts.length) on?.plan(parts.map((p) => ({ ...unitOf(p, planOf(p).out), patch: undefined })));
      })();
      void ready.catch(() => undefined);

      // A continuation chain is committed together once all its items arrive. Retries keep committed chains stable,
      // but replace uncommitted items and merge decisions rather than mixing different attempts' translations.
      const items: Record<number, TlItem> = {}, checked = new Set<Part>(), absorbed = new Set<Part>(), settled = new Set<Part>();
      const lettered = new Map<Part, { u: Unit; plan: Plan }>();
      let attempt = 0, bad = false, queue: Promise<void> = Promise.resolve();
      const original = new Map(parts.map((p) => [p, { text: p.text, layout: p.layout }]));
      const restart = () => {
        queue = queue.then(() => {
          for (const p of parts) if (!settled.has(p)) {
            delete items[p.id]; checked.delete(p); absorbed.delete(p);
            Object.assign(p, original.get(p)!);
          }
          bad = false;
        });
        void queue.catch(() => undefined);
      };
      const settle = async (flush: boolean) => {
        await ready;
        // merges only along an unbroken "continues" chain (the translator once joined blocks on opposite sides of an
        // art panel), otherwise the whole reply is requested once more
        for (const [pi, p] of parts.entries()) {
          const t = items[p.id];
          if (!t || checked.has(p)) continue;
          checked.add(p);
          const to = t.same_as, target = to != null && to !== p.id ? parts.find((x) => x.id === to) : undefined;
          if (!target) continue;
          const ti = parts.indexOf(target);
          if (ti < pi && parts.slice(ti + 1, pi + 1).every((x) => x.continues)) {
            target.text = union(target.text, p.text); target.layout = union(target.layout, p.layout); absorbed.add(p);
          } else if (attempt === 0) { bad = true; delete items[p.id]; checked.delete(p); }
        }
        const batch: Part[] = [];
        for (const [i, p] of parts.entries()) {
          let start = i, end = i;
          while (parts[start]?.continues) start--;
          while (parts[end + 1]?.continues) end++;
          if (settled.has(p) || (!flush && !parts.slice(start, end + 1).every((x) => x.id in items))) continue;
          settled.add(p);
          const t = items[p.id], kind = t?.kind ?? p.kind;
          // bubbles hold dialogue even when the text is a lone sound ("아!", "아흣♥")
          const junk = kind === "credit" || kind === "watermark" || kind === "noise" || (kind === "sfx" && p.free);
          p.kind = kind === "sfx" ? "shout" : kind;
          p.en = absorbed.has(p) || junk ? "" : (t?.en ?? "");
          // free text that is already English (a game UI line) stays as drawn; a bubble is always redrawn, so a laugh the
          // translator echoes ("JUJU ♥") isn't left untranslated
          if (p.en.trim() && (!p.free || p.en.trim().toLowerCase() !== p.src.replace(/\s+/g, " ").trim().toLowerCase())) batch.push(p);
        }
        if (!batch.length) return;
        const plans = batch.map(planOf);
        cleaning.paint(plans);
        const fresh = batch.map((p, i) => unitOf(p, plans[i]!.out));
        // Patches of neighbouring units overlap, so a patch cut before its neighbour was erased would bring the
        // neighbour's original glyphs back on top: a unit waits for the inpainting when its box touches a pending one
        // already out (a pending unit later in the page draws over it)
        for (const [i, u] of fresh.entries()) {
          const c = plans[i]!.out;
          if (u.patch && (c.pending || [...lettered.values(), ...fresh.slice(0, i).map((o, j) => ({ u: o, plan: plans[j]! }))].some((o) => o.plan.out.pending && touches(u.box, o.u.box)))) { u.pending = true; u.patch = undefined; }
        }
        for (const u of fresh) if (u.patch) u.patch = await cut(u);
        for (const [i, p] of batch.entries()) lettered.set(p, { u: fresh[i]!, plan: plans[i]! });
        on?.units(fresh);
      };
      const feed = (t: TlItem) => {
        queue = queue.then(() => {
          if (t.id in items) return;
          items[t.id] = t;
          return settle(false);
        });
        void queue.catch(() => undefined);
      };

      let glossary_add: Record<string, string> = {};
      for (; parts.length && attempt < 2; attempt++) {
        if (attempt) restart();
        const tl = await translate(env, parts, ctx, on && feed, on && restart);
        for (const t of tl.items) feed(t);
        await queue;
        if (bad && attempt === 0) { env.log("translation merged non-adjacent items, retranslating"); bad = false; continue; }
        ({ glossary_add } = tl);
        break;
      }
      await ready;
      await settle(true);
      const story = parts.filter((p) => p.kind !== "chat").map((p) => p.src).join("\n");
      for (const [key, value] of Object.entries(glossary_add))
        if (!/^@|^[\p{Lu}\d_.-]{3,}$/u.test(key) || story.includes(key)) ctx.glossary[key] = value;

      // the final list is the page-order batch result: patches are cut once everything is painted
      const done = parts.filter((p) => lettered.has(p)).map((p) => lettered.get(p)!);
      const plans = done.map((d) => d.plan);
      const finished = cleaning.finish(plans);
      const units = done.map(({ u, plan }): Unit => { const { pending, patch, ...rest } = u; return { ...rest, patch: plan.out.erased ? "pending" : undefined }; });
      const waiting = units.flatMap((u, i) => (u.patch && (plans[i]!.out.pending || units.some((o, j) => plans[j]!.out.pending && j !== i && touches(u.box, o.box))) ? [i] : []));
      for (const i of waiting) { units[i]!.pending = true; units[i]!.patch = undefined; }
      for (const u of units) if (u.patch) u.patch = await cut(u);
      later = finished.then(async (ok) => {
        const out: Record<number, string | null> = {};
        for (const i of waiting) out[i] = ok[i] ? await cut(units[i]!).catch(() => null) : null;
        return out;
      });
      return units;
    },
  };
}
