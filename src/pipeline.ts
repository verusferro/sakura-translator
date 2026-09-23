// Image → translated text units. Environment-agnostic: runs in the extension background page and under Bun.
// detect (on-device model) → drop watermarks → read crops with a free VLM (ids validated) → snap text the detector
// missed → translate with ClinePass (rolling context) → colors + cleaned patches.
import { gutterRows, planCuts } from "./strip";
import { ringStats, cleanBox, snapBox, growBlock, type Box, type Rgb } from "./pixels";

export type Img = { data: Uint8ClampedArray | Uint8Array; width: number; height: number };
export type Settings = { orKey: string; clineKey: string; reader: string; translator: string };
export type Context = { previous: { src: string; en: string }[]; glossary: Record<string, string> };
/**
 * One piece of translated text, in image pixels. `box` covers the original text: draw `patch` there (cleaned
 * pixels, flat surfaces) or a solid `bg` box. `area` is where the English goes, in `fg`.
 */
export type Unit = { box: Box; area: Box; bg: Rgb; fg: Rgb; patch?: string; en: string; src: string; kind: string; chat: boolean };
export type DetectFn = (chw: Float32Array, w: number, h: number) => Promise<{ labels: ArrayLike<number | bigint>; boxes: ArrayLike<number>; scores: ArrayLike<number> }>;
export interface Env {
  detect: DetectFn;
  /** base64 JPEG (no data: prefix) of `box` of `img`, with optional red outlines (image coords), upscaled by `scale` */
  jpeg(img: Img, box: Box, outlines?: Box[], scale?: number): Promise<string>;
  settings: Settings;
  log(msg: string): void;
}

type B = [number, number, number, number];
type Det = { box: B; cls: number; score: number }; // cls 0 bubble, 1 text_bubble, 2 text_free
type Read = { kind: string; src: string };
type Part = { id: number; kind: string; src: string; text: B; layout: B; free: boolean; en?: string; continues?: boolean };
type TlItem = { id: number; en: string; same_as?: number | null };

const overlap = (a: B, b: B) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const area = (a: B) => (a[2] - a[0]) * (a[3] - a[1]);
const iou = (a: B, b: B) => overlap(a, b) / (area(a) + area(b) - overlap(a, b) || 1);
const union = (a: B, b: B): B => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const toBox = (b: B): Box => ({ x1: Math.round(b[0]), y1: Math.round(b[1]), x2: Math.round(b[2]), y2: Math.round(b[3]) });
// models sometimes write HTML line breaks inside strings (reader: "크,<br/>그야...", translator: "time to <br/>be brave!")
// and the reader sometimes follows its object with more text or a second object ("Unexpected non-whitespace character
// after JSON", which dropped that bubble): parse the longest prefix that is valid JSON
function json(s: string) {
  const t = s.replace(/<br\s*\/?>/gi, "\\n"), start = t.indexOf("{");
  for (let end = t.lastIndexOf("}"); start >= 0 && end > start; end = t.lastIndexOf("}", end - 1)) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch { /* try a shorter prefix */ }
  }
  throw new Error(`no JSON object in: ${s.slice(0, 80)}`);
}
const KINDS = "speech|thought|shout|whisper|narration|system|handwritten|sign|sfx|chat|watermark|none";
const isCredit = (s: string) => /(?:https?:\/\/|www\.|\b[\w-]{3,}\.(?:com|net|org|co|io|me|xyz|gg|to|cc|site|online)\b|discord(?:\.gg)?|patreon|lee(?:lo)? (?:antes|primero) en|read (?:it )?(?:first|earlier|ahead) at|(?:link|enlace).{0,40}(?:navegador|browser)|mejor calidad|best quality|(?:translation|translator|traduc(?:ción|ido|tor)|scanlation|typeset|cleaner|proofread|raw provider)\s*:)/iu.test(s);
// Text entirely inside the outer 15% of the page width is a vertical site stamp (webtoon lettering is horizontal and
// sits inward); stamps cut by a chunk edge or found by the reader as "missed text" slipped past the repeat check.
const inEdgeStrip = (b: B, W: number) => b[2] <= W * 0.15 || b[0] >= W * 0.85;

