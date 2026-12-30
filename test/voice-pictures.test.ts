import { expect, test } from "bun:test";
import { analyzeImage, PICTURE_NOTE, VOICE_PROMPT_ID, VOICE_SYSTEM, VOICE_WAIT, type Env, type Img, type Reply, type Unit, type VoiceReply } from "../src/pipeline";
import { complete } from "../src/providers";
import { cropsOf } from "../src/pictures";
import { DEFAULTS, fontSpec, normalize, OPENROUTER_FREE, PROVIDER_IDS, PROVIDERS, voiceOf, type ProviderId, type Settings } from "../src/settings";
import { asFetch } from "./fetch-mock";

const config = (provider: ProviderId, keys: Partial<Record<ProviderId, string>>, pictures = false, fallback = false): Settings => normalize({
  ...DEFAULTS, provider, fallback, pictures,
  providers: Object.fromEntries(PROVIDER_IDS.map((id) => [id, { key: keys[id] ?? "", model: PROVIDERS[id].model }])) as Settings["providers"],
});
const response = (body: object) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const page = (boxes: number[] = [100, 100, 240, 160]): Img => {
  const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let i = 0; i < boxes.length; i += 4) for (let y = boxes[i + 1]! + 10; y < boxes[i + 3]! - 10; y++) for (let x = boxes[i]! + 10; x < boxes[i + 2]! - 10; x++) {
    const p = (y * width + x) * 4; data[p] = data[p + 1] = data[p + 2] = 0; data[p + 3] = 255;
  }
  return { data, width, height };
};
const freeText = (boxes: number[] = [100, 100, 240, 160]): Env["detect"] => async () => ({ labels: boxes.length / 4 === 1 ? [2] : Array(boxes.length / 4).fill(2), boxes, scores: Array(boxes.length / 4).fill(0.9) });
const oneBox = async (_img: Img, lang: string) => ({ text: lang === "auto" ? "latin\nHOLA" : "HOLA", ruby: [] });
const twoBoxes = async (img: Img, lang: string) => {
  const text = img.width > 180 ? "UNO" : "DOS";
  return { text: lang === "auto" ? `latin\n${text}` : text, ruby: [] };
};
const translation = (ids: number[], kind = "narration") => response({ choices: [{ message: { content: JSON.stringify({ items: ids.map((id) => ({ id, kind, en: `Line ${id}`, same_as: null })), glossary_add: {} }) } }] });
const voiceAnswer = (items: { id: number; voice: string }[]) => response({ choices: [{ message: { content: JSON.stringify({ items }) } }] });

const isVoiceRequest = (body: any) => body.messages?.[0]?.content === VOICE_SYSTEM;

test("the voice prompt is the measured one, word for word", () => {
  expect(VOICE_PROMPT_ID).toBe("11997de2");
  expect(VOICE_SYSTEM).toContain("You label the voice of each line of a manga page");
  expect(VOICE_WAIT).toBeGreaterThan(0);
});

test("the pictures switch off sends one text request and draws no picture", async () => {
  const real = globalThis.fetch;
  const calls: any[] = [];
  let pictures = 0;
  globalThis.fetch = asFetch(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    return isVoiceRequest(body) ? voiceAnswer([{ id: 1, voice: "cry" }]) : translation([1]);
  });
  try {
    const env: Env = { settings: config("clinepass", { clinepass: "k" }), detect: freeText(), ocr: oneBox, patch: async () => "AA==", log() {}, pictures: async () => { pictures++; return ["aW1n"]; } };
    const [unit] = await (await analyzeImage(env, page())).translate({ previous: [], glossary: {} });
    expect(calls).toHaveLength(1);
    expect(typeof calls[0].messages[1].content).toBe("string");
    expect(pictures).toBe(0);
    expect(unit?.voice).toBeUndefined();
  } finally { globalThis.fetch = real; }
});

