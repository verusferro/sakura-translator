// Image → translated text units. Environment-agnostic: runs in the extension background page and under Bun.
// detect (on-device model) → drop watermarks → read crops with on-device OCR → translate and label with ClinePass
// (rolling context; drops credits, watermarks, sound effects and OCR noise) → colors + cleaned patches.
import { gutterRows, planCuts } from "./strip";
import { ringStats, cleanBox, growBlock, inkOf, type Box, type Rgb } from "./pixels";
import { TRANSLATORS } from "./settings";
import type { Lang } from "./ocr";

export type Img = { data: Uint8ClampedArray | Uint8Array; width: number; height: number };
export type Settings = { orKey: string; clineKey: string; translator: string };
/** Story so far for the translator: original-language lines of earlier pages (available as soon as they are read, so
 * pages translate in parallel) and the series glossary. */
export type Context = { previous: string[]; glossary: Record<string, string> };
/** A detected and read image: its original text, and the step that translates it and builds the overlay units. */
export type Analysis = { sources: string[]; translate(ctx: Context): Promise<Unit[]> };
/**
 * One piece of translated text, in image pixels. `box` covers the original text: draw `patch` there (cleaned
 * pixels, flat surfaces) or a solid `bg` box. `area` is where the English goes, in `fg`.
 */
export type Unit = { box: Box; area: Box; bg: Rgb; fg: Rgb; patch?: string; en: string; src: string; kind: string; chat: boolean };
export type DetectFn = (chw: Float32Array, w: number, h: number) => Promise<{ labels: ArrayLike<number | bigint>; boxes: ArrayLike<number>; scores: ArrayLike<number> }>;
export interface Env {
  detect: DetectFn;
  /** text of a crop (lines joined with \n); the image's pixels may be transferred away */
  ocr(img: Img, lang: Lang): Promise<string>;
  /** base64 JPEG (no data: prefix) of `box` of `img` */
  jpeg(img: Img, box: Box): Promise<string>;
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
// the translator sometimes writes HTML line breaks inside strings ("time to <br/>be brave!") or follows its object
// with more text: parse the longest prefix that is valid JSON
function json(s: string) {
  const t = s.replace(/<br\s*\/?>/gi, "\\n"), start = t.indexOf("{");
  for (let end = t.lastIndexOf("}"); start >= 0 && end > start; end = t.lastIndexOf("}", end - 1)) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch { /* try a shorter prefix */ }
  }
  throw new Error(`no JSON object in: ${s.slice(0, 80)}`);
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
  // floors: 0.5 for bubbles (a 0.44 false bubble swallowed narration), 0.4 for text (real narration scored 0.47)
  const kept: Det[] = [];
  for (const d of raw.filter((d) => d.score >= (d.cls === 0 ? 0.5 : 0.4)).sort((a, b) => b.score - a.score)) {
    const dup = kept.some((k) => k.cls === d.cls
      ? iou(k.box, d.box) > 0.4 || overlap(k.box, d.box) >= 0.8 * area(d.box)
      : k.cls !== 0 && d.cls !== 0 && iou(k.box, d.box) > 0.7); // same line as both text_bubble and text_free
    if (!dup) kept.push(d);
  }
  return kept;
}

/** Run `once`; if it hasn't answered after `ms` (or failed sooner), run it again and take the first answer. */
function hedged<T>(once: () => Promise<T>, ms: number): Promise<T> {
  let answered = false;
  const first = once().then((a) => { answered = true; return a; });
  const second = Promise.race([new Promise((res) => setTimeout(res, ms)), first.catch(() => undefined)]).then(() => (answered ? first : once()));
  return Promise.any([first, second]);
}
const errors = (e: unknown): unknown[] => (e instanceof AggregateError ? e.errors : [e]);
const errText = (e: unknown) => errors(e).map((x) => String(x instanceof Error ? x.message : x)).join("; ");
class ClineLimit extends Error {}

