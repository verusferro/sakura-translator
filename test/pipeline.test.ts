import { expect, test } from "bun:test";
import { analyzeImage, cutOffDash, drawable, joinStretched, shifted, type Context, type Env, type Img, type Unit } from "../src/pipeline";
import { complete, FIRST_TEXT, STREAM_GAP } from "../src/providers";
import { series } from "../src/series";
import { DEFAULTS, FONTS, normalize, PROVIDER_IDS, PROVIDERS, siteKey, type ProviderId, type Settings } from "../src/settings";

/** Settings with only the given providers set up (keys); the others have no key. */
const config = (provider: ProviderId, keys: Partial<Record<ProviderId, string>>, fallback = false): Settings => ({
  ...DEFAULTS, provider, fallback,
  providers: Object.fromEntries(PROVIDER_IDS.map((id) => [id, { key: keys[id] ?? "", model: PROVIDERS[id].model }])) as Settings["providers"],
});
const settings = config("clinepass", { clinepass: "test" });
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
test("a text is lettered at the tilt its reader measured, and level where that is small, unknown or read from a letter or two", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: "narration", en: "Hello there", same_as: null }], glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  try {
    const tilt = async (text: string, tilt?: number) => {
      const env: Env = { settings: normalize({ ...DEFAULTS, provider: "clinepass", providers: { ...DEFAULTS.providers, clinepass: { key: "k", model: "m" } } } as Settings), detect: freeText, log() {}, ocr: async (_img, lang) => ({ text: lang === "auto" ? `korean\n${text}` : text, ruby: [], ...(tilt !== undefined && { tilt }) }), patch: async () => "AA==" };
      return (await (await analyzeImage(env, image())).translate({ previous: [], glossary: {} }))[0]?.tilt;
    };
    expect(await tilt("안녕하세요", -0.2)).toBe(-0.2);
    expect(await tilt("안녕하세요", 0.05)).toBeUndefined();
    expect(await tilt("안녕하세요")).toBeUndefined();
    expect(await tilt("안녕", -0.2)).toBeUndefined();
  } finally { globalThis.fetch = real; }
});
test("a probe's scribble in another language never replaces the page language's reading, however many letters it has; its sure reading does", async () => {
  const real = globalThis.fetch;
  try {
    const sent = async (garbled: boolean) => {
      let items: { src: string }[] = [];
      globalThis.fetch = (async (_u: unknown, init: RequestInit) => {
        items = JSON.parse(JSON.parse(init.body as string).messages.at(-1).content).items;
        return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: items.map((_, i) => ({ id: i + 1, kind: "sign", en: "Hi", same_as: null })), glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      // two Japanese texts, and a wide one (by its crop) that the Korean reader reads as many letters
      const detect = async () => ({ labels: [2, 2, 2], boxes: [100, 100, 240, 160, 100, 250, 240, 310, 100, 400, 500, 460], scores: [0.9, 0.9, 0.9] });
      const ocr: Env["ocr"] = async (img, lang) => {
        const wide = img.width > 300;
        if (lang !== "auto") return { text: wide ? "進行度" : "ワールドストーリー", ruby: [] };
        return wide ? { text: "korean\n운아기어안근곳하아사를", ruby: [], mass: 2, letters: 11, ...(garbled && { garbled }) } : { text: "japanese\nワールドストーリー", ruby: [], mass: 8, letters: 9 };
      };
      await (await analyzeImage({ settings, detect, log() {}, ocr, patch: async () => "AA==" }, image())).translate({ previous: [], glossary: {} });
      return items.map((i) => i.src);
    };
    expect(await sent(true)).toContain("進行度");
    expect(await sent(false)).toContain("운아기어안근곳하아사를");
  } finally { globalThis.fetch = real; }
});
test("the request calls a rectangle a caption box, and an oval balloon a bubble, on a white page too", async () => {
  const real = globalThis.fetch;
  try {
    const where = async (inside: (x: number, y: number) => number) => { // the outline: where `inside` (1 on it) is within 2%
      const img = image(); let sent = "";
      for (let y = 60; y < 200; y++) for (let x = 60; x < 300; x++) if (Math.abs(inside((x - 180) / 118, (y - 130) / 68) - 1) < 0.03) { const i = (y * img.width + x) * 4; img.data[i] = img.data[i + 1] = img.data[i + 2] = 0; }
      globalThis.fetch = (async (_u: unknown, init: RequestInit) => { sent = JSON.parse(JSON.parse(init.body as string).messages.at(-1).content).items[0].where; return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: "speech", en: "Hi", same_as: null }], glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } }); }) as unknown as typeof fetch;
      await (await analyzeImage({ settings, detect: inBubble, log() {}, ocr: async (_i, lang) => ({ text: lang === "auto" ? "korean\n안녕하세요" : "안녕하세요", ruby: [] }), patch: async () => "AA==" }, img)).translate({ previous: [], glossary: {} });
      return sent;
    };
    expect(await where((x, y) => Math.max(Math.abs(x), Math.abs(y)))).toBe("box");
    expect(await where((x, y) => Math.hypot(x, y))).toBe("bubble");
  } finally { globalThis.fetch = real; }
});
test("a line's voice decides between speech, thought and narration; shouts, signs and a reply without voices keep their kind", async () => {
  const real = globalThis.fetch;
  try {
    const kind = async (kind: string, voice?: string) => {
      globalThis.fetch = (async () => new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind, en: "Hello there", same_as: null, ...(voice && { voice }) }], glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
      const env: Env = { settings, detect: freeText, log() {}, ocr: async (_i, lang) => ({ text: lang === "auto" ? "korean\n안녕하세요" : "안녕하세요", ruby: [] }), patch: async () => "AA==" };
      return (await (await analyzeImage(env, image())).translate({ previous: [], glossary: {} }))[0]!.kind;
    };
    expect([await kind("speech", "thought"), await kind("thought", "speech"), await kind("speech", "narration"), await kind("narration", "other")]).toEqual(["thought", "speech", "narration", "sign"]);
    expect([await kind("shout", "thought"), await kind("sign", "narration"), await kind("thought"), await kind("speech", "nonsense")]).toEqual(["shout", "sign", "thought", "speech"]);
  } finally { globalThis.fetch = real; }
});
test("a free chat post that slants keeps its slant and is no block of level rows; a level one, and a slanted list, keep their rows", async () => {
  const real = globalThis.fetch;
  try {
    const post = async (en: string, tilt: number) => {
      globalThis.fetch = (async () => new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: "chat", en, same_as: null }], glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
      const env: Env = { settings, detect: freeText, log() {}, ocr: async (_img, lang) => ({ text: lang === "auto" ? "korean\n안녕하세요" : "안녕하세요", ruby: [], tilt }), patch: async () => "AA==" };
      const u = (await (await analyzeImage(env, image())).translate({ previous: [], glossary: {} }))[0]!;
      return [u.chat, u.tilt];
    };
    expect(await post("Fuze: hello\nHibana: no way", -0.2)).toEqual([false, -0.2]);
    expect(await post("Fuze: hello\nHibana: no way", 0.03)).toEqual([true, undefined]);
    expect(await post("• Spin Slash\n• Tap Step", -0.2)).toEqual([true, undefined]);
  } finally { globalThis.fetch = real; }
});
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
    ocr: async (_img, lang) => ({ text: text[lang] ?? "", ruby: [] }),
    patch: async () => "AA==",
  });
  const run = async (e: Env, img = image(), ctx: Context = { previous: [], glossary: {} }) => (await analyzeImage(e, img)).translate(ctx);

  try {
    // chat: one message per line, handles kept out of the glossary; the page's original text is
    // exposed before translation and the given original-text context reaches the translator
    const ctx: Context = { previous: ["이전 페이지"], glossary: {} };
    translated = { items: [{ id: 1, kind: "chat", en: "USER: hello USER2: bye", same_as: null }], glossary_add: { INCOMPETENTE: "not a character" } };
    const analysis = await analyzeImage(env({ korean: "USER: 안녕\nUSER2: 잘가" }), image());
    expect(analysis.sources).toEqual(["USER: 안녕\nUSER2: 잘가"]);
    const chat = await analysis.translate(ctx);
    expect(previous).toEqual(["이전 페이지"]);
    expect(chat).toHaveLength(1);
    expect(chat[0]).toMatchObject({ chat: true, en: "USER: hello\nUSER2: bye" });
    expect(ctx.glossary).toEqual({});

    // Spanish: the Korean model finds no Hangul, so the Latin model's reading is what gets translated
    translated = { items: [{ id: 1, kind: "shout", en: "Hey!", same_as: null }], glossary_add: {} };
    await run(env({ korean: "OYE", latin: "¡OYE!" }));
    expect(sent.map((i) => i.src)).toEqual(["¡OYE!"]);

    // Japanese: the confidence probe picks the CJK recognizer and kana identify Japanese
    translated = { items: [{ id: 1, kind: "speech", en: "What are you doing?", same_as: null }], glossary_add: {} };
    await run(env({ auto: "japanese", korean: "L130?", japanese: "何をしているの？" }));
    expect(sent.map((i) => i.src)).toEqual(["何をしているの？"]);
    translated = { items: [{ id: 1, kind: "speech", en: "So hot!", same_as: null }], glossary_add: {} };
    await run(env({ auto: "chinese", korean: "한", chinese: "好热……" }));
    expect(sent.map((i) => i.src)).toEqual(["好热……"]);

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
    expect(sent[0]?.where).toBe("box"); // a rectangle with no tail
    expect(bubble.map((u) => [u.kind, u.en])).toEqual([["shout", "Ah!"]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a stat box whose ink runs include a bar rule splits into its value lines as rows", async () => {
  const width = 600, height = 400, data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) data.fill(255, i * 4, i * 4 + 4);
  const ink = (x1: number, y1: number, x2: number, y2: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3); };
  ink(110, 110, 200, 140); ink(120, 170, 260, 200); ink(105, 215, 395, 225); // two text lines and a thin bar rule below them
  const box = { x1: 100, y1: 100, x2: 400, y2: 260 }, rows = ["サンラクM1", "HP30/30"];
  let row = 0;
  const env: Env = {
    settings, log() {},
    detect: async () => ({ labels: [2], boxes: [box.x1, box.y1, box.x2, box.y2], scores: [0.9] }),
    ocr: async (_img, lang) => ({ text: lang === "auto" ? `japanese\n${rows.join("\n")}` : (rows[row++] ?? ""), ruby: [] }),
    patch: async () => "AA==",
  };
  const analysis = await analyzeImage(env, { data, width, height });
  expect(analysis.sources).toEqual(rows);
  expect(analysis.regions.map((r) => r.box)).toHaveLength(2);
});

