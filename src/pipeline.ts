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
  /** base64 JPEG (no data: prefix) of `box` of `img`, with optional red outlines (image coords) */
  jpeg(img: Img, box: Box, outlines?: Box[]): Promise<string>;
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
const json = (s: string) => JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1));
const KINDS = "speech|thought|shout|whisper|narration|system|handwritten|sign|sfx|chat|watermark|none";
const isCredit = (s: string) => /(?:https?:\/\/|www\.|discord(?:\.gg)?|patreon|(?:translation|translator|traduc(?:ción|ido|tor)|scanlation|typeset|cleaner|proofread|raw provider)\s*:)/iu.test(s);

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
async function vlm(env: Env, content: unknown[], maxTokens = 3000): Promise<string> {
  let lastError = "no reader model configured";
  for (const model of env.settings.reader.split(",").map((s) => s.trim()).filter(Boolean)) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${env.settings.orKey}`, "Content-Type": "application/json" },
          // reasoning off: with it on, the reader thought for 2.7k tokens and answered nothing
          body: JSON.stringify({ model, temperature: 0.1, max_tokens: maxTokens, reasoning: { enabled: false }, messages: [{ role: "user", content }] }),
        });
        const body = (await r.json()) as { error?: { code?: number }; choices?: { message?: { content?: string } }[] };
        if (body.error) {
          lastError = JSON.stringify(body.error).slice(0, 200);
          if (Number(body.error.code) !== 429) break;
          throw new Error(lastError);
        }
        const answer = body.choices?.[0]?.message?.content;
        if (!answer) throw new Error("empty response");
        return answer;
      } catch (e) {
        lastError = String(e instanceof Error ? e.message : e);
        if (!attempt) { env.log(`reader ${model} failed, retrying`); await new Promise((res) => setTimeout(res, 5_000)); }
      }
    }
    env.log(`reader ${model} failed, trying fallback`);
  }
  throw new Error(`reader: ${lastError}`);
}
const img64 = (b64: string) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } });

async function read(env: Env, img: Img, chunk: B, regions: Det[]): Promise<{ items: Read[]; unmarked: (Read & { bbox_2d: number[] })[] }> {
  const context = await env.jpeg(img, toBox(chunk), regions.map((d) => toBox(d.box)));
  const crops = await Promise.all(regions.map((d) => env.jpeg(img, toBox([d.box[0] - 6, d.box[1] - 6, d.box[2] + 6, d.box[3] + 6]))));
  const N = regions.length;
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
  for (const crop of crops) {
    const r = json(await vlm(env, [{ type: "text", text: `Read the webtoon text in this image exactly as written, keep line breaks. JSON only: {"kind":"${KINDS}","src":"..."}` }, img64(crop)], 800));
    items.push({ kind: r.kind ?? "none", src: r.src ?? "" });
  }
  return { items, unmarked: [] };
}

async function translate(env: Env, parts: Part[], ctx: Context): Promise<{ items: TlItem[]; glossary_add: Record<string, string> }> {
  const system = `You translate webtoon text (Korean or Spanish) into natural, concise English, like a good scanlation.
- Sentence case, never ALL CAPS. Keep honorifics (-ssi, hyung, noona, oppa, sunbae) where natural.
- Chat messages: one message per line (separate lines with \n). Keep usernames, @handles and emotes unchanged; translate only the message.
- Never add chat usernames, handles, groups, sites, or credits to the glossary.
- Narration must be especially concise so it fits the original line.
- sfx: an English onomatopoeia.
- Keep it short enough to fit the original space.
- Items marked "continues": true sit directly below the previous item, as the next line(s) of the same text block. If such an item continues the previous item's sentence, put the whole translation on the first id and give the continuing items "en": "" and "same_as": <that first id>. Never use same_as on an item without "continues": true (it is somewhere else on the page).
Input JSON: {"glossary":{...},"previous":[{"src","en"}],"items":[{"id","kind","src","continues"?}]}
Output JSON only: {"items":[{"id":1,"en":"...","same_as":null}],"glossary_add":{"<name as written in source>":"<English spelling; gender; how others address them>"}}`;
  const user = JSON.stringify({ glossary: ctx.glossary, previous: ctx.previous.slice(-40), items: parts.map(({ id, kind, src, continues }) => ({ id, kind, src, ...(continues ? { continues } : {}) })) });
  const cline = !!env.settings.clineKey;
  const r = await fetch(cline ? "https://api.cline.bot/api/v1/chat/completions" : "https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${cline ? env.settings.clineKey : env.settings.orKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: cline ? env.settings.translator : env.settings.reader.split(",")[0]!.trim(), temperature: 0.2,
      ...(cline ? {} : { reasoning: { enabled: false } }),
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    }),
  });
  // Cline wraps the completion as {data: …}; OpenRouter returns it bare
  type Completion = { choices?: { message?: { content?: string } }[] };
  const body = (await r.json()) as Completion & { data?: Completion; error?: unknown };
  if (body.error) throw new Error(`translator: ${JSON.stringify(body.error).slice(0, 200)}`);
  const out = json((body.data ?? body).choices?.[0]?.message?.content ?? "{}");
  return { items: out.items ?? [], glossary_add: out.glossary_add ?? {} };
}

/** Translate every text region of one image. `ctx` (previous lines + glossary) is read and extended. */
export async function translateImage(env: Env, img: Img, ctx: Context): Promise<Unit[]> {
  const W = img.width, H = img.height;
  const cuts = planCuts(gutterRows(img.data, W, H), H);
  const chunks: B[] = [];
  for (let k = 0; k < cuts.length - 1; k++) chunks.push([0, cuts[k]!, W, cuts[k + 1]!]);
  const dets: Det[][] = [];
  for (const c of chunks) dets.push(await detectChunk(env, img, c[1], c[3]));

  // Repeated narrow text is a watermark. Edge stamps need three matches; middle-page stamps need four to avoid
  // mistaking similarly sized dialogue boxes for credits. Keep exact middle boxes and full-height edge bands.
  const sig = (b: B) => `${Math.round((b[0] / W) * 20)},${Math.round((b[2] / W) * 20)},${Math.round(((b[3] - b[1]) / W) * 5)}`;
  const atEdge = (b: B) => b[0] < W * 0.12 || b[2] > W * 0.88;
  const stampShape = (b: B) => b[2] - b[0] < W * (atEdge(b) ? 0.4 : 0.25);
  const sigCount: Record<string, number> = {};
  for (const d of dets.flat()) if (d.cls !== 0 && stampShape(d.box)) sigCount[sig(d.box)] = (sigCount[sig(d.box)] ?? 0) + 1;
  const isWatermark = (d: Det) => d.cls !== 0 && stampShape(d.box) && sigCount[sig(d.box)]! >= (atEdge(d.box) ? 3 : 4);
  const wm = dets.flat().filter(isWatermark).map((d) => d.box);
  const ignore: Box[] = wm.map(toBox);
  for (const side of [wm.filter((b) => b[0] < W * 0.12), wm.filter((b) => b[2] > W * 0.88)])
    if (side.length) ignore.push({ x1: Math.max(0, Math.round(Math.min(...side.map((b) => b[0])) - 4)), y1: 0, x2: Math.min(W, Math.round(Math.max(...side.map((b) => b[2])) + 4)), y2: H });

  const units: Unit[] = [];
  let nextId = 1;
  for (const [k, chunk] of chunks.entries()) {
    const bubbles = dets[k]!.filter((d) => d.cls === 0);
    const regions = dets[k]!.filter((d) => d.cls !== 0 && !isWatermark(d)).sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
    const rd = await read(env, img, chunk, regions);

    // parts: lines inside one bubble become one part; free text stays per line (the translator may merge via same_as)
    const parts: Part[] = [];
    const byBubble: Record<number, Part> = {};
    const add = (text: B, r: Read) => {
      if (r.kind === "watermark" || r.kind === "none" || !r.src?.trim() || isCredit(r.src)) return;
      const cx = (text[0] + text[2]) / 2, cy = (text[1] + text[3]) / 2;
      const bi = bubbles.findIndex((b) => cx > b.box[0] && cx < b.box[2] && cy > b.box[1] && cy < b.box[3]);
      if (bi >= 0 && byBubble[bi]) { const p = byBubble[bi]; p.text = union(p.text, text); p.src += "\n" + r.src; return; }
      const b = bi >= 0 ? bubbles[bi]!.box : null;
      const layout: B = b ? [b[0] + (b[2] - b[0]) * 0.12, b[1] + (b[3] - b[1]) * 0.12, b[2] - (b[2] - b[0]) * 0.12, b[3] - (b[3] - b[1]) * 0.12] : text;
      const p: Part = { id: nextId++, kind: r.kind, src: r.src, text, layout, free: !b };
      parts.push(p);
      if (bi >= 0) byBubble[bi] = p;
    };
    rd.items.forEach((r, i) => regions[i] && add(regions[i]!.box, r));
    const ch = chunk[3] - chunk[1];
    for (const u of rd.unmarked) {
      if (u.kind === "watermark" || u.kind === "none" || !Array.isArray(u.bbox_2d)) continue;
      const [x1, y1, x2, y2] = u.bbox_2d.map((v, j) => (v / 1000) * (j % 2 ? ch : W) + (j % 2 ? chunk[1] : 0)) as B;
      const coarse = toBox([x1, y1, x2, y2]);
      const s = snapBox(img.data, W, H, coarse, ignore);
      if (s) add([s.x1, s.y1, s.x2, s.y2], u);
      else if (u.kind === "sfx" && area([x1, y1, x2, y2]) < W * ch * 0.08) add([coarse.x1, coarse.y1, coarse.x2, coarse.y2], u);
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
      p.continues = p.text[1] - q.text[3] < lineH && xOverlap > 0.3 * Math.min(q.text[2] - q.text[0], p.text[2] - p.text[0]);
    }
    if (!parts.length) continue;

    // translate; merges only along an unbroken "continues" chain (the translator once joined blocks on opposite
    // sides of an art panel), otherwise retry once
    for (let attempt = 0; attempt < 2; attempt++) {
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
      if (!p.en?.trim()) continue;
      const chatKind = p.kind === "chat";
      if (chatKind) p.en = p.en.replace(/\s+(?=[^\s:\n]{1,24}:\s)/g, "\n");
      ctx.previous.push({ src: p.src, en: p.en });
      const box = toBox([Math.max(0, p.text[0] - 8), Math.max(0, p.text[1] - 8), Math.min(W, p.text[2] + 8), Math.min(H, p.text[3] + 8)]);
      const { bg, flat } = ringStats(img.data, W, H, box, ignore);
      // flat surface: erase in place and ship the cleaned pixels; otherwise a solid box in the surface color
      const c = flat >= 0.85 ? cleanBox(img.data, W, H, box, bg, ignore) : null;
      const patch = c ? `data:image/jpeg;base64,${await env.jpeg(img, box)}` : undefined;
      const light = bg[0] * 0.3 + bg[1] * 0.59 + bg[2] * 0.11 > 128;
      const en = p.en;
      const lines = en.split("\n");
      const chat = chatKind || lines.length >= 3 && lines.filter((l) => /^[^:]{1,24}:/.test(l)).length * 2 >= lines.length;
      // free text on an erased flat surface may spread a little past the original (English runs longer);
      // on a solid box it stays inside so it never covers art
      const a = p.free && patch && !chat
        ? toBox([Math.max(0, p.layout[0] - (p.layout[2] - p.layout[0]) * 0.08), Math.max(0, p.layout[1] - (p.layout[3] - p.layout[1]) * 0.35), Math.min(W, p.layout[2] + (p.layout[2] - p.layout[0]) * 0.08), Math.min(H, p.layout[3] + (p.layout[3] - p.layout[1]) * 0.35)])
        : p.free ? box : toBox(p.layout);
      units.push({ box, area: a, bg, fg: c?.ink ?? (light ? [0, 0, 0] : [255, 255, 255]), patch, en: chat ? en : en.replace(/\s*\n\s*/g, " "), src: p.src, kind: p.kind, chat });
    }
  }
  ctx.previous.splice(0, Math.max(0, ctx.previous.length - 40));
  return units;
}
