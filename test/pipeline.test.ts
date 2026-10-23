import { expect, test } from "bun:test";
import "fake-indexeddb/auto";
import { accessToken, login, logout, status } from "../src/chatgpt";
import { analyzeImage, itemScanner, json, type Context, type Env, type Img, type Unit } from "../src/pipeline";
import { complete, FIRST_TEXT, STREAM_GAP } from "../src/providers";
import { DEFAULTS, modelTag, normalize, PROVIDER_IDS, PROVIDERS, siteKey, type ProviderId, type Settings } from "../src/settings";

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
    expect(sent[0]?.where).toBe("bubble");
    expect(bubble.map((u) => [u.kind, u.en])).toEqual([["shout", "Ah!"]]);
  } finally {
    globalThis.fetch = realFetch;
  }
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
  const run = async () => (await analyzeImage({ settings: config("clinepass", { clinepass: "cline-key", openrouter: orKey }, orKey !== ""), detect: freeText, ocr: async () => "안녕", jpeg: async () => "AA==", log() {} }, image())).translate({ previous: [], glossary: {} });
  const viaCline = () => calls.every((c) => c.url.includes("api.cline.bot"));
  try {
    expect((await run())[0]?.en).toBe("OpenRouter"); // limit → the fallback, with its own model and key
    expect(calls.filter((c) => c.url.includes("openrouter.ai")).every((c) => c.model === "deepseek/deepseek-v4.1-flash" && c.auth === "Bearer or-key")).toBe(true);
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
const store: Record<string, unknown> = {}; // browser.storage.local (content-script readable: must never keep OAuth tokens)
let captureUrl: ((d: { url: string; tabId: number }) => { cancel?: boolean }) | undefined, createdTab = 0, openedUrl = "";
let tabOpened = Promise.withResolvers<void>();
Object.assign(globalThis, { browser: {
  storage: { local: {
    get: async (k: string) => ({ [k]: store[k] }),
    set: async (items: Record<string, unknown>) => { Object.assign(store, items); },
    remove: async (k: string | string[]) => { for (const key of [k].flat()) delete store[key]; },
  } },
  webRequest: { onBeforeRequest: { addListener: (fn: typeof captureUrl) => { captureUrl = fn; } } },
  tabs: {
    create: async (p: { url: string }) => { openedUrl = p.url; queueMicrotask(tabOpened.resolve); return { id: ++createdTab }; },
    remove: async () => {}, onRemoved: { addListener() {}, removeListener() {} },
  },
} });
async function authDb(value?: object) {
  const open = Promise.withResolvers<IDBDatabase>();
  const r = indexedDB.open("translator-auth", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("auth");
  r.onsuccess = () => open.resolve(r.result);
  r.onerror = () => open.reject(r.error);
  const db = await open.promise;
  const done = Promise.withResolvers<any>();
  const tx = db.transaction("auth", value ? "readwrite" : "readonly");
  const req = value ? tx.objectStore("auth").put(value, "chatgpt") : tx.objectStore("auth").get("chatgpt");
  tx.oncomplete = () => done.resolve(req.result);
  tx.onabort = () => done.reject(tx.error);
  return done.promise;
}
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
      body: typeof raw === "string" ? JSON.parse(raw) : Object.fromEntries(raw as URLSearchParams),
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
  await authDb({ hostId: "urn:uuid:x", clientId: "oaiapp_x", access: "tok", refresh: "r", expiresAt: Date.now() + 3_600_000 });
  const keys = { clinepass: "k-cline", openrouter: "k-or" };
  await withNetwork({
    "api.cline.bot": () => response({ data: { choices: [{ message: { content: "hello" } }] } }),
    "openrouter.ai": () => completion("hello"),
    "api.openai.com": () => stream({ type: "response.output_text.delta", delta: "hel" }, { type: "response.output_text.delta", delta: "lo" }, { type: "response.completed" }),
  }, async (calls) => {
    const request = async (id: ProviderId) => {
      calls.length = 0;
      expect(await complete(config(id, keys), "sys", "usr", (t) => t)).toBe("hello");
      expect(hosts(calls)).toHaveLength(1); // the default provider only, even with other keys set
      return calls[0]!;
    };
    expect(await request("clinepass")).toMatchObject({ path: "/api/v1/chat/completions", headers: { Authorization: "Bearer k-cline" }, body: { model: PROVIDERS.clinepass.model, reasoning: { enabled: false } } });
    expect(await request("openrouter")).toMatchObject({ headers: { Authorization: "Bearer k-or" }, body: { model: "deepseek/deepseek-v4.1-flash", messages: [{ role: "system", content: "sys" }, { role: "user", content: "usr" }] } });
    expect(PROVIDER_IDS).toEqual(["chatgpt", "clinepass", "openrouter"]); // API-key-only Gemini and Claude are gone
    expect(await request("chatgpt")).toMatchObject({ path: "/v1/responses", headers: { Authorization: "Bearer tok" }, body: { model: "gpt-6-luna", instructions: "sys", input: [{ role: "user", content: "usr" }], store: false, stream: true, reasoning: { effort: "none" } } });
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
  });
});