test("pipeline translates through the default provider and its fallback", async () => {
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
  const run = async () => (await analyzeImage({ settings: config("clinepass", { clinepass: "cline-key", openrouter: orKey }, orKey !== ""), detect: freeText, ocr: async () => ({ text: "안녕", ruby: [] }), patch: async () => "AA==", log() {} }, image())).translate({ previous: [], glossary: {} });
  const viaCline = () => calls.every((c) => c.url.includes("api.cline.bot"));
  try {
    expect((await run())[0]?.en).toBe("OpenRouter"); // limit → the fallback, with its own model and key
    expect(calls.filter((c) => c.url.includes("openrouter.ai")).every((c) => c.model === PROVIDERS.openrouter.model && c.auth === "Bearer or-key")).toBe(true);
    calls.length = 0; status = 200;
    expect((await run())[0]?.en).toBe("Cline");
    expect(viaCline()).toBe(true);
    calls.length = 0; status = 401; // a rejected key falls back too
    expect((await run())[0]?.en).toBe("OpenRouter");
    calls.length = 0; status = 401; orKey = ""; // nothing to fall back to
    await expect(run()).rejects.toThrow("Invalid API key");
    expect(viaCline()).toBe(true);
    calls.length = 0; status = 429;
    await expect(run()).rejects.toThrow("Rate limit exceeded");
    expect(viaCline()).toBe(true);
  } finally { globalThis.fetch = realFetch; globalThis.setTimeout = realTimeout; }
});

// --- providers: mocked network, no real calls
type Call = { host: string; path: string; headers: Record<string, string>; body: Record<string, any> };
const completion = (text: string) => response({ choices: [{ message: { content: text } }] });
const failure = (status: number, message: string) => new Response(JSON.stringify({ error: { message } }), { status });
const stream = (...events: object[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

/** Replaces fetch (and makes backoff instant). Routes answer by host; a request to an unlisted host fails the test. */
async function withNetwork(routes: Record<string, (call: Call) => Response | Promise<Response>>, run: (calls: Call[]) => Promise<void>) {
  const realFetch = globalThis.fetch, realTimeout = globalThis.setTimeout, calls: Call[] = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number) => realTimeout(fn, (ms ?? 0) >= 60_000 || ms === STREAM_GAP || ms === FIRST_TEXT ? ms : 0)) as typeof setTimeout; // hedge and backoff are instant; the request and silence limits are not
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url)), raw = init?.body;
    const call: Call = {
      host: u.host, path: u.pathname, headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof raw === "string" ? JSON.parse(raw) : raw ? Object.fromEntries(raw as URLSearchParams) : {},
    };
    calls.push(call);
    const route = routes[u.host];
    if (!route) throw new Error(`unexpected request to ${u.host}`);
    return route(call);
  }) as typeof fetch;
  try { await run(calls); } finally { globalThis.fetch = realFetch; globalThis.setTimeout = realTimeout; }
}
const hosts = (calls: Call[]) => [...new Set(calls.map((c) => c.host))]; // in order of first use

test("every provider gets its own endpoint, credentials and request shape", async () => {
  const keys = { clinepass: "k-cline", openrouter: "k-or" };
  await withNetwork({
    "api.cline.bot": () => response({ data: { choices: [{ message: { content: "hello" } }] } }),
    "openrouter.ai": () => completion("hello"),
  }, async (calls) => {
    const request = async (id: ProviderId) => {
      calls.length = 0;
      expect(await complete(config(id, keys), "sys", "usr", (t) => t)).toBe("hello");
      expect(hosts(calls)).toHaveLength(1); // the default provider only, even with other keys set
      return calls[0]!;
    };
    expect(await request("clinepass")).toMatchObject({ path: "/api/v1/chat/completions", headers: { Authorization: "Bearer k-cline" }, body: { model: PROVIDERS.clinepass.model, reasoning: { enabled: false } } });
    expect(await request("openrouter")).toMatchObject({ headers: { Authorization: "Bearer k-or" }, body: { model: "~deepseek/deepseek-flash-latest", reasoning: { effort: "none" }, messages: [{ role: "system", content: "sys" }, { role: "user", content: "usr" }] } });
    expect(PROVIDER_IDS).toEqual(["opencode", "clinepass", "claude", "openrouter", "gemini", "custom"]); // Claude's plan-included credits come before pay-per-token OpenRouter; custom is selectable last, not a default
  });
});

test("OpenRouter: the default asks for reasoning off on a host that honours it; another model gets reasoning off only", async () => {
  await withNetwork({ "openrouter.ai": () => completion("ok") }, async (calls) => {
    const sent = async (model: string) => {
      calls.length = 0;
      const c = config("openrouter", { openrouter: "k" });
      await complete({ ...c, providers: { ...c.providers, openrouter: { key: "k", model } } }, "s", "u", (t) => t);
      return calls[0]!.body;
    };
    expect(await sent("~deepseek/deepseek-flash-latest")).toMatchObject({ reasoning: { effort: "none" }, provider: { require_parameters: true } });
    const other = await sent("google/gemini-3.5-flash-lite");
    expect(other.reasoning).toEqual({ effort: "none" });
    expect(other.provider).toBeUndefined();
    expect((await sent("deepseek/deepseek-v4.1-flash")).provider).toBeUndefined();
  });
});

test("a request field the model refuses is dropped and the call still succeeds", async () => {
  const bodies: Record<string, any>[] = [];
  await withNetwork({
    "openrouter.ai": (c) => { bodies.push(c.body); return c.body.reasoning ? failure(400, "Reasoning is mandatory for this model") : completion("ok"); },
  }, async () => {
    expect(await complete(config("openrouter", { openrouter: "k" }), "s", "u", (t) => t)).toBe("ok");
    expect(bodies.some((b) => b.reasoning)).toBe(true);
    expect(bodies.at(-1)!.reasoning).toBeUndefined();
    expect(bodies.at(-1)!.provider).toEqual({ require_parameters: true }); // the host rule survives the step-down
  });
});