test("the switch on sends one picture per panel holding an item and labels each line's voice", async () => {
  const real = globalThis.fetch;
  const calls: any[] = [];
  let drawn: { items: { id: number; box: unknown }[]; panels: unknown[] } | undefined;
  const frames = [{ x1: 0, y1: 0, x2: 280, y2: 600 }, { x1: 280, y1: 0, x2: 720, y2: 600 }, { x1: 0, y1: 600, x2: 720, y2: 600 }];
  globalThis.fetch = asFetch(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    if (!isVoiceRequest(body)) return translation([1, 2]);
    const items = JSON.parse(body.messages[1].content[0].text).items as { id: number; src: string }[];
    return voiceAnswer(items.map((i) => ({ id: i.id, voice: i.src === "DOS" ? "cry" : "monster" })));
  });
  try {
    const env: Env = {
      settings: config("clinepass", { clinepass: "k" }, true), detect: freeText([100, 100, 200, 160, 300, 100, 520, 160]),
      panels: async () => frames, ocr: twoBoxes, patch: async () => "AA==", log() {},
      pictures: async (img, items, panels) => { drawn = { items, panels }; return cropsOf(img.width, img.height, items, panels).map(() => "aW1n"); },
    };
    const units = await (await analyzeImage(env, page([100, 100, 200, 160, 300, 100, 520, 160]))).translate({ previous: [], glossary: {} });
    expect(calls).toHaveLength(2);
    const voiceReq = calls.find(isVoiceRequest), said = calls.find((c) => !isVoiceRequest(c));
    expect(said.messages[0].content).toEndWith(PICTURE_NOTE);
    expect(said.messages[1].content.slice(1)).toEqual(voiceReq.messages[1].content.slice(1)); // the translation gets the same pictures
    expect(voiceReq.messages[0].content).toBe(VOICE_SYSTEM);
    expect(voiceReq.messages[1].content).toHaveLength(3); // text + one picture per panel holding an item
    expect(voiceReq.messages[1].content.slice(1).map((p: any) => p.image_url.url)).toEqual(["data:image/jpeg;base64,aW1n", "data:image/jpeg;base64,aW1n"]);
    expect(voiceReq.messages[1].content[0].text).toMatch(/^\{"items": \[\{"id": \d+, "where": "free", "src": "[A-Z]+"\}, \{"id": \d+, "where": "free", "src": "[A-Z]+"\}\]\}$/);
    expect(drawn?.panels).toHaveLength(3);
    expect([...(drawn?.panels ?? [])].sort((a, b) => (a as { x1: number }).x1 - (b as { x1: number }).x1)).toEqual([...frames].sort((a, b) => a.x1 - b.x1));
    expect(drawn?.items).toHaveLength(2);
    const bySrc = Object.fromEntries(units.map((u) => [u.src, u]));
    expect([bySrc.DOS?.voice, bySrc.UNO?.voice]).toEqual(["cry", "monster"]);
    expect([voiceOf(bySrc.DOS!), voiceOf(bySrc.UNO!)]).toEqual(["cry", "monster"]);
    expect(fontSpec(DEFAULTS.voices.cry, [])).toMatchObject({ label: "Shantell Sans", stack: "TLSH,TLCN,TLPH", caps: true, weight: 800, lh: 0.71 + 0.37 });
    expect(fontSpec(DEFAULTS.voices.monster, [])).toMatchObject({ label: "Almendra", stack: "TLAL,TLCN,TLPH", caps: true, weight: 700, lh: 0.66 + 0.37 });
  } finally { globalThis.fetch = real; }
});

test("without panels the whole page is one picture, and the user message matches the measured json.dumps", async () => {
  const real = globalThis.fetch;
  const calls: any[] = [];
  let drawnPanels: unknown[] | undefined;
  globalThis.fetch = asFetch(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    return isVoiceRequest(body) ? voiceAnswer([{ id: 1, voice: "cry" }]) : translation([1]);
  });
  try {
    const env: Env = {
      settings: config("clinepass", { clinepass: "k" }, true), detect: freeText(), ocr: oneBox, patch: async () => "AA==", log() {},
      pictures: async (_img, _items, panels) => { drawnPanels = panels; return ["aW1n"]; },
    };
    await (await analyzeImage(env, page())).translate({ previous: [], glossary: {} });
    expect(drawnPanels).toEqual([{ x1: 0, y1: 0, x2: 720, y2: 600 }]);
    expect(calls.find(isVoiceRequest).messages[1].content[0].text).toBe('{"items": [{"id": 1, "where": "free", "src": "HOLA"}]}');
  } finally { globalThis.fetch = real; }
});