// --- detection: square tiles (the model trained on 640×640 resizes of vertically split webtoons), then suppression
async function detectChunk(env: Env, img: Img, y0: number, y1: number): Promise<Det[]> {
  const W = img.width, H = y1 - y0, step = Math.round(W * 0.75), raw: Det[] = [];
  for (let top = 0; ; top += step) {
    const t = Math.min(top, Math.max(0, H - W)), th = Math.min(W, H);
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
    if (t + th >= H) break;
  }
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

// --- providers
// ClinePass slows down under load: a crop read takes ~1.5 s alone but 11–12 s with 14 in flight, which hit the 12 s
// timeout and retried. Requests queue here, first come first served, so earlier windows/images are read first.
const MAX_READS = 6;
let reading = 0;
const waiting: (() => void)[] = [];
async function vlm(env: Env, content: unknown[], maxTokens = 3000): Promise<string> {
  // a freed slot passes straight to the next waiter, so a new caller can't slip in between
  if (reading >= MAX_READS) await new Promise<void>((res) => waiting.push(res));
  else reading++;
  try { return await vlmCall(env, content, maxTokens); } finally { const next = waiting.shift(); if (next) next(); else reading--; }
}
async function vlmCall(env: Env, content: unknown[], maxTokens: number): Promise<string> {
  let lastError = "no reader model configured";
  for (const model of env.settings.reader.split(",").map((s) => s.trim()).filter(Boolean)) {
    // `cline-pass/…` ids draw on the ClinePass subscription; everything else is an OpenRouter model
    const cline = model.startsWith("cline-pass/");
    const ask = async (): Promise<string> => {
      const r = await fetch(cline ? "https://api.cline.bot/api/v1/chat/completions" : "https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${cline ? env.settings.clineKey : env.settings.orKey}`, "Content-Type": "application/json" },
        // reasoning off: with it on, the reader thought for 2.7k tokens and answered nothing
        body: JSON.stringify({ model, temperature: 0.1, max_tokens: maxTokens, ...(cline ? {} : { reasoning: { enabled: false } }), messages: [{ role: "user", content }] }),
        ...(cline ? { signal: AbortSignal.timeout(12_000) } : {}),
      });
      type Completion = { choices?: { message?: { content?: string } }[] };
      const body = (await r.json()) as Completion & { data?: Completion; error?: { code?: number } | string };
      if (body.error) {
        const rateLimited = r.status === 429 || (typeof body.error === "object" && Number(body.error.code) === 429);
        throw Object.assign(new Error(JSON.stringify(body.error).slice(0, 200)), { skipModel: !rateLimited });
      }
      const answer = (body.data ?? body).choices?.[0]?.message?.content;
      if (!answer) throw new Error("empty response");
      return answer;
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (!cline) return await ask();
        // ClinePass answers most reads in 1–4 s but some stall past the 12 s timeout, then stall again on retry and
        // fall back to a 28 s Ling read: after 6 s send a duplicate and take whichever answers first
        let answered = false;
        const first = ask().then((a) => { answered = true; return a; });
        const hedge = Promise.race([new Promise((res) => setTimeout(res, 6_000)), first.catch(() => undefined)]).then(() => (answered ? first : ask()));
        return await Promise.any([first, hedge]);
      } catch (e) {
        const errors = e instanceof AggregateError ? e.errors : [e];
        lastError = errors.map((x) => String(x instanceof Error ? x.message : x)).join("; ");
        if (errors.some((x) => x?.skipModel)) break;
        if (!attempt) { env.log(`reader ${model} failed (${lastError.slice(0, 80)}), retrying`); if (!cline) await new Promise((res) => setTimeout(res, 5_000)); }
      }
    }
    env.log(`reader ${model} failed, trying fallback`);
  }
  throw new Error(`reader: ${lastError}`);
}
const img64 = (b64: string) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } });

type Encoded = { context: string; crops: string[] };
async function encode(env: Env, img: Img, chunk: B, regions: Det[]): Promise<Encoded> {
  const context = await env.jpeg(img, toBox(chunk), regions.map((d) => toBox(d.box)));
  // small crops are upscaled to ≥320 px on their short side: minimax-m3 misread a 50 px "큭..." bubble as "ㄹㅍ...", and
  // a 78 px "불법 녹음 파일..." as "한번/훨씬 녹음 파일" at 2× (mostly right at 4×)
  const crops = await Promise.all(regions.map((d) => {
    const b = toBox([d.box[0] - 6, d.box[1] - 6, d.box[2] + 6, d.box[3] + 6]);
    return env.jpeg(img, b, [], Math.min(4, Math.max(1, 320 / Math.min(b.x2 - b.x1, b.y2 - b.y1))));
  }));
  return { context, crops };
}

async function read(env: Env, { context, crops }: Encoded): Promise<{ items: Read[]; unmarked: (Read & { bbox_2d: number[] })[] }> {
  const N = crops.length;
  const readCrop = async (crop: string): Promise<Read> => {
    const r = json(await vlm(env, [{ type: "text", text: `Read the webtoon text in this image exactly as written, keep line breaks. Stylised title logos and sound effects drawn as art are "sfx". JSON only: {"kind":"${KINDS}","src":"..."}` }, img64(crop)], 800));
    return { kind: r.kind ?? "none", src: r.src ?? "" };
  };
  // ClinePass readers have no free-tier rate limit, so read every crop in its own parallel request: in one combined
  // request minimax-m3 answered in its own reading order (stamps first), shifting every translation onto the
  // wrong bubble while the ids still validated. Detector misses come from a separate whole-slice request.
  if (env.settings.reader.trim().startsWith("cline-pass/")) {
    const missed = `This is one slice of a webtoon (Korean or Spanish). Red outlines mark text that was already found.
Return JSON only: {"unmarked":[{"bbox_2d":[x1,y1,x2,y2],"kind":"${KINDS}","src":"text exactly as written"}]}
List real dialogue or narration NOT inside any red outline. bbox_2d normalized 0-1000, x first. Skip watermarks, site credits and sound effects. Usually empty.`;
    const [items, unmarked] = await Promise.all([
      Promise.all(crops.map((c) => readCrop(c).catch((e): Read => { env.log(`read crop failed: ${e}`); return { kind: "none", src: "" }; }))),
      vlm(env, [{ type: "text", text: missed }, img64(context)], 1500).then((t) => json(t).unmarked ?? []).catch(() => []),
    ]);
    return { items, unmarked };
  }
  const prompt = `You receive images from one slice of a webtoon (Korean or Spanish).
Image 1 is the whole slice, for context. Red outlines mark text regions that are cropped for you.
Images 2..${N + 1} are those crops: ids 1..${N}, in order. There are exactly ${N} crops.
Return JSON only:
{"items":[{"id":1,"kind":"${KINDS}","src":"text exactly as written, keep line breaks"}],
 "unmarked":[{"bbox_2d":[x1,y1,x2,y2],"kind":"...","src":"..."}]}
- "items": exactly ${N} entries, ids 1..${N}, one per crop, same order. Use kind "none" and src "" if a crop has no real text.
- "unmarked": real text visible in image 1 that is NOT inside any red outline (missed dialogue, narration, sound effects). bbox_2d normalized 0-1000 of image 1, x first. Skip watermarks and site credits. Usually empty.`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = json(await vlm(env, [{ type: "text", text: prompt }, img64(context), ...crops.map(img64)]));
      const items: Read[] = r.items ?? [];
      const ids = (r.items ?? []).map((i: { id: number }) => i.id).join(",");
      // a lazy read returns the right ids but "none" for everything (seen 8/8 and 4/4); partly-none is normal
      const lazy = N >= 2 && items.every((i) => i.kind === "none");
      if (ids === Array.from({ length: N }, (_, i) => i + 1).join(",") && !lazy) return { items, unmarked: r.unmarked ?? [] };
      env.log(`read: ${items.length} answers for ${N} crops${lazy ? " (all none)" : ""}, retrying`);
    } catch (e) {
      env.log(`read failed: ${e}`);
    }
  }
  // ids can't be trusted for this chunk: one crop per request can't be misattributed
  env.log(`read: falling back to ${N} single-crop requests`);
  const items: Read[] = [];
  for (const crop of crops) items.push(await readCrop(crop));
  return { items, unmarked: [] };
}