test("Gemini: Google's OpenAI endpoint with a Bearer key and minimal reasoning, a refused field steps down, errors map to kinds", async () => {
  const host = "generativelanguage.googleapis.com", google = (status: number, message: string, state: string) => new Response(JSON.stringify([{ error: { code: status, message, status: state } }]), { status });
  const bodies: Record<string, any>[] = [];
  await withNetwork({ [host]: (c) => { bodies.push(c.body); return c.body.reasoning_effort ? google(400, "Invalid value at reasoning_effort", "INVALID_ARGUMENT") : completion("ok"); } }, async (calls) => {
    expect(await complete(config("gemini", { gemini: "k-g" }), "sys", "usr", (t) => t)).toBe("ok");
    expect(calls[0]).toMatchObject({ host, path: "/v1beta/openai/chat/completions", headers: { Authorization: "Bearer k-g" },
      body: { model: "gemini-3.1-flash-lite", reasoning_effort: "minimal", temperature: 0, messages: [{ role: "system", content: "sys" }, { role: "user", content: "usr" }] } });
    expect(bodies.at(-1)!.reasoning_effort).toBeUndefined();
  });
  const failed = async () => complete(config("gemini", { gemini: "k-g" }), "s", "u", (t) => t).catch((e) => e);
  await withNetwork({ [host]: () => google(400, "Please pass a valid API key", "INVALID_ARGUMENT") }, async () => expect(await failed()).toMatchObject({ kind: "auth" }));
  await withNetwork({ [host]: () => google(429, "You exceeded your current quota. Quota exceeded for metric: generate_content_free_tier_requests, limit: 500, quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier", "RESOURCE_EXHAUSTED") }, async () => expect(await failed()).toMatchObject({ kind: "limit", message: expect.stringContaining("daily free quota is used up") }));
  await withNetwork({ [host]: () => google(429, "You exceeded your current quota. quotaId: GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "RESOURCE_EXHAUSTED") }, async () => expect(await failed()).toMatchObject({ kind: "limit", message: expect.stringContaining("per-minute rate limit") }));
  await withNetwork({ [host]: () => google(404, "models/nope is not found", "NOT_FOUND") }, async () => expect(await failed()).toMatchObject({ kind: "bad" }));
  await withNetwork({ [host]: () => stream({ choices: [{ delta: { content: "hel" } }] }, { choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] }) }, async () => {
    expect(await complete(config("gemini", { gemini: "k-g" }), "s", "u", (t) => t)).toBe("hello");
  });
});

test("fallback off fails with the default's error; on tries the other configured providers in order", async () => {
  const setUp = { clinepass: "c", openrouter: "o" };
  const ok = () => completion("OpenRouter says hi");
  const limited = () => failure(429, "Rate limit exceeded");
  await withNetwork({ "api.cline.bot": limited, "openrouter.ai": ok }, async (calls) => {
    await expect(complete(config("clinepass", setUp, false), "s", "u", (t) => t)).rejects.toThrow("Rate limit exceeded");
    expect(hosts(calls)).toEqual(["api.cline.bot"]);
    calls.length = 0;
    // a limit moves on at once; OpenRouter answers
    expect(await complete(config("clinepass", setUp, true), "s", "u", (t) => t)).toBe("OpenRouter says hi");
    expect(hosts(calls)).toEqual(["api.cline.bot", "openrouter.ai"]);
  });
  await withNetwork({ "api.cline.bot": () => failure(401, "Invalid API key"), "openrouter.ai": ok }, async (calls) => {
    expect(await complete(config("clinepass", { clinepass: "c", openrouter: "o" }, true), "s", "u", (t) => t)).toBe("OpenRouter says hi"); // rejected key
    expect(hosts(calls)).toEqual(["api.cline.bot", "openrouter.ai"]);
  });
  await withNetwork({ "api.cline.bot": () => failure(400, "model not found"), "openrouter.ai": ok }, async (calls) => {
    await expect(complete(config("clinepass", { clinepass: "c", openrouter: "o" }, true), "s", "u", (t) => t)).rejects.toThrow("model not found"); // a wrong model id is a bug, not a reason to fall back
    expect(hosts(calls)).toEqual(["api.cline.bot"]);
  });
  await withNetwork({ "api.cline.bot": limited, "openrouter.ai": () => failure(401, "bad or key") }, async () => {
    await expect(complete(config("clinepass", { clinepass: "c", openrouter: "o" }, true), "s", "u", (t) => t)).rejects.toThrow(/Rate limit exceeded.*bad or key/);
  });
  await withNetwork({}, async (calls) => {
    await expect(complete(config("openrouter", {}, true), "s", "u", (t) => t)).rejects.toThrow("OpenRouter isn't set up");
    expect(calls).toHaveLength(0);
  });
});

test("refusal-only or empty completions fail instead of caching an empty translation", async () => {
  await withNetwork({
    "openrouter.ai": () => response({ choices: [{ message: { content: "", refusal: "I cannot translate that." } }] }),
    "api.cline.bot": () => response({ data: { choices: [{ message: { content: '{"items":[{"id":1,"kind":"speech","en":"Recovered","same_as":null}]}' } }] } }),
  }, async () => {
    const env = (fallback: boolean): Env => ({
      settings: config("openrouter", { openrouter: "or-key", clinepass: "cl-key" }, fallback),
      detect: freeText, ocr: async () => ({ text: "안녕", ruby: [] }), patch: async () => "AA==", log() {},
    });
    await expect((await analyzeImage(env(false), image())).translate({ previous: [], glossary: {} })).rejects.toThrow("I cannot translate that.");
    const units = await (await analyzeImage(env(true), image())).translate({ previous: [], glossary: {} });
    expect(units[0]?.en).toBe("Recovered");
  });
});

test("saved settings normalize: a replaced default model moves to the current one once, removed providers and fonts fall back", () => {
  const old = normalize(config("clinepass", { clinepass: "cl", openrouter: "or" }, true));
  expect(normalize(old)).toEqual(old); // the stored shape is stable
  // the old ClinePass default (DeepSeek, which thinks for 7-25 s) moves to the new one once; DeepSeek chosen since (the rev is stored) or any other model stays
  const saved = { provider: "clinepass", providers: { clinepass: { key: "cl", model: " cline-pass/deepseek-v4.1-flash " } } };
  expect(normalize(saved).providers.clinepass.model).toBe(PROVIDERS.clinepass.model);
  expect(normalize(normalize(saved)).providers.clinepass.model).toBe(PROVIDERS.clinepass.model);
  const chosen = { ...saved, rev: normalize(saved).rev, providers: { clinepass: { key: "cl", model: "cline-pass/deepseek-v4.1-flash" } } };
  expect(normalize(chosen).providers.clinepass.model).toBe("cline-pass/deepseek-v4.1-flash");
  // ClinePass settings saved under rev 2 (that model chosen after its swap) are not moved by the OpenRouter bump
  expect(normalize({ rev: 2, providers: { clinepass: { key: "cl", model: "cline-pass/deepseek-v4.1-flash" } } }).providers.clinepass.model).toBe("cline-pass/deepseek-v4.1-flash");
  // OpenRouter: the September snapshot (old default, removed from the menu in REV 5) moves to the current default once; typed as a custom id since, or any other model, stays
  const orOld = { rev: 2, providers: { openrouter: { key: "or", model: "deepseek/deepseek-v4.1-flash" } } };
  const latest = "~deepseek/deepseek-flash-latest";
  expect(PROVIDERS.openrouter.model).toBe(latest);
  expect(normalize(orOld).providers.openrouter.model).toBe(latest);
  expect(normalize({ providers: orOld.providers }).providers.openrouter.model).toBe(latest); // no rev: pre-REV settings
  expect(normalize(normalize(orOld)).providers.openrouter.model).toBe(latest);
  expect(normalize({ ...orOld, rev: 4 }).providers.openrouter.model).toBe(latest);
  // 1017 (default of REV 5 and 6) moves too; picked again after the swap, it stays
  const or1017 = { providers: { openrouter: { key: "or", model: "deepseek/deepseek-v4.1-flash-1017" } } };
  expect(normalize({ ...or1017, rev: 6 }).providers.openrouter.model).toBe(latest);
  expect(normalize({ ...or1017, rev: 7 }).providers.openrouter.model).toBe("deepseek/deepseek-v4.1-flash-1017");
  expect(normalize({ ...orOld, rev: 5 }).providers.openrouter.model).toBe("deepseek/deepseek-v4.1-flash");
  expect(normalize({ rev: 2, providers: { openrouter: { key: "or", model: "anthropic/claude-haiku-5.5" } } }).providers.openrouter.model).toBe("anthropic/claude-haiku-5.5");
  // Gemini 3.5 Flash Lite left both menus in REV 6 (worse than 3.1 in the sweep): a saved choice moves to the default; typed as a custom id since, it stays
  expect(normalize({ rev: 5, providers: { openrouter: { key: "or", model: "google/gemini-3.5-flash-lite" }, gemini: { key: "g", model: "gemini-3.5-flash-lite" } } }).providers).toMatchObject({ openrouter: { model: PROVIDERS.openrouter.model }, gemini: { model: PROVIDERS.gemini.model } });
  expect(normalize({ rev: 6, providers: { gemini: { key: "g", model: "gemini-3.5-flash-lite" } } }).providers.gemini.model).toBe("gemini-3.5-flash-lite");
  expect(normalize({ providers: { clinepass: { key: "cl", model: "cline-pass/kimi-k3" } } }).providers.clinepass.model).toBe("cline-pass/kimi-k3");
  expect(normalize("junk")).toEqual(DEFAULTS);
  expect(FONTS[DEFAULTS.font as keyof typeof FONTS]).toMatchObject({ stack: "TLCN,TLPH", caps: true }); // the default look, also for settings saved while Bubblegum Sans was it
  expect(normalize({ font: "scanlation" }).font).toBe(DEFAULTS.font);
  expect(normalize({ font: "bubblegum" }).font).toBe("bubblegum");
  expect(normalize({ font: "unknown" }).font).toBe("scanlation"); // an unknown font falls back to the default
  expect(normalize({ font: "boogaloo" }).font).toBe("boogaloo");
  expect(normalize({ font: "nope" }).font).toBe("scanlation");
  // removed API-key-only providers: the saved default falls back to the build's default and their configs are dropped
  const dropped = normalize({ provider: "mistral", providers: { mistral: { key: "g", model: "m" }, openrouter: { key: "or", model: "" } } });
  expect(dropped.provider).toBe(DEFAULTS.provider);
  expect(Object.keys(dropped.providers)).toEqual([...PROVIDER_IDS]);
  expect(dropped.providers.openrouter).toEqual({ key: "or", model: PROVIDERS.openrouter.model });
});


test("site enablement survives chapter changes without leaking to another host", () => {
  const first = siteKey("https://manhwa.example/webtoon/story/chapter-116");
  expect(siteKey("https://www.manhwa.example/webtoon/story/chapter-117#reader")).toBe(first);
  expect(siteKey("https://different.cc/webtoon/story/chapter-117")).not.toBe(first);
});

// --- the reply: one list of units per image, whether the provider streams the reply or sends it whole
const sse = (...events: object[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const delta = (content: string) => ({ choices: [{ delta: { content }, finish_reason: null }] });
const stop = { choices: [{ delta: {}, finish_reason: "stop" }] };
const pieces = (text: string, n: number) => Array.from({ length: Math.ceil(text.length / n) }, (_, i) => text.slice(i * n, (i + 1) * n));
// three free-text lines: ids 1 and 2 stack into one block (2 continues 1), id 3 is far below
const stacked = (): Img => {
  const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4).fill(255);
  // each line is a row of 3 px stems like lettering: a solid bar is traced only along its edge, and the bar left beside the mask is not paper
  for (const [y1, y2] of [[100, 130], [134, 164], [400, 430]]) for (let y = y1!; y < y2!; y++) for (let x = 100; x < 240; x++) {
    if ((x - 100) % 8 < 3) { const i = (y * width + x) * 4; data[i] = data[i + 1] = data[i + 2] = 0; }
  }
  return { data, width, height };
};
const threeLines = async () => ({ labels: [2, 2, 2], boxes: [100, 100, 240, 130, 100, 134, 240, 164, 100, 400, 240, 430], scores: [0.9, 0.9, 0.9] });
const page = (settings: Settings) => analyzeImage({ settings, detect: threeLines, ocr: async () => ({ text: "안녕하세요", ruby: [] }), patch: async () => "AA==", log() {} }, stacked());
const fresh = (): Context => ({ previous: [], glossary: {} });
const items = (en: [string, string]) => [
  { id: 1, kind: "speech", en: en[0], same_as: null }, { id: 2, kind: "speech", en: "", same_as: 1 }, { id: 3, kind: "speech", en: en[1], same_as: null },
].map((i) => JSON.stringify(i));
const reply = (en: [string, string]) => `{"items":[${items(en).join(",")}],"glossary_add":{"김민수":"Kim Min-su"}}`;

test("a continuation merges into the block above it, whether the reply streams or arrives whole", async () => {
  const text = reply(["Hello there, friend", "Bye"]), set = config("clinepass", { clinepass: "k" });
  for (const answer of [() => sse(...pieces(text, 7).map(delta), stop), () => completion(text)]) {
    await withNetwork({ "api.cline.bot": answer }, async () => {
      const units = await (await page(set)).translate(fresh());
      expect(units.map((u) => u.en)).toEqual(["Hello there, friend", "Bye"]);
      expect(units[0]!.box.y2).toBeGreaterThan(160); // the block covers both lines
    });
  }
});

test("a stream that dies half way is a failure: the whole reply is requested again", async () => {
  const first = reply(["First try one", "First try three"]), second = reply(["Second try one", "Second try three"]);
  const cut = first.slice(0, first.indexOf('"id":3') + 12); // items 1 and 2 are complete, 3 is not
  let calls = 0;
  await withNetwork({ "api.cline.bot": () => ++calls === 1 ? sse(...pieces(cut, 9).map(delta)) : sse(...pieces(second, 9).map(delta), stop) }, async () => {
    const units = await (await page(config("clinepass", { clinepass: "k" }))).translate(fresh());
    expect(calls).toBe(2); // the truncated stream is a failure, not a short reply
    expect(units.map((u) => u.en)).toEqual(["Second try one", "Second try three"]);
  });
  // with nothing to retry on, the error surfaces
  await withNetwork({ "api.cline.bot": () => sse(delta('{"items":[')) }, async () => {
    await expect(complete(config("clinepass", { clinepass: "k" }), "s", "u", (t) => t)).rejects.toThrow("stream ended before the response completed");
  });
});

test("a server that ignores stream still answers", async () => {
  await withNetwork({ "openrouter.ai": (c) => { expect(c.body.stream).toBe(true); return completion("whole"); } }, async () => {
    expect(await complete(config("openrouter", { openrouter: "k" }), "s", "u", (t) => t)).toBe("whole");
  });
});

// a sentence spread over boxes that each lack a sentence end is a run; an empty member takes half of the one above it
test("run members are marked, and a member left empty after the redo takes the second half of the member above", async () => {
  const bodies: { items: { id: number; run?: number }[]; redo?: string[] }[] = [];
  const reply = JSON.stringify({ items: [{ id: 1, kind: "narration", en: "One two three four five six", same_as: null }, { id: 2, kind: "narration", en: "", same_as: null }, { id: 3, kind: "narration", en: "", same_as: null }] });
  await withNetwork({ "api.cline.bot": (c) => { bodies.push(JSON.parse(c.body.messages[1].content)); return completion(reply); } }, async () => {
    const units = await (await page(config("clinepass", { clinepass: "k" }))).translate(fresh());
    expect(bodies[0]!.items.map((i) => i.run)).toEqual([1, 1, 1]); // OCR "안녕하세요" never ends a sentence
    expect(bodies[1]!.redo!.join()).toMatch(/#2/); // the redo names the empty member
    expect(units.map((u) => u.en)).toEqual(["One two three", "four", "five six"]);
  });
});

test("a box whose text ends its sentence closes the run, and the next box starts none", async () => {
  const bodies: { items: { id: number; run?: number }[] }[] = [];
  const env: Env = { settings: config("clinepass", { clinepass: "k" }), detect: threeLines, log() {}, patch: async () => "AA==", ocr: async () => ({ text: "안녕하세요.", ruby: [] }) };
  await withNetwork({ "api.cline.bot": (c) => { bodies.push(JSON.parse(c.body.messages[1].content)); return completion(JSON.stringify({ items: [1, 2, 3].map((id) => ({ id, kind: "narration", en: "Hi.", same_as: null })) })); } }, async () => {
    await (await analyzeImage(env, stacked())).translate(fresh());
    expect(bodies[0]!.items.map((i) => i.run)).toEqual([undefined, undefined, undefined]);
  });
});

// A drawn sound effect the model romanized instead of leaving alone is dropped; real laughs and gasps keep their English. A bubble is
// dialogue (the prompt says so): a breath the model spelled "Fuu…♥" or a cut-off "Sa—♥" keeps what it was given (ja-fix p17 and p24 kept their Japanese)
test("English that is only the romaji of its own kana is dropped from a drawn effect, never from a bubble; interjections are kept", async () => {
  const run = async (src: string, en: string, detect: Env["detect"]) => {
    const env: Env = { settings: config("clinepass", { clinepass: "k" }), detect, log() {}, patch: async () => "AA==", ocr: async (_i, lang) => ({ text: lang === "auto" ? `japanese\n${src}` : src, ruby: [] }) };
    let units: Unit[] = [];
    await withNetwork({ "api.cline.bot": () => completion(JSON.stringify({ items: [{ id: 1, kind: "speech", en, same_as: null }] })) }, async () => { units = await (await analyzeImage(env, image())).translate(fresh()); });
    return units.map((u) => u.en);
  };
  expect(await run("ルツ", "Rutsu!", freeText)).toEqual([]);
  expect(await run("げんこ", "GENKO", freeText)).toEqual([]);
  expect(await run("シャッ", "Sha", freeText)).toEqual([]);
  expect(await run("ふー…♥", "Fuu…♥", freeText)).toEqual([]);
  expect(await run("ふー…♥", "Fuu…♥", inBubble)).toEqual(["Fuu…♥"]);
  expect(await run("さ…っ♥", "Sa—♥", inBubble)).toEqual(["Sa—♥"]);
  for (const detect of [freeText, inBubble]) {
    expect(await run("ハッ", "Ha!", detect)).toEqual(["Ha!"]);
    expect(await run("ハハハ", "Ha ha ha", detect)).toEqual(["Ha ha ha"]);
    expect(await run("ルツ", "Sorry", detect)).toEqual(["Sorry"]);
  }
});

// runs are for caption boxes: a rectangular frame joins one, an elliptical balloon never does, and nor does a fragment under 4 letters
test("runs span rectangular caption boxes only, never round balloons or short fragments", async () => {
  const boxes = [[60, 60, 300, 200], [60, 300, 300, 440]], texts = [[100, 100, 240, 160], [100, 340, 240, 400]];
  const draw = (ellipse: boolean): Img => {
    const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4).fill(40);
    for (const [x1, y1, x2, y2] of boxes as number[][]) for (let y = y1!; y < y2!; y++) for (let x = x1!; x < x2!; x++) {
      const nx = (x - (x1! + x2!) / 2) / ((x2! - x1!) / 2), ny = (y - (y1! + y2!) / 2) / ((y2! - y1!) / 2);
      if (!ellipse || nx * nx + ny * ny <= 1) data.fill(255, (y * width + x) * 4, (y * width + x) * 4 + 3);
    }
    return { data, width, height };
  };
  const detect = async () => ({ labels: [0, 1, 0, 1], scores: [0.9, 0.9, 0.9, 0.9], boxes: [...boxes[0]!, ...texts[0]!, ...boxes[1]!, ...texts[1]!] });
  const runs = async (img: Img, text = "안녕하세요") => {
    let seen: { items: { run?: number }[] } | undefined;
    const env: Env = { settings: config("clinepass", { clinepass: "k" }), detect, log() {}, patch: async () => "AA==", ocr: async () => ({ text, ruby: [] }) };
    await withNetwork({ "api.cline.bot": (c) => { seen = JSON.parse(c.body.messages[1].content); return completion(JSON.stringify({ items: [1, 2].map((id) => ({ id, kind: "narration", en: "Hi", same_as: null })) })); } }, async () => { await (await analyzeImage(env, img)).translate(fresh()); });
    return seen!.items.map((i) => i.run);
  };
  expect(await runs(draw(false))).toEqual([1, 1]);
  expect(await runs(draw(true))).toEqual([undefined, undefined]);
  expect(await runs(draw(false), "안녕")).toEqual([undefined, undefined]);
});

// same_as joins consecutive continuation lines of ONE block; any other linked box would keep its Japanese
test("a same_as that is not a continuation is retried with the defect named, and every box keeps its own English", async () => {
  const bodies: { redo?: string[] }[] = [];
  const answers = [
    [{ id: 1, en: "A sentence", same_as: null }, { id: 2, en: "", same_as: 1 }, { id: 3, en: "", same_as: 1 }],
    [{ id: 1, en: "A sentence", same_as: null }, { id: 2, en: "", same_as: 1 }, { id: 3, en: "Elsewhere", same_as: null }],
  ];
  await withNetwork({ "api.cline.bot": (c) => { bodies.push(JSON.parse(c.body.messages[1].content)); return completion(JSON.stringify({ items: answers[bodies.length - 1]!.map((i) => ({ ...i, kind: "speech" })) })); } }, async () => {
    const units = await (await page(config("clinepass", { clinepass: "k" }))).translate(fresh());
    expect(units.map((u) => u.en)).toEqual(["A sentence", "Elsewhere"]);
    expect(bodies[0]!.redo).toBeUndefined();
    expect(bodies[1]!.redo!.join()).toMatch(/#3/); // the redo names the box that was linked wrongly
  });
});

test("a dialogue bubble with CJK letters is never left empty, but a bubble of stray marks may be noise", async () => {
  const env = (text: string): Env => ({ settings: config("clinepass", { clinepass: "k" }), detect: inBubble, log() {}, patch: async () => "AA==", ocr: async (_i, lang) => ({ text: lang === "auto" ? `japanese\n${text}` : text, ruby: [] }) });
  const answer = (kind: string, en: string) => completion(JSON.stringify({ items: [{ id: 1, kind, en, same_as: null }] }));
  let calls = 0;
  await withNetwork({ "api.cline.bot": () => answer(++calls === 1 ? "noise" : "speech", calls === 1 ? "" : "Ngh♥") }, async () => {
    const units = await (await analyzeImage(env("ッ♥"), image())).translate(fresh());
    expect(units.map((u) => u.en)).toEqual(["Ngh♥"]);
    expect(calls).toBe(2);
  });
  calls = 0;
  await withNetwork({ "api.cline.bot": () => { calls++; return answer("noise", ""); } }, async () => {
    expect(await (await analyzeImage(env("%"), image())).translate(fresh())).toEqual([]);
    expect(calls).toBe(1);
  });
});

test("a bubble whose reading is scribble is neither sent to the translator nor erased", async () => {
  const env = (garbled: boolean): Env => ({ settings: config("clinepass", { clinepass: "k" }), detect: inBubble, log() {}, patch: async () => "AA==", ocr: async (_i, lang) => ({ text: lang === "auto" ? "japanese\n像地「ができ。" : "像地「ができ。", ruby: [], ...(garbled ? { garbled: true as const } : {}) }) });
  let calls = 0;
  await withNetwork({ "api.cline.bot": () => { calls++; return completion(JSON.stringify({ items: [{ id: 1, kind: "speech", en: "Hah…", same_as: null }] })); } }, async () => {
    const scribble = await analyzeImage(env(true), image());
    expect(scribble.sources).toEqual([]);
    expect(await scribble.translate(fresh())).toEqual([]);
    expect(calls).toBe(0);
    expect((await (await analyzeImage(env(false), image())).translate(fresh())).map((u) => u.en)).toEqual(["Hah…"]);
    expect(calls).toBe(1);
  });
});

// zh-soshiki-2 p39's margin strip read "山…\n3月" and ko-strip-116 p1's logo "최 명하원\n경": text the recognizer hardly read, lettered as a name or a sign by the translator.
test("a free reading the recognizer is unsure of is neither sent nor erased; the same reading in a bubble is dialogue and goes", async () => {
  const env = (detect: Env["detect"]): Env => ({ settings: config("clinepass", { clinepass: "k" }), detect, log() {}, patch: async () => "AA==", ocr: async (_i, lang) => ({ text: lang === "auto" ? "korean\n최 명하원\n경" : "최 명하원\n경", ruby: [], doubt: 0.24 }) });
  let calls = 0;
  await withNetwork({ "api.cline.bot": () => { calls++; return completion(JSON.stringify({ items: [{ id: 1, kind: "speech", en: "Hmm", same_as: null }] })); } }, async () => {
    const free = await analyzeImage(env(freeText), image());
    expect(free.sources).toEqual([]);
    expect(await free.translate(fresh())).toEqual([]);
    expect(calls).toBe(0);
    expect((await analyzeImage(env(inBubble), image())).sources).toEqual(["최 명하원\n경"]);
  });
});

// A text read in strips (`lineStrips`: a wide box of alike lines, each read alone) is judged once, as the text that stands: its letters over all strips, the weakest letter of any.
test("a free text read in strips is unsure by its joined letters: an empty strip adds none, a sure strip adds its letters, over six letters it is no longer unsure", async () => {
  const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const y0 of [100, 150]) for (let y = y0; y < y0 + 25; y++) for (let x = 100; x < 500; x += 10) for (let dx = 0; dx < 4; dx++) { const i = (y * width + x + dx) * 4; data[i] = data[i + 1] = data[i + 2] = 0; }
  const wide = async () => ({ labels: [2], boxes: [100, 100, 500, 175], scores: [0.9] });
  const sent = async (strips: [string, number?][]) => {
    let at = 0;
    const env: Env = { settings: config("clinepass", { clinepass: "k" }), detect: wide, log() {}, patch: async () => "AA==", lang: "chinese", ocr: async (_i, lang) => {
      if (lang === "auto") return { text: "chinese", ruby: [], mass: 3, letters: 4 };
      const [text, doubt] = strips[at++]!;
      return { text, ruby: [], ...(doubt !== undefined && { doubt }) };
    } };
    return (await analyzeImage(env, { data, width, height })).sources;
  };
  expect(await sent([["山月", 0.2], ["道路"]])).toEqual([]); // 2 + 2 letters, one read at 0.2: the joined reading is unsure (the strip alone was, the other is not)
  expect(await sent([["山月", 0.2], [""]])).toEqual([]); // an empty strip clears nothing
  expect(await sent([["山月道路", 0.2], ["山月道路", 0.2]])).toEqual(["山月道路\n山月道路"]); // 8 letters: past UNSURE_LETTERS, each strip's 4 are not the text's
  expect(await sent([["山月", 0.2], ["道路"]].map(([t]) => [t!] as [string]))).toEqual(["山月\n道路"]); // no doubt anywhere
});

// The same scribble read smaller or recompressed has no sure letter but few of them (`faint`): a large balloon is scribble, a small crop is a
// bold gasp the recognizer cannot read, which still goes to the translator.
test("a faint reading is dropped as scribble only when its crop is a large balloon", async () => {
  const sized = (text: [number, number, number, number]) => async () => ({ labels: [0, 1], boxes: [60, 60, 400, 400, ...text], scores: [0.9, 0.9] });
  const env = (detect: Env["detect"]): Env => ({ settings: config("clinepass", { clinepass: "k" }), detect, log() {}, patch: async () => "AA==", ocr: async (_i, lang) => ({ text: lang === "auto" ? "japanese\n之" : "之", ruby: [], faint: true as const }) });
  let calls = 0;
  await withNetwork({ "api.cline.bot": () => { calls++; return completion(JSON.stringify({ items: [{ id: 1, kind: "speech", en: "Nn…", same_as: null }] })); } }, async () => {
    expect((await analyzeImage(env(sized([100, 100, 340, 340])), image())).sources).toEqual([]); // 240 x 240 text box: 11% of the page width squared
    expect((await analyzeImage(env(sized([100, 100, 190, 190])), image())).sources).toEqual(["之"]); // 90 x 90: 1.5%
  });
  expect(calls).toBe(0);
});

// ja-fix p30 (おほぉ♥♥ read "렇") and ja-b1 p4 (a dripping ごぁ…… read "공"): with no series and nothing readable to vote, the page is read as Korean first, and a lone glyph that guess read unsurely is not a word of any language.
test("on a page whose language nothing voted, a faint Korean-first reading is dropped at any crop size; a language (the series, or three Hangul letters) keeps a small one", async () => {
  const small = async () => ({ labels: [2], boxes: [100, 100, 190, 190], scores: [0.9] }); // 90 x 90: 1.5% of the page width squared, spared by FAINT_SCRIBBLE
  const env = (text: string, lang?: Env["lang"]): Env => ({ settings: config("clinepass", { clinepass: "k" }), detect: small, log() {}, patch: async () => "AA==", lang, ocr: async (_i, l) => ({ text: l === "auto" ? "" : text, ruby: [], faint: true as const }) });
  expect((await analyzeImage(env("공"), image())).sources).toEqual([]);
  expect((await analyzeImage(env("공", "korean"), image())).sources).toEqual(["공"]);
  expect((await analyzeImage(env("이거 너"), image())).sources).toEqual(["이거 너"]); // three Hangul letters make the page Korean
});

// A page of a series no language is known for can vote Latin on a big title while a Japanese bubble sits below the page's Latin-reading floor:
// the Latin recognizer then reads that bubble as a lone mark (`*`), and a mark is no word, so it must be asked again as `"auto"` rather than sent as noise.
test("a bubble the page's language read as a lone mark is re-read as auto, not kept as noise", async () => {
  const boxes = [20, 20, 660, 140, 20, 160, 660, 280, 20, 300, 660, 420, /* bubble */ 40, 440, 360, 580, /* its text */ 100, 460, 300, 560];
  const detect = async () => ({ labels: [2, 2, 2, 0, 1], boxes, scores: [0.9, 0.9, 0.9, 0.9, 0.9] });
  let auto = 0;
  const env: Env = {
    settings, detect, log() {}, patch: async () => "AA==",
    ocr: async (img, lang) => {
      if (lang === "auto") return ++auto <= 3
        ? { text: "latin\nFAGRIA CHRONICLE", ruby: [], mass: 30 } // the three largest boxes vote Latin
        : { text: "japanese\n恨みは\n晴らさせて\nもらったぁぜ!!!", ruby: [], mass: 13 };
      if (lang === "latin") return img.width < 300 ? { text: "*", ruby: [] } : { text: "FAGRIA", ruby: [] };
      return { text: "", ruby: [] };
    },
  };
  const { sources } = await analyzeImage(env, image());
  expect(sources).toContain("恨みは\n晴らさせて\nもらったぁぜ!!!");
  expect(sources).not.toContain("*");
});

// A name read once from garbled OCR is how invented names ("Sam", a misread kanji pair) reached the series glossary.
test("glossary names need two separate source occurrences, or to be known already", async () => {
  const add = (glossary_add: Record<string, string>) => completion(JSON.stringify({ items: [{ id: 1, kind: "speech", en: "Hi", same_as: null }], glossary_add }));
  const env = (text: string): Env => ({ settings: config("clinepass", { clinepass: "k" }), detect: freeText, log() {}, patch: async () => "AA==", ocr: async (_i, lang) => ({ text: lang === "auto" ? `korean\n${text}` : text, ruby: [] }) });
  const run = (glossary_add: Record<string, string>, ctx: Context, text = "박철수 안녕") =>
    withNetwork({ "api.cline.bot": () => add(glossary_add) }, async () => { await (await analyzeImage(env(text), image())).translate(ctx); });
  const once: Context = { previous: [], glossary: {} };
  await run({ "박철수": "Park Cheol-su", Sam: "Sam" }, once); // one occurrence; a romanized key is no source text at all
  expect(once.glossary).toEqual({});
  const seen: Context = { previous: ["박 철수는 어디?"], glossary: {} }; // earlier page wrote it too (OCR may break the line inside the name)
  await run({ "박철수": "Park Cheol-su", Sam: "Sam" }, seen);
  expect(seen.glossary).toEqual({ "박철수": "Park Cheol-su" });
  const known: Context = { previous: [], glossary: { "박철수": "Park" } };
  await run({ "박철수": "Park Cheol-su", "constructor": "x" }, known, "안녕");
  expect(known.glossary).toEqual({ "박철수": "Park Cheol-su" });
  // a name that recurs every few dozen pages: its first sighting is long out of the 40 lines the model is sent, but still in the kept history
  const far: Context = { previous: ["박철수는 어디?", ...Array.from({ length: 99 }, (_, i) => `다른 줄 ${i}`)], glossary: {} };
  await run({ "박철수": "Park Cheol-su" }, far);
  expect(far.glossary).toEqual({ "박철수": "Park Cheol-su" });
  // the model keys the name with a title in another script (女帝ヴェグナリア); the name was written bare on an earlier page
  const titled: Context = { previous: ["ヴェグナリア指名"], glossary: {} };
  await run({ "女帝ヴェグナリア": "Empress Vegnaria; female" }, titled, "女帝ヴェグナリアです");
  expect(titled.glossary).toEqual({ "女帝ヴェグナリア": "Empress Vegnaria; female" });
  const lone: Context = { previous: ["ヴェグナリア指名", "女帝は誰?"], glossary: {} };
  await run({ "女帝ヴェグナリア": "x", "女帝さま": "y" }, lone, "女帝さまです"); // the title alone (2 characters, and not a name run) never counts, even written on both pages
  expect(lone.glossary).toEqual({});
});

// A free vertical CJK column is one detector box that already spans its whole column. Growing it by rows (the step for
// horizontal lines) walked it up over the dark art above (a blurred figure beside a column on a book page), which
// then counted as lettering to erase and moved the English up off the column.
test("a free vertical CJK column keeps its own box instead of growing over the art above", async () => {
  const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4).fill(255);
  const paint = (x1: number, y1: number, x2: number, y2: number, v: number) => {
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.fill(v, (y * width + x) * 4, (y * width + x) * 4 + 3);
  };
  paint(115, 100, 145, 190, 60); // art above the column
  paint(122, 210, 138, 390, 0); // the column's glyphs
  const env: Env = {
    settings, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: [2], boxes: [110, 200, 150, 400], scores: [0.9] }),
    ocr: async (_img, lang) => ({ text: lang === "auto" ? "japanese\n誰…なんだろ" : "誰…なんだろ", ruby: [] }),
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    return response({ data: { choices: [{ message: { content: JSON.stringify({ items: items.map((i) => ({ id: i.id, kind: "speech", en: "Who are they…", same_as: null })), glossary_add: {} }) } }] } });
  }) as typeof fetch;
  try {
    const units = await (await analyzeImage(env, { data, width, height })).translate({ previous: [], glossary: {} });
    expect(units).toHaveLength(1);
    const { y1, y2 } = units[0]!.area;
    expect(y1).toBeGreaterThan(190); // never over the art above (it ends at 190): the box was not grown upward, and the area stops short of the art
    expect(y2).toBeGreaterThan(400); // the open side below the column keeps its growth
  } finally { globalThis.fetch = realFetch; }
});