test("a webtoon strip sends no picture, whose text would be too small to read", async () => {
  const real = globalThis.fetch;
  let asked = 0, drawn = 0;
  globalThis.fetch = asFetch(async (_url: unknown, init?: RequestInit) => { asked += +isVoiceRequest(JSON.parse(String(init?.body))); return translation([1]); });
  try {
    let seen = 0; const once = freeText(); // the one text, not a stamp in every slice
    const one = page(), tall = { width: 720, height: 3600, data: new Uint8ClampedArray(720 * 3600 * 4).fill(255) };
    tall.data.set(one.data);
    const env: Env = { settings: config("clinepass", { clinepass: "k" }, true), detect: async (...of: Parameters<typeof once>) => (seen++ ? { labels: [], boxes: [], scores: [] } : once(...of)), ocr: oneBox, patch: async () => "AA==", log() {}, pictures: async () => { drawn++; return ["aW1n"]; } };
    const units = await (await analyzeImage(env, tall)).translate({ previous: [], glossary: {} });
    expect([units.length > 0, asked, drawn]).toEqual([true, 0, 0]);
  } finally { globalThis.fetch = real; }
});

test("a failed, malformed or late voice answer changes nothing and never fails or delays the page", async () => {
  const real = globalThis.fetch, realSet = globalThis.setTimeout;
  const waits: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    waits.push(ms ?? 0);
    return realSet(fn, ms === VOICE_WAIT ? 0 : ms, ...args);
  }) as typeof setTimeout;
  const run = async (answer: (init?: RequestInit) => Response | Promise<Response>) => {
    globalThis.fetch = asFetch(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return isVoiceRequest(body) ? answer(init) : translation([1]);
    });
    const env: Env = {
      settings: config("clinepass", { clinepass: "k", openrouter: "or" }, true, true), detect: freeText(), ocr: oneBox, patch: async () => "AA==", log() {},
      pictures: async () => ["aW1n"],
    };
    const started = Date.now();
    const [unit] = await (await analyzeImage(env, page())).translate({ previous: [], glossary: {} });
    return { unit, ms: Date.now() - started };
  };
  try {
    for (const answer of [
      () => response({ error: { message: "server error" } }),
      () => new Response(JSON.stringify({ error: { message: "server error" } }), { status: 500 }),
      () => response({ choices: [{ message: { content: "not json" } }] }),
    ]) {
      const r = await run(answer);
      expect(r.unit?.en).toBe("Line 1");
      expect(r.unit?.voice).toBeUndefined();
      expect(r.ms).toBeLessThan(500);
    }
    // a voice request that never answers is cut at VOICE_WAIT
    const never = await run((init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    expect(never.unit?.en).toBe("Line 1");
    expect(never.unit?.voice).toBeUndefined();
    expect(waits).toContain(VOICE_WAIT);
    // an answer that arrives after the wait is ignored too
    let release: ((r: Response) => void) | undefined;
    const late = await run(() => new Promise<Response>((resolve) => { release = resolve; }));
    expect(late.unit?.en).toBe("Line 1");
    expect(late.unit?.voice).toBeUndefined();
    release?.(voiceAnswer([{ id: 1, voice: "cry" }]));
    await new Promise((resolve) => realSet(resolve, 20));
    expect(late.unit?.voice).toBeUndefined();
  } finally { globalThis.fetch = real; globalThis.setTimeout = realSet; }
});