async function translate(env: Env, parts: Part[], ctx: Context): Promise<{ items: TlItem[]; glossary_add: Record<string, string> }> {
  const system = `You translate webtoon text (Korean or Spanish) into natural, concise English, like a good scanlation.
- Sentence case, never ALL CAPS. Keep honorifics (-ssi, hyung, noona, oppa, sunbae) where natural.
- Chat messages: one message per line (separate lines with \n). Keep usernames, @handles and emotes unchanged; translate only the message.
- Never add chat usernames, handles, groups, sites, or credits to the glossary.
- Narration must be especially concise so it fits the original line.
- Keep it short enough to fit the original space.
- Moans, gasps and other interjections (아, 앗, 아앙, 하앙, 흐읏, 헉, 크윽…) become English interjections (Ah, Ahn, Hah, Ngh, Gasp, Ugh…), never words and never romanized Korean syllables ("Yah-hae Aeng", "Haing" are wrong); keep ♥ and ~. A short meaningless exclamation (a few syllables, often with ♥, ~ or !) is a misread gasp: use the closest English interjection.
- Output English only: romanize Korean names of people and places (e.g. 김민수 → Kim Min-su), nothing else; never leave Hangul.
- Items marked "continues": true sit directly below the previous item, as the next line(s) of the same text block. If such an item continues the previous item's sentence, put the whole translation on the first id and give the continuing items "en": "" and "same_as": <that first id>. Never use same_as on an item without "continues": true (it is somewhere else on the page).
Input JSON: {"glossary":{...},"previous":[{"src","en"}],"items":[{"id","kind","src","continues"?}]}
Output JSON only: {"items":[{"id":1,"en":"...","same_as":null}],"glossary_add":{"<name as written in source>":"<English spelling; gender; how others address them>"}}`;
  const user = JSON.stringify({ glossary: ctx.glossary, previous: ctx.previous.slice(-40), items: parts.map(({ id, kind, src, continues }) => ({ id, kind, src, ...(continues ? { continues } : {}) })) });
  const cline = !!env.settings.clineKey;
  // ClinePass rate-limits bursts (429 "Rate limit exceeded") and its gateway sometimes answers with an HTML error
  // page after minutes: bound each call and retry with backoff instead of failing the whole image
  type Completion = { choices?: { message?: { content?: string } }[] };
  let lastError = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((res) => setTimeout(res, 2_000 * 2 ** attempt));
    try {
      const r = await fetch(cline ? "https://api.cline.bot/api/v1/chat/completions" : "https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${cline ? env.settings.clineKey : env.settings.orKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: cline ? env.settings.translator : env.settings.reader.split(",")[0]!.trim(), temperature: 0.2,
          ...(cline ? {} : { reasoning: { enabled: false } }),
          messages: [{ role: "system", content: system }, { role: "user", content: user }],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      // Cline wraps the completion as {data: …}; OpenRouter returns it bare
      const body = (await r.json()) as Completion & { data?: Completion; error?: unknown };
      if (body.error) throw new Error(`translator: ${JSON.stringify(body.error).slice(0, 200)}`);
      const out = json((body.data ?? body).choices?.[0]?.message?.content ?? "{}");
      return { items: out.items ?? [], glossary_add: out.glossary_add ?? {} };
    } catch (e) {
      lastError = String(e instanceof Error ? e.message : e);
      env.log(`translate failed (${lastError.slice(0, 80)}), retrying`);
    }
  }
  throw new Error(lastError);
}

/**
 * Detect text in one image and start reading it; no story context needed, so callers can run this for the next image
 * (or window) while an earlier one is still translating. The returned function translates in order: `ctx` (previous
 * lines + glossary) is read and extended.
 */