test("series() keeps a `p` query that identifies the work, and still ignores page-number params", () => {
  expect(series("https://s.example/read/?p=10")).not.toBe(series("https://s.example/read/?p=11")); // a post/work id: two works must not share a glossary or previous lines
  expect(series("https://reader.test/viewer?book=7&page=1")).toBe(series("https://reader.test/viewer?page=8&book=7"));
});

test("series(): chapter segments in other languages and encodings share the work's key; a volume or a bare route word stays", () => {
  const base = "https://s.example/en/comics/some-work/chapter", work = series(base);
  for (const chapter of ["capitulo-120", "capitulo-121", "cap-7", "cap_7", "cap%C3%ADtulo-8", "capítulo-9", "Capitulo-10", "chap-11", "episodio-12", "13"])
    expect(series(`${base}/${chapter}`)).toBe(work);
  expect(series(`${base}/capitulo-120?page=3`)).toBe(work);
  expect(series("https://s.example/en/comics/other-work/chapter/capitulo-120")).not.toBe(work); // another work stays apart
  expect(series("https://s.example/comics/some-work/vol-3")).not.toBe(series("https://s.example/comics/some-work")); // a volume is not a chapter
  expect(series("https://s.example/comics/capitulo-120")).toContain("capitulo-120"); // two segments: the work itself, never stripped away
});