test("fallback off fails with the default's error; on tries the other configured providers in order", async () => {
  await authDb({ hostId: "urn:uuid:x" }); // not signed in: skipped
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

test("ChatGPT tokens live in IndexedDB, refresh safely across logout, and guard concurrent login", async () => {
  const refreshes: string[] = [];
  let valid = "new";
  const refreshReached = Promise.withResolvers<void>(), releaseRefresh = Promise.withResolvers<void>();
  const ask = () => complete(config("chatgpt", {}), "s", "u", (t) => t);
  await withNetwork({
    "auth.openai.com": async (c) => {
      if (c.path.endsWith("/revoke")) return new Response("", { status: 200 });
      if (c.body.refresh_token === "slow") { refreshReached.resolve(); await releaseRefresh.promise; }
      if (c.body.refresh_token === "dead") return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      refreshes.push(c.body.refresh_token);
      return response({ access_token: valid, refresh_token: `r${refreshes.length + 1}`, expires_in: 3600 });
    },
    "api.openai.com": (c) => c.headers.Authorization === `Bearer ${valid}`
      ? stream({ type: "response.output_text.delta", delta: "hi" }, { type: "response.completed" }) : failure(401, "invalid_jwt"),
  }, async () => {
    await authDb({ hostId: "urn:uuid:x", clientId: "oaiapp_x", access: "old", refresh: "r1", expiresAt: Date.now() - 1 });
    expect(store.chatgpt).toBeUndefined();
    expect(await ask()).toBe("hi");
    expect(refreshes).toEqual(["r1"]);
    expect(await authDb()).toMatchObject({ access: "new", refresh: "r2" }); // stored in IndexedDB, never storage.local
    expect(store.chatgpt).toBeUndefined();
    expect(store.chatgptSignedIn).toBe(true);
    expect(await ask()).toBe("hi"); // still valid: no refresh
    expect(refreshes).toHaveLength(1);
    valid = "newer"; // the server dropped the token early: one forced refresh, then the call is retried
    expect(await ask()).toBe("hi");
    expect(refreshes).toEqual(["r1", "r2"]);

    // Stale refresh in flight when logout runs must not restore the signed-out session.
    await authDb({ hostId: "urn:uuid:x", clientId: "oaiapp_x", access: "old", refresh: "slow", expiresAt: Date.now() - 1 });
    const stale = accessToken(true);
    await refreshReached.promise;
    await logout();
    releaseRefresh.resolve();
    await expect(stale).rejects.toThrow("session changed");
    expect((await status()).signedIn).toBe(false);

    await authDb({ hostId: "urn:uuid:x", clientId: "oaiapp_x", access: "old", refresh: "dead", expiresAt: Date.now() - 1 });
    await expect(ask()).rejects.toThrow("sign in again");
    expect(await authDb()).toEqual({ hostId: "urn:uuid:x", clientId: "oaiapp_x" });
    await expect(ask()).rejects.toThrow("isn't set up"); // signed out until the next sign-in

    // Concurrent login() is rejected synchronously before opening a second tab.
    tabOpened = Promise.withResolvers<void>();
    const firstLogin = login().catch((e: Error) => e.message);
    await expect(login()).rejects.toThrow("already open");
    await tabOpened.promise;
    const redirectUri = new URL(openedUrl).searchParams.get("redirect_uri")!;
    captureUrl!({ url: `${redirectUri}?error=access_denied`, tabId: createdTab });
    expect(await firstLogin).toBe("Sign-in was cancelled");
  });
});

test("refusal-only or empty completions fail instead of caching an empty translation", async () => {
  await authDb({ hostId: "urn:uuid:x", clientId: "oaiapp_x", access: "tok", refresh: "r", expiresAt: Date.now() + 3_600_000 });
  await withNetwork({
    "api.openai.com": () => stream({ type: "response.refusal.delta", delta: "I cannot translate that." }, { type: "response.completed" }),
    "openrouter.ai": () => completion('{"items":[{"id":1,"kind":"speech","en":"Recovered","same_as":null}]}'),
  }, async () => {
    const env = (fallback: boolean): Env => ({
      settings: config("chatgpt", { openrouter: "or-key" }, fallback),
      detect: freeText, ocr: async () => "안녕", jpeg: async () => "AA==", log() {},
    });
    await expect((await analyzeImage(env(false), image())).translate({ previous: [], glossary: {} })).rejects.toThrow("I cannot translate that.");
    const units = await (await analyzeImage(env(true), image())).translate({ previous: [], glossary: {} });
    expect(units[0]?.en).toBe("Recovered");
  });
});

test("old settings migrate to ClinePass with OpenRouter as fallback; the cache tag follows provider and model", () => {
  const old = normalize({ orKey: "or", clineKey: "cl", translator: "cline-pass/deepseek-v4.1-flash", caps: true });
  expect(old).toMatchObject({
    provider: "clinepass", fallback: true, font: "scanlation",
    providers: { clinepass: { key: "cl", model: PROVIDERS.clinepass.model }, openrouter: { key: "or", model: "deepseek/deepseek-v4.1-flash" } },
  });
  expect(normalize({ orKey: "", clineKey: "cl", translator: "whatever" })).toMatchObject({ provider: "clinepass", fallback: false });
  expect(normalize(old)).toEqual(old); // the new shape is stable
  // the old ClinePass default (DeepSeek, which thinks for 7-25 s) moves to the new one once; DeepSeek chosen since (the rev is stored) or any other model stays
  const saved = { provider: "clinepass", providers: { clinepass: { key: "cl", model: " cline-pass/deepseek-v4.1-flash " } } };
  expect(normalize(saved).providers.clinepass.model).toBe(PROVIDERS.clinepass.model);
  expect(normalize(normalize(saved)).providers.clinepass.model).toBe(PROVIDERS.clinepass.model);
  const chosen = { ...saved, rev: normalize(saved).rev, providers: { clinepass: { key: "cl", model: "cline-pass/deepseek-v4.1-flash" } } };
  expect(normalize(chosen).providers.clinepass.model).toBe("cline-pass/deepseek-v4.1-flash");
  expect(normalize({ providers: { clinepass: { key: "cl", model: "cline-pass/kimi-k3" } } }).providers.clinepass.model).toBe("cline-pass/kimi-k3");
  expect(normalize("junk")).toEqual(DEFAULTS);
  expect(DEFAULTS.font).toBe("scanlation"); // no __WILD_WORDS__ define under bun test: a PERSONAL_BUILD=1 build defaults to "wildwords"
  // the old `caps` boolean → a font; false was only the old default, so it takes the new one; a stored font wins over it
  expect(normalize({ provider: "chatgpt", caps: false }).font).toBe("scanlation");
  expect(normalize({ provider: "chatgpt", caps: true }).font).toBe("scanlation");
  expect(normalize({ font: "wildwords" }).font).toBe("scanlation"); // this build doesn't bundle Wild Words
  expect(normalize({ font: "boogaloo", caps: true }).font).toBe("boogaloo");
  expect(normalize({ font: "nope" }).font).toBe("scanlation");
  // removed API-key-only providers: the saved default falls back to the build's default and their configs are dropped
  const dropped = normalize({ provider: "gemini", providers: { gemini: { key: "g", model: "m" }, claude: { key: "k", model: "m" }, openrouter: { key: "or", model: "" } } });
  expect(dropped.provider).toBe(DEFAULTS.provider);
  expect(Object.keys(dropped.providers)).toEqual([...PROVIDER_IDS]);
  expect(dropped.providers.openrouter).toEqual({ key: "or", model: "deepseek/deepseek-v4.1-flash" });
  const withFallback = config("chatgpt", { openrouter: "secret-a" }, true);
  const renamedFallback = { ...withFallback, providers: { ...withFallback.providers, openrouter: { key: "secret-a", model: "google/gemini-3.5-flash-lite" } } };
  const rekeyedFallback = { ...withFallback, providers: { ...withFallback.providers, openrouter: { key: "secret-b", model: withFallback.providers.openrouter.model } } };
  expect(modelTag(withFallback)).not.toBe(modelTag(renamedFallback)); // fallback model participates in cache identity
  expect(modelTag(withFallback)).toBe(modelTag(rekeyedFallback)); // API keys never enter cache keys
  expect(modelTag(withFallback)).not.toContain("secret");
  const tags = [old, config("openrouter", {}), { ...old, providers: { ...old.providers, clinepass: { key: "cl", model: "cline-pass/other" } } }].map(modelTag);
  expect(new Set(tags).size).toBe(3);
});


test("site enablement survives chapter changes without leaking to another host", () => {
  const first = siteKey("https://manhwa.example/webtoon/story/chapter-116");
  expect(siteKey("https://www.manhwa.example/webtoon/story/chapter-117#reader")).toBe(first);
  expect(siteKey("https://different.cc/webtoon/story/chapter-117")).not.toBe(first);
});

// --- streaming: items are lettered as the reply's text arrives
const sse = (...events: object[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const delta = (content: string) => ({ choices: [{ delta: { content }, finish_reason: null }] });
const stop = { choices: [{ delta: {}, finish_reason: "stop" }] };
const pieces = (text: string, n: number) => Array.from({ length: Math.ceil(text.length / n) }, (_, i) => text.slice(i * n, (i + 1) * n));
/** Lets a test await a condition on state that callbacks of the code under test change (no sleeping): call `poke` from them. */
function watcher() {
  const waiting: { ok: () => boolean; res: () => void }[] = [];
  return {
    poke: () => { for (const w of waiting.splice(0)) if (w.ok()) w.res(); else waiting.push(w); },
    until: (ok: () => boolean) => {
      if (ok()) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waiting.push({ ok, res: resolve });
      return promise;
    },
  };
}

test("the incremental reply parser finds the same items as the full parse, however the text is cut", () => {
  const replies = [
    // escapes, braces and brackets inside strings, <br/>, a surrogate pair, same_as, extra nested fields, trailing prose
    `{"items":[{"id":1,"kind":"speech","en":"He said \\"go {now}\\" \\\\ [ok]","same_as":null},{"id":2,"kind":"chat","en":"A<br/>B 😀 ♥ 안녕","same_as":1},{"id":3,"kind":"sfx","en":"","same_as":null,"extra":{"n":[1,{"x":"}"}]}}],"glossary_add":{"김":"Kim {x}"}}\n trailing {prose}`,
    "Here you go:\n```json\n" + `{"glossary_add":{"a":"b"},"items":[{"id":1,"en":"x"},{"id":2,"en":"y"}]}` + "\n```",
    `{"items":[]}`,
  ];
  for (const text of replies) {
    const want = json(text).items as unknown[];
    const bytes = new TextEncoder().encode(text);
    for (let k = 0; k <= bytes.length; k++) { // cut at every byte: the decoder holds back half a character, as the provider layer's does
      const decoder = new TextDecoder(), head = decoder.decode(bytes.subarray(0, k), { stream: true }), scan = itemScanner();
      expect([...scan(head), ...scan(head + decoder.decode(bytes.subarray(k)))]).toEqual(want);
    }
    const scan = itemScanner(), got: unknown[] = [];
    for (let k = 1; k <= text.length; k++) got.push(...scan(text.slice(0, k))); // one character at a time
    expect(got).toEqual(want);
    const again = itemScanner();
    again(text);
    again(text.slice(0, 3)); // a retried request streams the reply from its start...
    expect(again(text)).toEqual(want); // ...so everything is found again
  }
});

// three free-text lines: ids 1 and 2 stack into one block (2 continues 1), id 3 is far below
const stacked = (): Img => {
  const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const [y1, y2] of [[100, 130], [134, 164], [400, 430]]) for (let y = y1!; y < y2!; y++) for (let x = 100; x < 240; x++) {
    const i = (y * width + x) * 4; data[i] = data[i + 1] = data[i + 2] = 0;
  }
  return { data, width, height };
};
const threeLines = async () => ({ labels: [2, 2, 2], boxes: [100, 100, 240, 130, 100, 134, 240, 164, 100, 400, 240, 430], scores: [0.9, 0.9, 0.9] });
const page = (settings: Settings) => analyzeImage({ settings, detect: threeLines, ocr: async () => "안녕하세요", jpeg: async () => "AA==", log() {} }, stacked());
const fresh = (): Context => ({ previous: [], glossary: {} });
const items = (en: [string, string]) => [
  { id: 1, kind: "speech", en: en[0], same_as: null }, { id: 2, kind: "speech", en: "", same_as: 1 }, { id: 3, kind: "speech", en: en[1], same_as: null },
].map((i) => JSON.stringify(i));
const reply = (en: [string, string]) => `{"items":[${items(en).join(",")}],"glossary_add":{"김민수":"Kim Min-su"}}`;

test("a streamed reply gives the same units as the whole reply; a merged block waits for its continuation", async () => {
  const text = reply(["Hello there, friend", "Bye"]), set = config("clinepass", { clinepass: "k" });
  await withNetwork({ "api.cline.bot": (c) => c.body.stream ? sse(...pieces(text, 7).map(delta), stop) : completion(text) }, async (calls) => {
    const whole = await (await page(set)).translate(fresh());
    expect(calls.map((c) => c.body.stream)).toEqual([undefined]); // no consumer: the reply is requested whole
    expect(whole.map((u) => [u.id, u.en])).toEqual([[1, "Hello there, friend"], [3, "Bye"]]);
    const batches: number[][] = [];
    const streamed = await (await page(set)).translate(fresh(), { plan() {}, units: (us) => batches.push(us.map((u) => u.id!)) });
    expect(calls.at(-1)!.body.stream).toBe(true);
    expect(streamed).toEqual(whole);
    expect(batches.flat().sort()).toEqual([1, 3]); // every unit delivered once, however the text was cut
  });

  // gated stream, items out of order: item 3 is lettered the moment its object closes; the merged block (1 + 2) waits for item 2
  const gate = { push: (_: string) => {}, end: () => {} };
  const body = new ReadableStream<Uint8Array>({ start(c) {
    const enc = new TextEncoder();
    gate.push = (t) => c.enqueue(enc.encode(`data: ${JSON.stringify(delta(t))}\n\n`));
    gate.end = () => { c.enqueue(enc.encode(`data: ${JSON.stringify(stop)}\n\n`)); c.close(); };
  } });
  await withNetwork({ "api.cline.bot": () => new Response(body, { headers: { "content-type": "text/event-stream" } }) }, async () => {
    const w = watcher(), planned: number[] = [], got: Unit[] = [], [one, two, three] = items(["Hello there, friend", "Bye"]);
    const done = (await page(set)).translate(fresh(), { plan: (us) => { planned.push(...us.map((u) => u.id!)); w.poke(); }, units: (us) => { got.push(...us); w.poke(); } });
    gate.push(`{"items":[${one},${three}`);
    await w.until(() => got.length === 1);
    expect(planned).toEqual([1, 2, 3]); // the plan comes before any English is lettered
    expect(got.map((u) => u.id)).toEqual([3]); // item 1 is in too, but item 2 may still merge into it
    gate.push(`,${two}`);
    await w.until(() => got.length === 2);
    expect(got[1]!.id).toBe(1);
    expect(got[1]!.box.y2).toBeGreaterThan(160); // the block covers both lines
    gate.push(`],"glossary_add":{"김민수":"Kim Min-su"}}`);
    gate.end();
    expect((await done).map((u) => u.id)).toEqual([1, 3]);
  });
});

test("a stream that dies half way keeps what was lettered; the retry fills only the missing ids", async () => {
  const first = reply(["First try one", "First try three"]), second = reply(["Second try one", "Second try three"]);
  const cut = first.slice(0, first.indexOf('"id":3') + 12); // items 1 and 2 are complete, 3 is not
  let calls = 0;
  await withNetwork({ "api.cline.bot": () => ++calls === 1 ? sse(...pieces(cut, 9).map(delta)) : sse(...pieces(second, 9).map(delta), stop) }, async () => {
    const batches: number[][] = [];
    const units = await (await page(config("clinepass", { clinepass: "k" }))).translate(fresh(), { plan() {}, units: (us) => batches.push(us.map((u) => u.id!)) });
    expect(calls).toBe(2); // the truncated stream is a failure, not a short reply
    expect(batches.flat().sort()).toEqual([1, 3]); // each id once
    expect(units.map((u) => [u.id, u.en])).toEqual([[1, "First try one"], [3, "Second try three"]]); // id 1 kept from the dead stream, id 3 from the retry
  });
  // with nothing to retry on, the error surfaces
  await withNetwork({ "api.cline.bot": () => sse(delta('{"items":[')) }, async () => {
    const seen: string[] = [];
    await expect(complete(config("clinepass", { clinepass: "k" }), "s", "u", (t) => t, () => {}, (t) => seen.push(t))).rejects.toThrow("stream ended before the response completed");
    expect(seen.at(-1)).toBe('{"items":[');
  });
});

test("a retry replaces uncommitted continuation items but keeps already emitted units", async () => {
  for (const pending of [
    { id: 1, kind: "speech", en: "First line only", same_as: null },
    { id: 2, kind: "speech", en: "", same_as: 1 },
  ]) {
    let close = () => {};
    const body = new ReadableStream<Uint8Array>({ start(c) {
      const three = { id: 3, kind: "speech", en: "Already emitted", same_as: null };
      c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta(`{"items":[${JSON.stringify(pending)},${JSON.stringify(three)}`))}\n\n`));
      close = () => c.close();
    } });
    let calls = 0;
    await withNetwork({ "api.cline.bot": () => ++calls === 1
      ? new Response(body, { headers: { "content-type": "text/event-stream" } })
      : sse(delta(reply(["Combined first and second", "Replacement three"])), stop),
    }, async () => {
      const w = watcher(), got: Unit[] = [];
      const done = (await page(config("clinepass", { clinepass: "k" }))).translate(fresh(), {
        plan() {},
        units: (us) => { got.push(...us); w.poke(); },
      });
      await w.until(() => got.length === 1);
      expect(got.map((u) => u.id)).toEqual([3]);
      close(); // fail only after the pending item and the independent unit have both been processed
      const units = await done;
      expect(calls).toBe(2);
      expect(got.map((u) => u.id)).toEqual([3, 1]);
      expect(units.map((u) => [u.id, u.en])).toEqual([[1, "Combined first and second"], [3, "Already emitted"]]);
      expect(units[0]!.box.y2).toBeGreaterThan(160);
    });
  }
});

test("a server that ignores stream still answers; the text arrives at once", async () => {
  await withNetwork({ "openrouter.ai": (c) => { expect(c.body.stream).toBe(true); return completion("whole"); } }, async () => {
    const seen: string[] = [];
    expect(await complete(config("openrouter", { openrouter: "k" }), "s", "u", (t) => t, () => {}, (t) => seen.push(t))).toBe("whole");
    expect(seen).toEqual(["whole"]);
  });
});

test("hedging a slow start: the attempt that streams first is the only one heard, and the other is dropped", async () => {
  let calls = 0;
  const unanswered = () => new Promise<Response>(() => {}); // no response headers at all (a connected but silent stream is not duplicated: it is thinking)
  await withNetwork({ "api.cline.bot": () => ++calls === 1 ? unanswered() : sse(delta("ab"), delta("cd"), stop) }, async () => {
    const seen: string[] = [];
    expect(await complete(config("clinepass", { clinepass: "k" }), "s", "u", (t) => t, () => {}, (t) => seen.push(t))).toBe("abcd");
    expect(calls).toBe(2); // the duplicate started because nothing answered in time
    expect(seen).toEqual(["ab", "abcd"]);
  });
});