async function translate(env: Env, parts: Part[], ctx: Context): Promise<{ items: TlItem[]; glossary_add: Record<string, string> }> {
  const system = `You translate webtoon text (Korean, Japanese or Spanish) into natural, concise English, like a good scanlation.
- Sentence case, never ALL CAPS. Keep honorifics (-ssi, hyung, noona, oppa, sunbae, -san, -kun, -chan, -sama, senpai) where natural.
- Chat messages: one message per line (separate lines with \n). Keep usernames, @handles and emotes unchanged; translate only the message.
- Never add chat usernames, handles, groups, sites, or credits to the glossary.
- Narration must be especially concise so it fits the original line.
- Keep it short enough to fit the original space.
- Moans, gasps and other interjections, in any language (아, 앗, 아앙, 하앙, 흐읏, 헉, 크윽, あっ, んっ, はぁ, ¡HAAANG!, ¡HNNG!…), become English interjections (Ah, Ahn, Hah, Ngh, Gasp, Ugh…), never words and never romanized syllables ("Yah-hae Aeng", "Haing", "Ovulhign" are wrong); keep ♥ and ~. A short meaningless exclamation (a few syllables, often with ♥, ~ or !) is a misread gasp: use the closest English interjection. Real words stay words: 아니 is "No", 네/응 "Yes/Yeah", 비다 "It's raining".
- Output English only: romanize Korean and Japanese names of people and places (김민수 → Kim Min-su, 田中 → Tanaka; Japanese family name first), nothing else; never leave Hangul, kana or kanji. A word is a name only if the glossary or the story uses it as one; never turn an ordinary word into a name.
- Korean and Japanese often omit the subject: for the speaker's own feelings, thoughts and reactions it is "I" (살아 있길 잘했어 → "Glad I'm alive"), not "you".
- Don't guess a gender: Korean, Japanese and Spanish often leave it out. Use he/she only when the glossary, the context or the text itself (Spanish endings like cansada/cansado) gives it; otherwise rephrase without a pronoun.
- "src" comes from OCR and may hold misread characters or stray symbols (^, •, V): read it charitably.
- Label every item's "kind": speech|thought|shout|whisper|narration|sign|chat|sfx|credit|watermark|noise.
  Text "where":"bubble" is dialogue (speech/thought/shout/whisper), even a lone sound like 아! or 쿵.
  sfx: a sound effect drawn in the art outside bubbles. credit: scanlation group credits, recruiting, donation or
  site ads, series promos. watermark: a site name or URL stamped on the page. noise: OCR garbage with no meaning.
  sfx, credit, watermark and noise get "en": "".
- Items marked "continues": true sit directly below the previous item, as the next line(s) of the same text block. If such an item continues the previous item's sentence, put the whole translation on the first id and give the continuing items "en": "" and "same_as": <that first id>. Never use same_as on an item without "continues": true (it is somewhere else on the page).
Input JSON: {"glossary":{...},"previous":["<original text of earlier pages, for context only>"],"items":[{"id","where","src","continues"?}]}
Output JSON only: {"items":[{"id":1,"kind":"speech","en":"...","same_as":null}],"glossary_add":{"<name as written in source>":"<English spelling; gender; how others address them>"}}`;
  const user = JSON.stringify({ glossary: ctx.glossary, previous: ctx.previous.slice(-40), items: parts.map(({ id, free, src, continues }) => ({ id, where: free ? "free" : "bubble", src, ...(continues ? { continues } : {}) })) });
  const cline = env.settings.translator.startsWith("cline-pass/");
  const fallbackModel = Object.hasOwn(TRANSLATORS, env.settings.translator)
    ? TRANSLATORS[env.settings.translator as keyof typeof TRANSLATORS][1] : undefined;
  // A burst may clear on the hedged request; only a confirmed limit spends OpenRouter credit.
  type Completion = { choices?: { message?: { content?: string } }[] };
  let lastError = "";
  const once = async (fallback = false) => {
    const useCline = cline && !fallback;
    const r = await fetch(useCline ? "https://api.cline.bot/api/v1/chat/completions" : "https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${useCline ? env.settings.clineKey : env.settings.orKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: fallback ? fallbackModel : env.settings.translator, temperature: 0.2,
        // reasoning off: DeepSeek spent ~480 of ~560 output tokens thinking (1.7–5.2 s → 1.2–1.6 s)
        reasoning: { enabled: false },
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!r.ok) {
      const detail = (await r.text()).slice(0, 200);
      const limited = useCline && (r.status === 429 || r.status === 402 || (r.status === 403 && /quota|limit/i.test(detail)));
      throw new (limited ? ClineLimit : Error)(`translator HTTP ${r.status}: ${detail}`);
    }
    // Cline wraps the completion as {data: …}; OpenRouter returns it bare
    const body = (await r.json()) as Completion & { data?: Completion; error?: unknown };
    if (body.error) {
      const detail = JSON.stringify(body.error).slice(0, 200);
      throw new (useCline && /rate.limit|quota|limit.exceeded|"code":(?:429|402)/i.test(detail) ? ClineLimit : Error)(`translator: ${detail}`);
    }
    const out = json((body.data ?? body).choices?.[0]?.message?.content ?? "{}");
    return { items: (out.items ?? []) as TlItem[], glossary_add: (out.glossary_add ?? {}) as Record<string, string> };
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((res) => setTimeout(res, 2_000 * 2 ** attempt));
    try {
      // usually 1.2–1.6 s, but one page waited 4.2 s: a duplicate after 2.5 s takes the tail off
      return await hedged(once, 2_500);
    } catch (e) {
      if (cline && env.settings.orKey && fallbackModel && errors(e).every((x) => x instanceof ClineLimit)) {
        env.log("ClinePass limit reached; using OpenRouter fallback");
        return once(true);
      }
      lastError = errText(e);
      env.log(`translate failed (${lastError.slice(0, 80)}), retrying`);
    }
  }
  throw new Error(lastError);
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
    d.cls !== 0 && stampShape(d.box) && sigCount[sig(d.box)]! >= (!atEdge(d.box) ? 4 : d.box[3] - d.box[1] > 3 * (d.box[2] - d.box[0]) ? 1 : 3);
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

  const units: Unit[] = [];
  let nextId = 1;
  // a detected bubble with no text box in it is read whole (inset past its outline): the detector missed the lettering
  // of short shouts in jagged bubbles ("¡KYAAT...!"), which then stayed untranslated
  const inset = (b: B): B => [b[0] + (b[2] - b[0]) * 0.1, b[1] + (b[3] - b[1]) * 0.1, b[2] - (b[2] - b[0]) * 0.1, b[3] - (b[3] - b[1]) * 0.1];
  const inside = (t: B, b: B) => (t[0] + t[2]) / 2 > b[0] && (t[0] + t[2]) / 2 < b[2] && (t[1] + t[3]) / 2 > b[1] && (t[1] + t[3]) / 2 < b[3];
  const regionsOf = (k: number) => {
    const texts = dets[k]!.filter((d) => d.cls !== 0 && !isWatermark(d));
    const empty = dets[k]!.filter((d) => d.cls === 0 && !texts.some((t) => inside(t.box, d.box))).map((d): Det => ({ box: inset(d.box), cls: 1, score: d.score }));
    return [...texts, ...empty].sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  };
  // OCR needs no story context, so every region is read now, in parallel (the background runs it in its worker pool);
  // translation below stays in order. Language: the Korean model reads Spanish without Hangul, so the largest region
  // is read first and picks the model for the rest (a full Korean pass then a Latin re-read cost Spanish pages 1–2 s);
  // without Hangul, the three largest regions are also read with the Japanese model (kana in them means Japanese: the
  // Korean and Spanish crops in the OCR fixtures never produce two kana); a probe with too few letters to tell
  // ("...") falls back to judging the whole Korean pass.
  const regions = chunks.map((_, k) => regionsOf(k));
  const crop = (d: Det): Img => {
    const x1 = Math.max(0, Math.round(d.box[0]) - 6), y1 = Math.max(0, Math.round(d.box[1]) - 6);
    const x2 = Math.min(W, Math.round(d.box[2]) + 6), y2 = Math.min(H, Math.round(d.box[3]) + 6), w = x2 - x1, h = y2 - y1;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) data.set(img.data.subarray(((y1 + y) * W + x1) * 4, ((y1 + y) * W + x2) * 4), y * w * 4);
    return { data, width: w, height: h };
  };
  const ocr = (d: Det, lang: Lang) => env.ocr(crop(d), lang).catch((e) => { env.log(`ocr failed: ${e}`); return ""; });
  const readAll = (lang: Lang, known?: [Det, string]) => Promise.all(regions.map((rs) => Promise.all(rs.map((d) => (d === known?.[0] ? known[1] : ocr(d, lang))))));
  const hangul = (s: string) => (s.match(/\p{Script=Hangul}/gu) ?? []).length;
  const latinLooking = (s: string, min: number) => {
    const letters = s.match(/\p{L}/gu) ?? [];
    return letters.length >= min && hangul(s) < letters.length * 0.3;
  };
  const probe = regions.flat().reduce<Det | undefined>((a, d) => (!a || area(d.box) > area(a.box) ? d : a), undefined);
  const probed = probe ? await ocr(probe, "korean") : "";
  const bigThree = regions.flat().sort((a, b) => area(b.box) - area(a.box)).slice(0, 3);
  const kana = hangul(probed) >= 2 ? 0 : (await Promise.all(bigThree.map((d) => ocr(d, "japanese")))).join("").match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  const lang: Lang = kana >= 2 ? "japanese" : latinLooking(probed, 3) ? "latin" : "korean";
  let read = lang === "korean" ? await readAll("korean", probe && [probe, probed]) : await readAll(lang);
  const final: Lang = lang === "korean" && latinLooking(read.flat().join(""), 1) ? "latin" : lang;
  if (final !== lang) read = await readAll("latin");
  // a text box in a bubble that reads as fragments ("V / É -ESP E" for "¡E-ESPERA...!": the box covered half the
  // lettering), or Korean of one or two syllables ("…아니" read as "아"), is read again as the whole bubble interior,
  // kept if that finds more letters. Korean words are too short for the fragment test.
  const letters = (s: string) => (s.match(/\p{L}/gu) ?? []).length;
  const fragmented = (s: string) => { const l = letters(s); return l > 0 && (s.match(/\p{L}{3,}/gu) ?? []).join("").length <= l * 0.6; };
  await Promise.all(regions.flatMap((rs, k) => rs.map(async (d, i) => {
    const b = dets[k]!.find((x) => x.cls === 0 && inside(d.box, x.box));
    const s = read[k]![i]!;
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
      if (!src.trim() || isCredit(src) || inEdgeStrip(text, W)) return;
      const cx = (text[0] + text[2]) / 2, cy = (text[1] + text[3]) / 2;
      const bi = bubbles.findIndex((b) => cx > b.box[0] && cx < b.box[2] && cy > b.box[1] && cy < b.box[3]);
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
    // vertical Japanese columns read right to left; everything else top to bottom
    const tall = (b: B) => b[3] - b[1] >= 1.6 * (b[2] - b[0]);
    regions[k]!.map((d, i) => [d, i] as const)
      .sort((a, b) => (final === "japanese" && tall(a[0].box) && tall(b[0].box) ? b[0].box[0] - a[0].box[0] : a[1] - b[1]))
      .forEach(([d, i]) => add(d.box, read[k]![i]!));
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
    parts.sort((a, b) => a.text[1] - b.text[1]);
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
  return {
    sources: parts.map((p) => p.src),
    translate: async (ctx) => {
      // translate; merges only along an unbroken "continues" chain (the translator once joined blocks on opposite
      // sides of an art panel), otherwise retry once
      for (let attempt = 0; parts.length && attempt < 2; attempt++) {
        const tl = await translate(env, parts, ctx);
        const byId: Record<number, TlItem> = {};
        for (const t of tl.items) byId[t.id] = t;
        const merges: [Part, Part][] = [];
        let bad = false;
        for (const [pi, p] of parts.entries()) {
          const to = byId[p.id]?.same_as;
          const target = to != null && to !== p.id ? parts.find((x) => x.id === to) : undefined;
          if (!target) continue;
          const ti = parts.indexOf(target);
          if (ti < pi && parts.slice(ti + 1, pi + 1).every((x) => x.continues)) merges.push([target, p]);
          else bad = true;
        }
        if (bad && attempt === 0) { env.log("translation merged non-adjacent items, retranslating"); continue; }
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
        for (const [target, p] of merges) { target.text = union(target.text, p.text); target.layout = union(target.layout, p.layout); p.en = ""; }
        break;
      }

      for (const p of parts) {
        // text that is already English (a game UI line) stays as drawn
        if (!p.en?.trim() || p.en.trim().toLowerCase() === p.src.replace(/\s+/g, " ").trim().toLowerCase()) continue;
        const chatKind = p.kind === "chat";
        if (chatKind) p.en = p.en.replace(/\s+(?=[^\s:\n]{1,24}:\s)/g, "\n");
        const box = toBox([Math.max(0, p.text[0] - 8), Math.max(0, p.text[1] - 8), Math.min(W, p.text[2] + 8), Math.min(H, p.text[3] + 8)]);
        // colour: sampled right around the lettering; the padded box pokes past a curved bubble outline into art and its
        // median once picked a red dress, filling a missed bubble red. Flatness: judged on the padded box, so text over
        // busy art gets a solid box instead of a smeared "clean". Detected bubble interiors are always cleaned;
        // cleanBox keeps ink touching the box edge (outline, art), so cleaning the padded box is safe there.
        const { bg } = ringStats(img.data, W, H, toBox(p.text), ignore);
        const c = !p.free || ringStats(img.data, W, H, box, ignore).flat >= 0.85 ? cleanBox(img.data, W, H, box, bg, ignore) : null;
        const patch = c ? "pending" : undefined;
        const light = bg[0] * 0.3 + bg[1] * 0.59 + bg[2] * 0.11 > 128;
        const en = p.en;
        const lines = en.split("\n");
        // left-aligned message layout only for text that is actually "name: message" lines; the translator sometimes calls
        // an ordinary bubble "chat" (seen: a gasp in a speech bubble rendered left-aligned and overflowing)
        const chat = (chatKind ? lines.length >= 2 : lines.length >= 3) && lines.filter((l) => /^[^:]{1,24}:/.test(l)).length * 2 >= lines.length;
        // free text on an erased flat surface may spread a little past the original (English runs longer);
        // on a solid box it stays inside so it never covers art
        const a = p.free && patch && !chat
          ? toBox([Math.max(0, p.layout[0] - (p.layout[2] - p.layout[0]) * 0.08), Math.max(0, p.layout[1] - (p.layout[3] - p.layout[1]) * 0.35), Math.min(W, p.layout[2] + (p.layout[2] - p.layout[0]) * 0.08), Math.min(H, p.layout[3] + (p.layout[3] - p.layout[1]) * 0.35)])
          : p.free ? box : toBox(p.layout);
        // the patch covers whatever was erased, which can poke past the text box
        units.push({ box: c?.box ?? box, area: a, bg, fg: c?.ink ?? inkOf(img.data, W, H, toBox(p.text), bg) ?? (light ? [0, 0, 0] : [255, 255, 255]), patch, en: chat ? en : en.replace(/\s*\n\s*/g, " "), src: p.src, kind: p.kind, chat });
      }
      // crop patches only after every unit is erased: patches of neighbouring bubbles overlap, and one cut before its
      // neighbour was erased would bring the neighbour's original glyphs back on top
      for (const u of units) if (u.patch) u.patch = `data:image/jpeg;base64,${await env.jpeg(img, u.box)}`;
      return units;
    },
  };
}