test("cutOffDash turns the trailing ellipsis of a ッ/っ cut-off into a dash and leaves everything else alone", () => {
  const cases: [string, string, string][] = [
    ["待ッ", "Wai…", "Wai—"],
    ["思ったら…ッ", "but…!", "but—!"],
    ["思ったら…ッ!?", "but...?!", "but—?!"],
    ["待っ！！", "Wait‥!!", "Wait—!!"],
    ["待ッ」", "Wait……", "Wait—"],
    ["待ッ  ", "I'm gonna …", "I'm gonna—"],
    ["待ッ", "Wait—", "Wait—"],        // already a dash
    ["待ッ!!", "Wait!!", "Wait!!"],     // emphatic, no ellipsis
    ["ッ♥♥", "Ngh…♥♥", "Ngh…♥♥"],       // a gasp: hearts follow the ッ
    ["ッ♥", "Ngh…", "Ngh…"],
    ["そう…", "Well…", "Well…"],        // trailing off, no ッ
    ["待ッ…", "Wai…", "Wai…"],          // ッ not last
    ["待ッ", "wait… what", "wait… what"], // ellipsis not at the end
    ["キツっ", "Tigh…", "Tigh—"],       // a non-vocal kana is words
    ["思ったら…ッ", "but...", "but—"],
    ["はぁッ", "Hah…", "Hah…"],         // vocal sounds only: a breath, not a broken sentence
    ["……っ", "Ngh…", "Ngh…"],
    ["おおおおっ", "Oooh…", "Oooh…"],
    ["んっ", "Mm…", "Mm…"],
    ["あっ!!", "Ah…!!", "Ah…!!"],
    ["んふううッ\nおおおおお\nおおおッッ", "Nnghh…", "Nnghh…"],
  ];
  for (const [src, en, out] of cases) expect(cutOffDash(src, en)).toBe(out);
});