test("a stored voice answer is reused without asking or drawing again; translate again asks again", async () => {
  const real = globalThis.fetch;
  let pictures = 0, voiceCalls = 0;
  const translations = new Map<string, Reply>(), voices = new Map<string, VoiceReply>(), voiceKeys: string[] = [];
  const replies: NonNullable<Env["replies"]> = {
    get: async (k) => translations.get(k), set: async (k, r) => { translations.set(k, r); },
    getVoice: async (k) => voices.get(k), setVoice: async (k, r) => { voiceKeys.push(k); voices.set(k, r); },
  };
  globalThis.fetch = asFetch(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (isVoiceRequest(body)) { voiceCalls++; return voiceAnswer([{ id: 1, voice: "monster" }]); }
    return translation([1]);
  });
  const env = (temperature?: number): Env => ({
    settings: config("clinepass", { clinepass: "k" }, true), detect: freeText(), ocr: oneBox, patch: async () => "AA==", log() {}, replies, temperature,
    pictures: async () => { pictures++; return ["aW1n"]; },
  });
  try {
    const first = (await (await analyzeImage(env(), page())).translate({ previous: [], glossary: {} }))[0]!;
    expect(first.voice).toBe("monster");
    expect([pictures, voiceCalls]).toEqual([1, 1]);
    expect(voiceKeys[0]).toStartWith(`voice:${VOICE_PROMPT_ID}:`);
    const second = (await (await analyzeImage(env(), page())).translate({ previous: [], glossary: {} }))[0]!;
    expect(second.voice).toBe("monster");
    expect([pictures, voiceCalls]).toEqual([1, 1]); // no picture and no provider call again
    const again = (await (await analyzeImage(env(0.7), page())).translate({ previous: [], glossary: {} }))[0]!;
    expect(again.voice).toBe("monster");
    expect([pictures, voiceCalls]).toEqual([2, 2]); // translate again asks again
    expect([translations.size, voices.size]).toEqual([1, 1]);
  } finally { globalThis.fetch = real; }
});

test("the typed voice sets sign and chat lines in Courier Prime as written, while device and sound effects keep no voice", async () => {
  const real = globalThis.fetch;
  const run = async (opts: { kinds: string[]; voices: string[]; boxes?: number[]; detect?: Env["detect"]; ocr?: Env["ocr"] }) => {
    globalThis.fetch = asFetch(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (!isVoiceRequest(body)) return response({ choices: [{ message: { content: JSON.stringify({ items: opts.kinds.map((kind, i) => ({ id: i + 1, kind, en: `Line ${i + 1}`, same_as: null })), glossary_add: {} }) } }] });
      return voiceAnswer(opts.voices.map((voice, i) => ({ id: i + 1, voice })));
    });
    const boxes = opts.boxes ?? [100, 100, 240, 160];
    const env: Env = {
      settings: config("clinepass", { clinepass: "k" }, true), detect: opts.detect ?? freeText(boxes), ocr: opts.ocr ?? (boxes.length > 4 ? twoBoxes : oneBox),
      patch: async () => "AA==", log() {}, pictures: async () => ["aW1n"],
    };
    return (await analyzeImage(env, page(boxes))).translate({ previous: [], glossary: {} });
  };
  try {
    const units = await run({ kinds: ["sign", "chat"], voices: ["typed", "typed"], boxes: [100, 100, 200, 160, 300, 100, 520, 160] });
    expect(units.map((u) => [u.kind, u.voice])).toEqual([["sign", "typed"], ["chat", "typed"]]);
    expect(fontSpec(DEFAULTS.voices.typed, [])).toMatchObject({ label: "Courier Prime", stack: "TLCP,TLCN,TLPH", caps: false, weight: 700, lh: 0.58 + 0.20 + 0.37 });
    const device = await run({ kinds: ["chat"], voices: ["device"] });
    expect(device[0]?.voice).toBeUndefined();
    const bubble = async () => ({ labels: [0, 1], boxes: [60, 60, 300, 200, 100, 100, 240, 160], scores: [0.9, 0.9] });
    const sfx = await run({ kinds: ["sfx"], voices: ["typed"], detect: bubble });
    expect(sfx[0]?.kind).toBe("shout");
    expect(sfx[0]?.voice).toBeUndefined();
  } finally { globalThis.fetch = real; }
});

test("panel crops: one per panel that holds an item, the whole page for items in no panel", () => {
  const panels = [{ x1: 0, y1: 0, x2: 260, y2: 300 }, { x1: 260, y1: 0, x2: 520, y2: 300 }, { x1: 520, y1: 0, x2: 720, y2: 300 }];
  const items = [{ box: { x1: 100, y1: 100, x2: 200, y2: 160 } }, { box: { x1: 300, y1: 100, x2: 510, y2: 160 } }, { box: { x1: 600, y1: 400, x2: 680, y2: 460 } }];
  const crops = cropsOf(720, 600, items, panels);
  expect(crops).toEqual([
    { x1: 0, y1: 0, x2: 720, y2: 600 }, // the item in no panel shares one whole-page picture (sorted first)
    { x1: 0, y1: 0, x2: 260, y2: 300 },
    { x1: 260, y1: 0, x2: 534, y2: 300 }, // the second panel grown over its item
  ]);
});

