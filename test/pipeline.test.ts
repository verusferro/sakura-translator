import { expect, test } from "bun:test";
import { analyzeImage, type Context, type Env, type Img, type Settings } from "../src/pipeline";
import { siteKey } from "../src/settings";

const settings: Settings = { orKey: "", clineKey: "test", translator: "cline-pass/test" };
const response = (body: object) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const image = (busy = false): Img => {
  const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4, v = busy ? (x * 17 + y * 31) % 256 : 255;
    data[i] = data[i + 1] = data[i + 2] = v; data[i + 3] = 255;
  }
  if (!busy) for (let y = 110; y < 150; y++) for (let x = 110; x < 230; x++) {
    const i = (y * width + x) * 4; data[i] = data[i + 1] = data[i + 2] = 0;
  }
  return { data, width, height };
};
const freeText = async () => ({ labels: [2], boxes: [100, 100, 240, 160], scores: [0.9] });
const inBubble = async () => ({ labels: [0, 1], boxes: [60, 60, 300, 200, 100, 100, 240, 160], scores: [0.9, 0.9] });

// One observable-path check for OCR language choice, translator labels (junk dropped, bubble sounds kept),
// chat layout, original-text context, glossary filtering, credit skipping and padding.
test("pipeline with on-device OCR and translator labels", async () => {
  const realFetch = globalThis.fetch;
  let translated: object, translations = 0, sent: { where: string; src: string }[] = [], previous: string[] = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    translations++;
    ({ items: sent, previous } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content));
    return response({ data: { choices: [{ message: { content: JSON.stringify(translated) } }] } });
  }) as typeof fetch;
  const env = (text: Partial<Record<string, string>>, detect = freeText): Env => ({
    settings, detect, log() {},
    ocr: async (_img, lang) => text[lang] ?? "",
    jpeg: async () => "AA==",
  });
  const run = async (e: Env, img = image(), ctx: Context = { previous: [], glossary: {} }) => (await analyzeImage(e, img)).translate(ctx);

  try {
    // chat: one message per line, handles kept out of the glossary, text box padded 8 px; the page's original text is
    // exposed before translation and the given original-text context reaches the translator
    const ctx: Context = { previous: ["이전 페이지"], glossary: {} };
    translated = { items: [{ id: 1, kind: "chat", en: "USER: hello USER2: bye", same_as: null }], glossary_add: { INCOMPETENTE: "not a character" } };
    const analysis = await analyzeImage(env({ korean: "USER: 안녕\nUSER2: 잘가" }), image());
    expect(analysis.sources).toEqual(["USER: 안녕\nUSER2: 잘가"]);
    const chat = await analysis.translate(ctx);
    expect(previous).toEqual(["이전 페이지"]);
    expect(chat).toHaveLength(1);
    expect(chat[0]).toMatchObject({ chat: true, en: "USER: hello\nUSER2: bye", box: { x1: 92 } });
    expect(ctx.glossary).toEqual({});

    // Spanish: the Korean model finds no Hangul, so the Latin model's reading is what gets translated
    translated = { items: [{ id: 1, kind: "shout", en: "Hey!", same_as: null }], glossary_add: {} };
    await run(env({ korean: "OYE", latin: "¡OYE!" }));
    expect(sent.map((i) => i.src)).toEqual(["¡OYE!"]);

    // Japanese: no Hangul, and the Japanese model finds kana, so its reading is what gets translated
    translated = { items: [{ id: 1, kind: "speech", en: "What are you doing?", same_as: null }], glossary_add: {} };
    await run(env({ korean: "L130?", japanese: "何をしているの？" }));
    expect(sent.map((i) => i.src)).toEqual(["何をしているの？"]);

    // credits never reach the translator
    translations = 0;
    expect(await run(env({ korean: "Translation: Example\nwww.example.com" }))).toEqual([]);
    expect(translations).toBe(0);

    // free text the translator labels sfx / noise / credit stays as drawn
    for (const kind of ["sfx", "noise", "credit"]) {
      translated = { items: [{ id: 1, kind, en: "Tap!", same_as: null }], glossary_add: {} };
      expect(await run(env({ korean: "툭!" }), image(true))).toEqual([]);
    }

    // a lone sound inside a bubble is dialogue
    translated = { items: [{ id: 1, kind: "sfx", en: "Ah!", same_as: null }], glossary_add: {} };
    const bubble = await run(env({ korean: "아!" }, inBubble));
    expect(sent[0]?.where).toBe("bubble");
    expect(bubble.map((u) => [u.kind, u.en])).toEqual([["shout", "Ah!"]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("ClinePass limit uses the selected model through OpenRouter only with its key", async () => {
  const realFetch = globalThis.fetch, realTimeout = globalThis.setTimeout;
  const calls: { url: string; model: string; auth: string }[] = [];
  let status = 429, orKey = "or-key";
  globalThis.setTimeout = ((fn: () => void) => realTimeout(fn, 0)) as typeof setTimeout;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const call = { url: String(url), model: body.model as string, auth: String((init?.headers as Record<string, string>)?.Authorization) };
    calls.push(call);
    if (call.url.includes("api.cline.bot")) return status === 200
      ? response({ data: { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: "speech", en: "Cline", same_as: null }] }) } }] } })
      : new Response(JSON.stringify({ error: { code: status, message: status === 429 ? "Rate limit exceeded" : "Invalid API key" } }), { status });
    return response({ choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: "speech", en: "OpenRouter", same_as: null }] }) } }] });
  }) as typeof fetch;
  const run = async () => (await analyzeImage({ settings: { clineKey: "cline-key", orKey, translator: "cline-pass/deepseek-v4.1-flash" }, detect: freeText, ocr: async () => "안녕", jpeg: async () => "AA==", log() {} }, image())).translate({ previous: [], glossary: {} });
  try {
    expect((await run())[0]?.en).toBe("OpenRouter");
    expect(calls.filter((c) => c.url.includes("openrouter.ai"))).toEqual([{ url: "https://openrouter.ai/api/v1/chat/completions", model: "deepseek/deepseek-v4.1-flash", auth: "Bearer or-key" }]);
    calls.length = 0; status = 200;
    expect((await run())[0]?.en).toBe("Cline");
    expect(calls.every((c) => c.url.includes("api.cline.bot"))).toBe(true);
    calls.length = 0; status = 401;
    await expect(run()).rejects.toThrow("Invalid API key");
    expect(calls.every((c) => c.url.includes("api.cline.bot"))).toBe(true);
    calls.length = 0; status = 429; orKey = "";
    await expect(run()).rejects.toThrow("Rate limit exceeded");
    expect(calls.every((c) => c.url.includes("api.cline.bot"))).toBe(true);
  } finally { globalThis.fetch = realFetch; globalThis.setTimeout = realTimeout; }
});


test("site enablement survives chapter changes without leaking to another host", () => {
  const first = siteKey("https://manhwa.example/webtoon/story/chapter-116");
  expect(siteKey("https://www.manhwa.example/webtoon/story/chapter-117#reader")).toBe(first);
  expect(siteKey("https://different.cc/webtoon/story/chapter-117")).not.toBe(first);
});