test("English is lettered only in glyphs the faces draw: CJK quote brackets become curly quotes, the wave dash a tilde, and English with CJK letters is none", () => {
  expect(drawable("Operation 〈Owl〉")).toBe("Operation “Owl”");
  expect(drawable("『Spy Wars』 is on!")).toBe("“Spy Wars” is on!");
  expect(drawable("Aaaah〜〜♥ Hey～")).toBe("Aaaah~~♥ Hey~");
  expect(drawable("Ch—烈前")).toBe("");
  expect(drawable("Ehehe… ん♥")).toBe("");
  expect(drawable("Hello! ♥… “quoted” — fine~")).toBe("Hello! ♥… “quoted” — fine~");
});

// An emoji is in no face and drew a box (ja-b3 p1: 'Ehehe🎶' lettered "EHEHE□"): it is dropped with the space before it, the text symbols the page's fallback font draws stay.
test("emoji in the English are dropped, text symbols stay", () => {
  expect(drawable("Ehehe🎶")).toBe("Ehehe");
  expect(drawable("Hi 🎶 there 🙌🏽!")).toBe("Hi there!");
  expect(drawable("Ngh♥ ‼ ☆ ♪")).toBe("Ngh♥ ‼ ☆ ♪");
  expect(drawable("🎶")).toBe("");
});