test("each provider style carries JPEG images in its own shape while requests without images stay unchanged", async () => {
  const real = globalThis.fetch;
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const route = (url: string) => {
    const host = new URL(url).hostname;
    if (host === "api.anthropic.com") return response({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
    if (host === "generativelanguage.googleapis.com") return url.includes(":generateContent") ? response({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }) : response({ choices: [{ message: { content: "ok" } }] });
    return response({ choices: [{ message: { content: "ok" } }] });
  };
  globalThis.fetch = asFetch(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body) });
    return route(String(url));
  });
  const ask = async (s: Settings, images?: string[]) => {
    calls.length = 0;
    expect(await complete(s, "sys", "usr", (t) => t, () => {}, undefined, undefined, images)).toBe("ok");
    return calls[0]!;
  };
  try {
    const own = (id: ProviderId, model: string) => normalize({ ...DEFAULTS, provider: id, fallback: false, pictures: false, providers: { ...DEFAULTS.providers, [id]: { key: "k", model } } });
    const cline = own("clinepass", "cline-fmt-test"), claude = own("claude", "claude-fmt-test"), gemini = own("gemini", "gemini-fmt-test");
    const pic = ["aW1n", "aW1nMg=="];
    // OpenAI style, streamed either way; with images the image_url data URLs come after the text part
    expect((await ask(cline)).body).toBe('{"model":"cline-fmt-test","temperature":0,"reasoning":{"enabled":false},"messages":[{"role":"system","content":"sys"},{"role":"user","content":"usr"}],"stream":true}');
    const oa = await ask(cline, pic);
    expect(oa.body).toBe('{"model":"cline-fmt-test","temperature":0,"reasoning":{"enabled":false},"messages":[{"role":"system","content":"sys"},{"role":"user","content":[{"type":"text","text":"usr"},{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,aW1n"}},{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,aW1nMg=="}}]}],"stream":true}');
    // Claude style: base64 image blocks after the text block; without images the content stays the string
    expect((await ask(claude)).body).toBe('{"model":"claude-fmt-test","max_tokens":8192,"system":"sys","messages":[{"role":"user","content":"usr"}],"thinking":{"type":"disabled"},"stream":true}');
    const cl = await ask(claude, pic);
    expect(cl.body).toBe('{"model":"claude-fmt-test","max_tokens":8192,"system":"sys","messages":[{"role":"user","content":[{"type":"text","text":"usr"},{"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"aW1n"}},{"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"aW1nMg=="}}]}],"thinking":{"type":"disabled"},"stream":true}');
    // Gemini style: inlineData parts on the native API; without images the OpenAI-compatible shape stays
    const g0 = await ask(gemini);
    expect(g0.url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect(g0.body).toBe('{"model":"gemini-fmt-test","temperature":0,"reasoning_effort":"minimal","messages":[{"role":"system","content":"sys"},{"role":"user","content":"usr"}],"stream":true}');
    const gm = await ask(gemini, pic);
    expect(gm.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-fmt-test:generateContent");
    expect(gm.headers["x-goog-api-key"]).toBe("k");
    expect(gm.body).toBe('{"systemInstruction":{"parts":[{"text":"sys"}]},"contents":[{"role":"user","parts":[{"text":"usr"},{"inlineData":{"mimeType":"image/jpeg","data":"aW1n"}},{"inlineData":{"mimeType":"image/jpeg","data":"aW1nMg=="}}]}],"generationConfig":{"temperature":0}}');
  } finally { globalThis.fetch = real; }
});