export async function analyzeImage(env: Env, img: Img): Promise<(ctx: Context) => Promise<Unit[]>> {
  const W = img.width, H = img.height;
  const cuts = planCuts(gutterRows(img.data, W, H), H);
  const chunks: B[] = [];
  for (let k = 0; k < cuts.length - 1; k++) chunks.push([0, cuts[k]!, W, cuts[k + 1]!]);
  const dets: Det[][] = [];
  for (const c of chunks) dets.push(await detectChunk(env, img, c[1], c[3]));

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
  const regionsOf = (k: number) => dets[k]!.filter((d) => d.cls !== 0 && !isWatermark(d)).sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  // reading needs no story context, so ClinePass reads every chunk now; translation below stays in order. Crops are
  // encoded before returning: the caller then detects the next window, whose WASM blocks this thread and delayed
  // encoding (and so every read request) of this window by ~6 s. Free OpenRouter models rate-limit, so they read
  // one chunk at a time, when translation reaches it.
  const reads: Promise<Awaited<ReturnType<typeof read>>>[] = [];
  const readAt = (k: number) => (reads[k] ??= encode(env, img, chunks[k]!, regionsOf(k)).then((e) => read(env, e)));
  if (env.settings.reader.trim().startsWith("cline-pass/")) {
    const encoded = await Promise.all(chunks.map((c, k) => encode(env, img, c, regionsOf(k))));
    encoded.forEach((e, k) => void (reads[k] = read(env, e)).catch(() => undefined));
  }
  return async (ctx) => {
    const all: Part[] = [];
    for (const [k, chunk] of chunks.entries()) {
      const bubbles = dets[k]!.filter((d) => d.cls === 0);
      const regions = regionsOf(k);
      const rd = await readAt(k);

      // parts: lines inside one bubble become one part; free text stays per line (the translator may merge via same_as)
      const parts: Part[] = [];
      const byBubble: Record<number, Part> = {};
      const add = (text: B, r: Read) => {
        if (r.kind === "watermark" || r.kind === "none" || !r.src?.trim() || isCredit(r.src) || inEdgeStrip(text, W)) return;
        const cx = (text[0] + text[2]) / 2, cy = (text[1] + text[3]) / 2;
        const bi = bubbles.findIndex((b) => cx > b.box[0] && cx < b.box[2] && cy > b.box[1] && cy < b.box[3]);
        // lettering inside a speech bubble is dialogue ("아!", "아흣♥" were labelled sfx and left untranslated)
        if (r.kind === "sfx" && bi < 0) return;
        const kind = r.kind === "sfx" ? "shout" : r.kind;
        if (bi >= 0 && byBubble[bi]) {
          const p = byBubble[bi];
          // the same lines reported twice (a crop and a "missed" read) must not be translated twice
          const dup = overlap(p.text, text) >= 0.6 * Math.min(area(p.text), area(text)) || p.src.replace(/\s/g, "").includes(r.src.replace(/\s/g, ""));
          if (!dup) p.src += "\n" + r.src;
          else if (r.src.length > p.src.length) p.src = r.src;
          p.text = union(p.text, text);
          return;
        }
        const b = bi >= 0 ? bubbles[bi]!.box : null;
        const layout: B = b ? [b[0] + (b[2] - b[0]) * 0.12, b[1] + (b[3] - b[1]) * 0.12, b[2] - (b[2] - b[0]) * 0.12, b[3] - (b[3] - b[1]) * 0.12] : text;
        const p: Part = { id: nextId++, kind, src: r.src, text, layout, free: !b };
        parts.push(p);
        if (bi >= 0) byBubble[bi] = p;
      };
      rd.items.forEach((r, i) => regions[i] && add(regions[i]!.box, r));
      const ch = chunk[3] - chunk[1];
      // the whole-slice "missed text" pass often re-reports text already read from a crop, at a coarse wrong spot and
      // with small OCR differences (seen: 끝내들 vs 끈대들, translated twice): drop anything ≥60% bigram-similar
      const norm = (s: string) => s.replace(/[\s\p{P}]/gu, "");
      const grams = (s: string) => Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2));
      const known = rd.items.map((r) => grams(norm(r.src ?? ""))).filter((g) => g.length);
      const similar = (a: string[], b: string[]) => a.filter((g) => b.includes(g)).length >= 0.6 * Math.min(a.length, b.length);
      for (const u of rd.unmarked) {
        if (u.kind === "watermark" || u.kind === "none" || u.kind === "sfx" || !Array.isArray(u.bbox_2d)) continue;
        const n = grams(norm(u.src ?? ""));
        if (!n.length || known.some((k) => similar(n, k))) continue;
        const [x1, y1, x2, y2] = u.bbox_2d.map((v, j) => (v / 1000) * (j % 2 ? ch : W) + (j % 2 ? chunk[1] : 0)) as B;
        const coarse = toBox([x1, y1, x2, y2]);
        const s = snapBox(img.data, W, H, coarse, ignore);
        if (s && !parts.some((p) => overlap(p.text, [s.x1, s.y1, s.x2, s.y2]) > 0)) add([s.x1, s.y1, s.x2, s.y2], u);
      }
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
      // free text: grow over the rest of its block (a box covering one line of two left the other untouched)
      for (const p of parts.filter((p) => p.free)) {
        const g = growBlock(img.data, W, H, toBox(p.text), ignore);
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
      const story = parts.filter((p) => p.kind !== "chat").map((p) => p.src).join("\n");
      for (const [key, value] of Object.entries(tl.glossary_add))
        if (!/^@|^[\p{Lu}\d_.-]{3,}$/u.test(key) || story.includes(key)) ctx.glossary[key] = value;
      for (const p of parts) p.en = byId[p.id]?.en ?? "";
      for (const [target, p] of merges) { target.text = union(target.text, p.text); target.layout = union(target.layout, p.layout); p.en = ""; }
      break;
    }

    for (const p of parts) {
      // text that is already English (a game UI line) stays as drawn
      if (!p.en?.trim() || p.en.trim().toLowerCase() === p.src.replace(/\s+/g, " ").trim().toLowerCase()) continue;
      const chatKind = p.kind === "chat";
      if (chatKind) p.en = p.en.replace(/\s+(?=[^\s:\n]{1,24}:\s)/g, "\n");
      ctx.previous.push({ src: p.src, en: p.en });
      const box = toBox([Math.max(0, p.text[0] - 8), Math.max(0, p.text[1] - 8), Math.min(W, p.text[2] + 8), Math.min(H, p.text[3] + 8)]);
      // colour: sampled right around the lettering; the padded box pokes past a curved bubble outline into art and its
      // median once picked a red dress, filling a missed bubble red. Flatness: judged on the padded box, so text over
      // busy art gets a solid box instead of a smeared "clean". Detected bubble interiors are always cleaned;
      // cleanBox keeps ink touching the box edge (outline, art), so cleaning the padded box is safe there.
      const { bg } = ringStats(img.data, W, H, toBox(p.text), ignore);
      const c = !p.free || ringStats(img.data, W, H, box, ignore).flat >= 0.85 ? cleanBox(img.data, W, H, box, bg, ignore) : null;
      const patch = c ? `data:image/jpeg;base64,${await env.jpeg(img, box)}` : undefined;
      const light = bg[0] * 0.3 + bg[1] * 0.59 + bg[2] * 0.11 > 128;
      const en = p.en;
      const lines = en.split("\n");
      // left-aligned message layout only for text that is actually "name: message" lines; the reader sometimes calls
      // an ordinary bubble "chat" (seen: a gasp in a speech bubble rendered left-aligned and overflowing)
      const chat = (chatKind ? lines.length >= 2 : lines.length >= 3) && lines.filter((l) => /^[^:]{1,24}:/.test(l)).length * 2 >= lines.length;
      // free text on an erased flat surface may spread a little past the original (English runs longer);
      // on a solid box it stays inside so it never covers art
      const a = p.free && patch && !chat
        ? toBox([Math.max(0, p.layout[0] - (p.layout[2] - p.layout[0]) * 0.08), Math.max(0, p.layout[1] - (p.layout[3] - p.layout[1]) * 0.35), Math.min(W, p.layout[2] + (p.layout[2] - p.layout[0]) * 0.08), Math.min(H, p.layout[3] + (p.layout[3] - p.layout[1]) * 0.35)])
        : p.free ? box : toBox(p.layout);
      units.push({ box, area: a, bg, fg: c?.ink ?? (light ? [0, 0, 0] : [255, 255, 255]), patch, en: chat ? en : en.replace(/\s*\n\s*/g, " "), src: p.src, kind: p.kind, chat });
    }
    ctx.previous.splice(0, Math.max(0, ctx.previous.length - 40));
    return units;
  };
}