// ja-b3 p1: the shout's "!!" was read as “ and the reply kept it ('Eeeeeh"'): a double quote with no partner is no lettering.
test("a double quote with no partner is dropped, paired quotes stay", () => {
  expect(drawable("Eeeeeh”")).toBe("Eeeeeh");
  expect(drawable('Eeeeeh"')).toBe("Eeeeeh");
  expect(drawable("“Wait")).toBe("Wait");
  expect(drawable("He said “no” and “yes”")).toBe("He said “no” and “yes”");
  expect(drawable('He said "no"')).toBe('He said "no"');
  expect(drawable("Operation 〈Owl〉")).toBe("Operation “Owl”");
});

test("a unit moved down takes the text boxes of its parts and rooms with it", () => {
  const box = { x1: 10, y1: 20, x2: 50, y2: 90 };
  const rows = { y0: 20, step: 4, spans: [[10, 50]] as [number, number][] };
  const u: Unit = { box, area: box, bg: [255, 255, 255], fg: [0, 0, 0], en: "a b", src: "あ", kind: "speech", chat: false, text: box, interior: rows, rooms: [{ en: "a", src: "あ", box, room: rows }, { en: "b", src: "あ", box: { x1: 60, y1: 30, x2: 80, y2: 70 }, room: rows }], parts: [{ en: "a", room: rows }], style: { fill: [255, 255, 255], ink: { x1: 12, y1: 30, x2: 48, y2: 60 } } };
  const down = shifted(u, 1000);
  expect(down.rooms!.map((r) => [r.box.y1, r.box.y2])).toEqual([[1020, 1090], [1030, 1070]]);
  expect(down.rooms!.map((r) => [r.box.x1, r.box.x2])).toEqual([[10, 50], [60, 80]]);
  expect(down.parts![0]!.room.y0).toBe(1020);
  expect(down.rooms!.map((r) => r.room.y0)).toEqual([1020, 1020]); // each utterance's own room moves too
  expect(u.rooms![0]!.room.y0).toBe(20);
  expect(down.interior!.y0).toBe(1020);
  expect(u.rooms![0]!.box.y1).toBe(20); // the original is untouched
  expect(down.style!.ink).toEqual({ x1: 12, y1: 1030, x2: 48, y2: 1060 }); // the face box a glow unit is centred on moves too
  expect(u.style!.ink!.y1).toBe(30);
});