test("a model that refuses pictures is remembered per provider and model; OpenRouter Free never gets pictures", async () => {
  const real = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = asFetch(async (url: string | URL | Request, init?: RequestInit) => {
    const host = new URL(String(url)).hostname;
    calls.push(host);
    if (host === "api.cline.bot") return new Response(JSON.stringify({ error: { message: "This model does not support image input" } }), { status: 400 });
    if (host === "openrouter.ai") return response({ choices: [{ message: { content: "ok" } }] });
    return response({ error: { message: "unexpected" } });
  });
  try {
    const s = normalize({ ...DEFAULTS, provider: "clinepass", fallback: true, pictures: true,
      providers: { ...DEFAULTS.providers, clinepass: { key: "k", model: "refuses-images-test" }, openrouter: { key: "o", model: PROVIDERS.openrouter.model } } });
    expect(await complete(s, "s", "u", (t) => t, () => {}, undefined, undefined, ["aW1n"])).toBe("ok");
    expect(calls).toEqual(["api.cline.bot", "openrouter.ai"]);
    calls.length = 0;
    expect(await complete(s, "s", "u", (t) => t, () => {}, undefined, undefined, ["aW1n"])).toBe("ok");
    expect(calls).toEqual(["openrouter.ai"]); // remembered until restart: no request goes to the refusing model
    calls.length = 0;
    const free = normalize({ ...DEFAULTS, provider: "openrouter", fallback: false, pictures: true, providers: { ...DEFAULTS.providers, openrouter: { key: "o", model: OPENROUTER_FREE } } });
    await expect(complete(free, "s", "u", (t) => t, () => {}, undefined, undefined, ["aW1n"])).rejects.toThrow();
    expect(calls).toEqual([]);
  } finally { globalThis.fetch = real; }
});

test("a translation whose pictures are refused, filtered or answered badly is asked again without them, at once and of the same provider", async () => {
  const real = globalThis.fetch;
  const bad = [
    () => new Response(JSON.stringify({ error: { message: "This model does not support image input" } }), { status: 400 }),
    () => new Response(JSON.stringify({ error: { message: "blocked by the content policy" } }), { status: 400 }),
    () => response({ choices: [{ message: { content: "" } }] }),
    () => response({ choices: [{ message: { content: "not json" } }] }),
  ];
  const run = async (s: Settings, answer: () => Response, images: string[] = ["aW1n"]) => {
    const asked: string[] = [], started = Date.now();
    globalThis.fetch = asFetch(async (url: string | URL | Request, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body)), pics = Array.isArray(b.messages[1].content);
      asked.push(`${new URL(String(url)).hostname} ${pics ? "pictures" : "text"} ${b.messages[0].content}`);
      return pics ? answer() : response({ choices: [{ message: { content: "1" } }] });
    });
    expect(await complete(s, "s", "u", (t) => JSON.parse(t), () => {}, undefined, undefined, images, undefined, "+note")).toBe(1);
    expect(Date.now() - started).toBeLessThan(1000);
    return asked;
  };
  const set = (model: string, fallback: boolean) => normalize({ ...DEFAULTS, provider: "clinepass", fallback, providers: { ...DEFAULTS.providers, clinepass: { key: "k", model }, openrouter: { key: "o", model: PROVIDERS.openrouter.model } } });
  try {
    for (const fallback of [false, true]) for (const [i, answer] of bad.entries())
      expect(await run(set(`optional-${fallback}-${i}`, fallback), answer)).toEqual(["api.cline.bot pictures s+note", "api.cline.bot text s"]);
    expect(await run(set("optional-false-0", false), bad[0]!)).toEqual(["api.cline.bot text s"]); // a model that takes none is remembered
    expect(await run(set("optional-false-1", false), bad[1]!)).toHaveLength(2); // one page's refusal is not
    const big = () => new Response(JSON.stringify({ error: { message: "image dimensions exceed the supported maximum" } }), { status: 400 });
    for (let i = 0; i < 2; i++) expect(await run(set("optional-big", false), big)).toHaveLength(2); // nor is one picture too large
    for (const model of [OPENROUTER_FREE, "openrouter/free"]) {
      const free = normalize({ ...DEFAULTS, provider: "openrouter", fallback: false, providers: { ...DEFAULTS.providers, openrouter: { key: "o", model } } });
      expect(await run(free, bad[0]!)).toEqual(["openrouter.ai text s"]);
    }
    expect(await run(set("optional-none", false), bad[0]!, [])).toEqual(["api.cline.bot text s"]);
  } finally { globalThis.fetch = real; }
});

test("a request over a limit is asked again without its pictures, after the usual wait", async () => {
  const real = globalThis.fetch, realSet = globalThis.setTimeout, waits: number[] = [], asked: string[] = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => { waits.push(ms ?? 0); return realSet(fn, ms === 4000 ? 0 : ms, ...args); }) as typeof setTimeout;
  globalThis.fetch = asFetch(async (_url: unknown, init?: RequestInit) => {
    const pics = Array.isArray(JSON.parse(String(init?.body)).messages[1].content);
    asked.push(pics ? "pictures" : "text");
    return pics ? new Response(JSON.stringify({ error: { message: "too many image tokens per minute" } }), { status: 429 }) : response({ choices: [{ message: { content: "1" } }] });
  });
  try {
    expect(await complete(config("clinepass", { clinepass: "k" }), "s", "u", (t) => JSON.parse(t), () => {}, undefined, undefined, ["aW1n"], undefined, "+note")).toBe(1);
    expect(asked).toEqual(["pictures", "text"]);
    expect(waits).toContain(4000);
  } finally { globalThis.fetch = real; globalThis.setTimeout = realSet; }
});

test("no picture is sent once the switch is off, and a defective reply is corrected without pictures", async () => {
  const real = globalThis.fetch, calls: any[] = [];
  let on = true, defective = false;
  globalThis.fetch = asFetch(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)); calls.push(body);
    if (isVoiceRequest(body)) return voiceAnswer([{ id: 1, voice: "cry" }]);
    return defective && Array.isArray(body.messages[1].content) ? translation([]) : translation([1]);
  });
  const sent = () => calls.filter((c) => !isVoiceRequest(c)).map((c) => (Array.isArray(c.messages[1].content) ? "pictures" : "text"));
  const env: Env = { settings: config("clinepass", { clinepass: "k" }, true), detect: freeText(), ocr: oneBox, patch: async () => "AA==", log() {}, pictures: async () => ["aW1n"], picturesOn: async () => on };
  try {
    const waiting = await analyzeImage(env, page());
    on = false; // turned off while the page waits for its translation
    expect((await waiting.translate({ previous: [], glossary: {} }))[0]?.en).toBe("Line 1");
    expect(sent()).toEqual(["text"]);
    calls.length = 0; on = true; defective = true;
    expect((await (await analyzeImage(env, page())).translate({ previous: [], glossary: {} }))[0]?.en).toBe("Line 1");
    expect(sent()).toEqual(["pictures", "text"]);
  } finally { globalThis.fetch = real; }
});
test("pictures that cannot be drawn leave a plain text translation", async () => {
  const real = globalThis.fetch, calls: any[] = [];
  globalThis.fetch = asFetch(async (_url: unknown, init?: RequestInit) => { calls.push(JSON.parse(String(init?.body))); return translation([1]); });
  try {
    const env: Env = { settings: config("clinepass", { clinepass: "k" }, true), detect: freeText(), ocr: oneBox, patch: async () => "AA==", log() {}, pictures: async () => { throw new Error("no canvas"); } };
    const [unit] = await (await analyzeImage(env, page())).translate({ previous: [], glossary: {} });
    expect(unit?.en).toBe("Line 1");
    expect(calls.map((c) => typeof c.messages[1].content)).toEqual(["string"]);
  } finally { globalThis.fetch = real; }
});

test("a picture request is never hedged", async () => {
  const real = globalThis.fetch, realSet = globalThis.setTimeout;
  const timers: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => { timers.push(ms ?? 0); return ms === 4000 ? 1 as unknown as ReturnType<typeof setTimeout> : realSet(fn, ms, ...args); }) as typeof setTimeout;
  let n = 0;
  globalThis.fetch = asFetch(() => { n++; return new Promise<Response>((resolve) => realSet(() => resolve(response({ choices: [{ message: { content: "ok" } }] })), 5)); });
  try {
    expect(await complete(config("clinepass", { clinepass: "k" }), "s", "u", (t) => t, () => {}, undefined, undefined, ["aW1n"])).toBe("ok");
    expect(n).toBe(1);
    expect(timers.filter((ms) => ms === 4000)).toHaveLength(0);
  } finally { globalThis.fetch = real; globalThis.setTimeout = realSet; }
});