test("a stored reply is reused for the same prompt and OCR text, whatever the model; changed OCR text or 'translate again' asks the provider", async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)), { items } = JSON.parse(body.messages[1].content) as { items: { id: number; src: string }[] };
    asked.push(`${body.model}:${items[0]!.src}`);
    return response({ data: { choices: [{ message: { content: JSON.stringify({ items: items.map((i) => ({ id: i.id, kind: "speech", en: `${body.model} says hi`, same_as: null })), glossary_add: {} }) } }] } });
  }) as typeof fetch;
  const store = new Map<string, unknown>();
  const replies: Env["replies"] = { get: async (k) => store.get(k) as never, set: async (k, r) => { store.set(k, r); } };
  const run = async (model: string, text: string, temperature?: number) => {
    const s = { ...settings, providers: { ...settings.providers, clinepass: { key: "test", model } } };
    const units = await (await analyzeImage({ settings: s, detect: inBubble, ocr: async () => ({ text, ruby: [] }), patch: async () => "AA==", log() {}, replies, temperature }, image())).translate({ previous: [], glossary: {} });
    return units[0]!.en;
  };
  try {
    expect(await run("model-a", "こんにちは")).toBe("model-a says hi");
    expect(await run("model-b", "こんにちは")).toBe("model-a says hi"); // another model keeps the English: no call
    expect(asked).toEqual(["model-a:こんにちは"]);
    expect(await run("model-b", "さようなら")).toBe("model-b says hi"); // another reading is another request
    expect(await run("model-b", "こんにちは", 0.7)).toBe("model-b says hi"); // translate again asks and replaces the stored reply
    expect(await run("model-a", "こんにちは")).toBe("model-b says hi");
    expect(asked).toEqual(["model-a:こんにちは", "model-b:さようなら", "model-b:こんにちは"]);
    expect([...store.keys()].every((k) => /^[0-9a-f]{64}$/.test(k))).toBe(true); // the items hash: the store adds page and prompt
  } finally { globalThis.fetch = realFetch; }
});

// Two images of one sliced strip are each analysed with the other's rows (background.ts): a balloon on their join is found whole by both and the centre of its
// lettering decides, once. The page's own rows are detected as without neighbours: what a tile holding a neighbour's rows sees only there changes nothing (a stamp
// that was found once the margins made the tiles taller was translated and erased).
test("a balloon on a join is translated by exactly one of the two images, at any offset, and a neighbour's rows change no other reading", async () => {
  const realFetch = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = (async () => { asked++; return response({ data: { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: "speech", en: "Hey!", same_as: null }], glossary_add: {} }) } }] } }); }) as unknown as typeof fetch;
  try {
    // finds black ink; a tile holding the neighbour's mark (mid grey) also reports a faint second block, which a tile of the page alone misses
    const detect: Env["detect"] = async (chw, w, h) => {
      let x1 = 640, y1 = 640, x2 = 0, y2 = 0, mark = false;
      for (let y = 0, i = 0; y < 640; y++) for (let x = 0; x < 640; x++, i++) {
        if (chw[i] === 0) { x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x + 1); y2 = Math.max(y2, y + 1); }
        else if (Math.abs(chw[i]! - 128 / 255) < 0.001) mark = true;
      }
      const boxes = [...(x2 ? [x1 * w / 640, y1 * h / 640, x2 * w / 640, y2 * h / 640] : []), ...(mark ? [100, 600, 200, 640] : [])];
      return { labels: Array(boxes.length / 4).fill(2), boxes, scores: Array(boxes.length / 4).fill(0.9) };
    };
    let tiles = 0, painted: number[] = [];
    const env: Env = { settings, log() {}, ocr: async () => ({ text: "안녕하세요", ruby: [] }), patch: async (img) => (painted.push(img.height), "AA=="), detect: (chw, w, h) => (tiles++, detect(chw, w, h)) };
    // 720 rows both images are read with: the join is row 360, the lettering a block of ink centred on row `at`, the neighbour's mark at the far edge of its rows
    const stacked = (at: number, mark: number): Img => {
      const data = new Uint8ClampedArray(720 * 720 * 4).fill(255);
      const paint = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.fill(v, (y * 720 + x) * 4, (y * 720 + x) * 4 + 3); };
      paint(320, at - 20, 400, at + 20, 0);
      paint(100, 600, 200, 640, 8);
      paint(0, mark, 720, mark + 8, 128);
      return { data, width: 720, height: 720 };
    };
    for (const centre of [200, 290, 359, 360, 361, 430]) {
      asked = tiles = 0;
      painted = [];
      const units = [];
      for (const [page, mark] of [[[0, 360], 712], [[360, 720], 0]] as [[number, number], number][]) { // the upper image with the lower's rows, the lower with the upper's
        const analysis = await analyzeImage(env, stacked(centre, mark), { page, own: page });
        const mine = page[0] <= centre && centre < page[1];
        const atJoin = centre >= 359 && centre <= 361; // the lettering ends at the join: what a later neighbour could change (content.ts `joinLate`)
        expect(analysis.ends).toEqual({ above: page[0] > 0 && atJoin, below: page[1] < 720 && atJoin });
        expect(analysis.sources).toHaveLength(mine ? 1 : 0); // the story gets the line once
        units.push(...await analysis.translate({ previous: [], glossary: {} }));
      }
      expect(units).toHaveLength(1);
      expect(asked).toBe(1); // the other one is not sent to the translator
      // a tile across the join, and the neighbour's rows at all, only where the page shows something at it
      const touching = centre >= 359 && centre <= 361;
      expect(tiles).toBe(touching ? 4 : 2);
      expect(painted).toEqual([touching ? 720 : 360]);
    }
  } finally { globalThis.fetch = realFetch; }
});

test("a word drawn out over two Japanese columns reaches the translator whole", async () => {
  expect(joinStretched("やぁー\nだぁーっ!!")).toBe("やぁーだぁーっ!!");
  expect(joinStretched("いやぁ〜\nイイねぇ!")).toBe("いやぁ〜イイねぇ!");
  for (const kept of ["大丈夫\nおじさん", "そっか~!\nいいね", "야아~\n싫어", "哎呀~\n不要", "あー\n…"]) expect(joinStretched(kept)).toBe(kept);
  let sent = "";
  await withNetwork({ "api.cline.bot": (body) => { sent = JSON.stringify(body); return completion(JSON.stringify({ items: [{ id: 1, kind: "shout", en: "No!", same_as: null }] })); } }, async () => {
    await (await analyzeImage({ settings: config("clinepass", { clinepass: "k" }), detect: inBubble, log() {}, patch: async () => "AA==", ocr: async () => ({ text: "やぁー\nだぁーっ!!", ruby: [] }) }, image())).translate(fresh());
  });
  expect(sent).toContain("やぁーだぁーっ!!");
});

test("a balloon without a letter stays as drawn; one with words is lettered", async () => {
  const lettered = async (src: string) => {
    let units: Unit[] = [];
    await withNetwork({ "api.cline.bot": () => completion(JSON.stringify({ items: [{ id: 1, kind: "speech", en: "Hey?!", same_as: null }] })) }, async () => {
      units = await (await analyzeImage({ settings: config("clinepass", { clinepass: "k" }), detect: inBubble, log() {}, patch: async () => "AA==", ocr: async () => ({ text: src, ruby: [] }) }, image())).translate(fresh());
    });
    return units.length;
  };
  for (const src of ["……", "!?", "！？", "♥", "50%"]) expect(await lettered(src)).toBe(0);
  for (const src of ["え!?", "……あ", "JUJU ♥"]) expect(await lettered(src)).toBe(1);
});
