import { afterAll, beforeAll, expect, test } from "bun:test";
import "fake-indexeddb/auto";
import { hiddenAhead, pagesAhead, readingDirection, type Box, type Page } from "../src/reader";
import { analyzeImage, type Env } from "../src/pipeline";
import { complete, ping, provider } from "../src/providers";
import { DEFAULTS, PROVIDER_IDS, PROVIDERS, type Settings } from "../src/settings";
import { cleanEntries } from "../src/glossary";

// One behaviour test per named number of reader.ts, providers.ts and glossary.ts that no other test pins at its edge
// (the numbers are documented where they are defined). Each test fails when its number or rule is changed.

// ---- reader.ts: a hidden image is a page of the reader
type Fake = { parentElement: Fake | null; localName: string; className: string; clientWidth: number; clientHeight: number; complete: boolean; currentSrc: string; src: string; naturalWidth: number; naturalHeight: number; closest(sel: string): unknown };
const el = (over: Partial<Fake> = {}, parent: Fake | null = null): Fake => ({ parentElement: parent, localName: "div", className: "", clientWidth: 0, clientHeight: 0, complete: true, currentSrc: "", src: "", naturalWidth: 0, naturalHeight: 0, closest: () => null, ...over });
const page = (box: Fake, n: number, over: Partial<Fake> = {}) => el({ localName: "img", src: `https://cdn.example/${n}.png`, currentSrc: `https://cdn.example/${n}.png`, naturalWidth: 1200, naturalHeight: 1700, ...over }, box);
/** Names of the hidden pages `hiddenAhead` takes after a shown page of `shownW` x `shownH` natural px, given hidden pages of `w` x `h` (two of them unless `count`). */
const taken = (shownW: number, shownH: number, w: number, h: number, count = 2, limit?: number) => {
  const box = el(), shown = page(box, 1, { clientWidth: 900, clientHeight: 1200, naturalWidth: shownW, naturalHeight: shownH });
  const rest = Array.from({ length: count }, (_, i) => page(box, i + 2, { naturalWidth: w, naturalHeight: h }));
  return hiddenAhead(shown as unknown as HTMLImageElement, [shown, ...rest] as unknown as HTMLImageElement[], limit).map((i) => i.src.split("/").pop());
};

test("a hidden image is a reader page only from 400 px wide", () => {
  expect(taken(400, 560, 400, 560)).toEqual(["2.png", "3.png"]);
  expect(taken(400, 560, 399, 560)).toEqual([]);
});

test("a hidden image is a reader page only within half to double the shown width", () => {
  expect(taken(1200, 1700, 600, 840)).toEqual(["2.png", "3.png"]);
  expect(taken(1200, 1700, 599, 840)).toEqual([]);
  expect(taken(1200, 1700, 2400, 3360)).toEqual(["2.png", "3.png"]);
  expect(taken(1200, 1700, 2401, 3360)).toEqual([]);
});

test("a hidden image is a reader page only from 0.6 of its width in height", () => {
  expect(taken(1000, 1400, 1000, 600)).toEqual(["2.png", "3.png"]);
  expect(taken(1000, 1400, 1000, 599)).toEqual([]);
  expect(taken(1000, 1400, 800, 600)).toEqual(["2.png", "3.png"]); // senmanga's ajax-loader.gif is 800x600: 0.75 passes (a known limit, PLAN §9)
});

test("one hidden page is no page list, two are", () => {
  expect(taken(1200, 1700, 1200, 1700, 1)).toEqual([]);
  expect(taken(1200, 1700, 1200, 1700, 2)).toEqual(["2.png", "3.png"]);
  // only images that pass the page test count towards the two
  const box = el(), shown = page(box, 1, { clientWidth: 900, clientHeight: 1200 });
  const all = [shown, page(box, 2), page(box, 3, { naturalWidth: 300, naturalHeight: 450 })] as unknown as HTMLImageElement[];
  expect(hiddenAhead(shown as unknown as HTMLImageElement, all)).toEqual([]);
});

test("the hidden-page look-ahead stops at three unless told otherwise", () => {
  expect(taken(1200, 1700, 1200, 1700, 6)).toEqual(["2.png", "3.png", "4.png"]);
  expect(taken(1200, 1700, 1200, 1700, 6, 5)).toHaveLength(5);
});

// ---- reader.ts: reading direction and pages ahead
const box = (left: number, width: number, height = 765, top = 0): Box => ({ left, top, right: left + width, bottom: top + height });

test("pages differing by 2 px are one size, 3 px are not", () => {
  const sideways = (widths: number[], heights: number[] = widths.map(() => 765)) => widths.map((w, i) => box(-i * 600, w, heights[i]));
  expect(readingDirection(sideways([538, 540, 538]))).toBe("rtl"); // widths 2 px apart still step
  expect(readingDirection(sideways([538, 541, 538]))).toBe("down"); // 3 px: no step counted, the strip default
  expect(readingDirection(sideways([538, 538, 538], [765, 767, 765]))).toBe("rtl"); // heights 2 px apart
  expect(readingDirection(sideways([538, 538, 538], [765, 768, 765]))).toBe("down");
});

test("a page is ahead within 8 viewports of the reader, and the next page always", () => {
  const view = { width: 1280, height: 900 };
  const strip = (tops: number[]): Page<number>[] => tops.map((top, el) => ({ el, box: box(0, 538, 765, top) }));
  expect(pagesAhead(strip([0, 1000, 7110]), view, 10)).toEqual([1, 2]); // 7.9 screens
  expect(pagesAhead(strip([0, 1000, 7200]), view, 10)).toEqual([1]); // exactly 8: the page after the next is too far
  // tall strips (a webtoon page is ~10 screens): the next one starts 10 screens down and is ahead anyway, the one after it is not
  expect(pagesAhead(strip([0, 9000, 18000]), view, 10)).toEqual([1]);
  expect(pagesAhead(strip([0, 9000, 18000]), view, 0)).toEqual([]); // the user's look-ahead of 0 still means none
  expect(pagesAhead(strip([-8000, 1000]), view, 10)).toEqual([1]); // two screens into a strip: the next page, as before
  expect(pagesAhead(strip([-12000, -1000]), view, 10)).toEqual([]); // nothing beyond the screen: pages behind are never ahead
});

// ---- providers.ts
async function withFetch<T>(reply: (body: Record<string, unknown>) => Response, run: () => Promise<T>) {
  const real = globalThis.fetch, bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => { const b = JSON.parse(String(init!.body)); bodies.push(b); return reply(b); }) as typeof fetch;
  try { return { result: await run(), bodies }; } finally { globalThis.fetch = real; }
}

test("Claude is asked for at most 8192 output tokens", async () => {
  const { bodies } = await withFetch(() => Response.json({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
    () => provider("claude", { key: "k", model: "claude-test" }).chat("s", "u"));
  expect(bodies.map((b) => b.max_tokens)).toEqual([8192]);
});

// ChatGPT needs a sign-in (tokens in IndexedDB, as chatgpt.ts keeps them) before `complete` will send anything.
if (!("browser" in globalThis)) Object.assign(globalThis, { browser: { storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } } } });
async function authDb(value: object) {
  const open = Promise.withResolvers<IDBDatabase>(), r = indexedDB.open("translator-auth", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("auth");
  r.onsuccess = () => open.resolve(r.result);
  const tx = (await open.promise).transaction("auth", "readwrite"), done = Promise.withResolvers<void>();
  tx.objectStore("auth").put(value, "chatgpt");
  tx.oncomplete = () => done.resolve();
  await done.promise;
}
beforeAll(async () => { await authDb({ hostId: "h", clientId: "c", access: "a", refresh: "r", expiresAt: Date.now() + 3_600_000 }); });
afterAll(async () => { await authDb({ hostId: "h" }); }); // signed out again: other files expect it

/** Runs `start()` on a virtual clock (setTimeout and AbortSignal.timeout jump from timer to timer, `fetch` is `fetchFn`) until it settles or `stopAt` ms have passed. */
async function virtual<T>(fetchFn: (init: RequestInit, now: number) => Promise<Response>, start: () => Promise<T>, stopAt = Infinity) {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, fetch: globalThis.fetch, timeout: AbortSignal.timeout };
  const timers = new Map<number, { at: number; fn: () => void }>(), out: { value?: T; error?: unknown; end: number } = { end: -1 };
  let now = 0, seq = 0, done = false;
  globalThis.setTimeout = ((fn: () => void, ms = 0) => { timers.set(++seq, { at: now + ms, fn }); return seq; }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => { timers.delete(id); }) as typeof clearTimeout;
  AbortSignal.timeout = (ms: number) => { const c = new AbortController(); setTimeout(() => c.abort(new DOMException("timed out", "TimeoutError")), ms); return c.signal; };
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => fetchFn(init!, now)) as typeof fetch;
  const flush = async () => { for (let i = 0; i < 8; i++) { const next = Promise.withResolvers<void>(); setImmediate(next.resolve); await next.promise; } };
  try {
    void start().then((v) => { out.value = v; }, (e) => { out.error = e; }).finally(() => { out.end = now; done = true; });
    await flush();
    for (let idle = 0; !done && now <= stopAt;) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) { if (++idle > 50) break; await flush(); continue; }
      idle = 0; timers.delete(next[0]); now = Math.max(now, next[1].at); next[1].fn(); await flush();
    }
    return out;
  } finally {
    Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout, fetch: real.fetch });
    AbortSignal.timeout = real.timeout;
  }
}
/** A request that never answers and ends when it is aborted. */
const hang = (init: RequestInit) => {
  const { promise, reject } = Promise.withResolvers<Response>();
  init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
  return promise;
};
const onlyProvider = (id: "chatgpt" | "clinepass"): Settings => ({ ...DEFAULTS, provider: id, fallback: false,
  providers: Object.fromEntries(PROVIDER_IDS.map((p) => [p, { key: p === "clinepass" && id === "clinepass" ? "k" : "", model: PROVIDERS[p].model }])) as Settings["providers"] });

test("a ChatGPT duplicate goes out after 6 s, not 4", async () => {
  const sent: number[] = [];
  await virtual((init, now) => { sent.push(now); return hang(init); }, () => complete(onlyProvider("chatgpt"), "s", "u", (t) => t).catch(() => undefined), 7_000);
  expect(sent.slice(0, 2)).toEqual([0, 6_000]);
});

test("the Test button gives up after 30 s", async () => {
  const out = await virtual(hang, () => ping(onlyProvider("clinepass"), "clinepass"));
  expect(out.error).toBeInstanceOf(Error);
  expect(out.end).toBe(30_000);
});

test("error text is kept to 200 characters, and 80 of it reach the log", async () => {
  const body = JSON.stringify({ error: { message: "x".repeat(300) } }), log: string[] = [];
  const out = await virtual(async () => new Response(body, { status: 503 }), () => complete(onlyProvider("clinepass"), "s", "u", (t) => t, (m) => log.push(m)));
  expect((out.error as Error).message).toBe(`ClinePass HTTP 503: ${"x".repeat(200)}`);
  expect(log[0]).toBe(`ClinePass failed (${`ClinePass HTTP 503: ${"x".repeat(200)}`.slice(0, 80)}), retrying`);
});

// ---- glossary.ts: how many earlier lines the model is sent
const line = (i: number) => `대사 ${i}`;
test("the model is sent the last 40 earlier lines", async () => {
  const sent: { previous: string[] }[] = [], real = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(JSON.parse(String(init?.body)).messages[1].content));
    return Response.json({ data: { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: "shout", en: "Hey!", same_as: null }], glossary_add: {} }) } }] } });
  }) as typeof fetch;
  const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 110; y < 150; y++) for (let x = 110; x < 230; x++) { const i = (y * width + x) * 4; data[i] = data[i + 1] = data[i + 2] = 0; }
  const env: Env = {
    settings: { ...DEFAULTS, provider: "clinepass", fallback: false, providers: { ...DEFAULTS.providers, clinepass: { ...DEFAULTS.providers.clinepass, key: "k" } } },
    detect: async () => ({ labels: [2], boxes: [100, 100, 240, 160], scores: [0.9] }), log() {},
    ocr: async (_img, lang) => ({ text: lang === "latin" ? "¡OYE!" : "OYE", ruby: [] }), patch: async () => "AA==",
  };
  try {
    const earlier = Array.from({ length: 50 }, (_, i) => line(i));
    await (await analyzeImage(env, { data, width, height })).translate({ previous: earlier, glossary: {} });
    expect(sent[0]!.previous).toEqual(earlier.slice(-40));
    const few = earlier.slice(0, 5);
    await (await analyzeImage(env, { data, width, height })).translate({ previous: few, glossary: {} });
    expect(sent[1]!.previous).toEqual(few); // fewer than the limit: all of them
  } finally { globalThis.fetch = real; }
});

test("a long run of one character is sent cut to 12", async () => {
  const sent: { previous: string[]; items: { src: string }[] }[] = [], real = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(JSON.parse(String(init?.body)).messages[1].content));
    return Response.json({ data: { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: "shout", en: "No!", same_as: null }], glossary_add: {} }) } }] } });
  }) as typeof fetch;
  const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 110; y < 150; y++) for (let x = 110; x < 230; x++) { const i = (y * width + x) * 4; data[i] = data[i + 1] = data[i + 2] = 0; }
  const env: Env = {
    settings: { ...DEFAULTS, provider: "clinepass", fallback: false, providers: { ...DEFAULTS.providers, clinepass: { ...DEFAULTS.providers.clinepass, key: "k" } } },
    detect: async () => ({ labels: [2], boxes: [100, 100, 240, 160], scores: [0.9] }), log() {},
    ocr: async () => ({ text: `いや${"あ".repeat(61)}`, ruby: [] }), patch: async () => "AA==",
  };
  try {
    await (await analyzeImage(env, { data, width, height })).translate({ previous: [`${"あ".repeat(30)}はい`, "あ".repeat(12)], glossary: {} });
    expect(sent[0]!.items[0]!.src).toBe(`いや${"あ".repeat(12)}`);
    expect(sent[0]!.previous).toEqual([`${"あ".repeat(12)}はい`, "あ".repeat(12)]); // a run of exactly 12 stays
  } finally { globalThis.fetch = real; }
});

test("an edited glossary holds at most 300 entries, terms of 80 and English of 200 characters", () => {
  const row = (i: number, term = `t${i}`, en = "e") => ({ src: term, en });
  expect(cleanEntries(Array.from({ length: 300 }, (_, i) => row(i)))).toHaveProperty("entries");
  expect(cleanEntries(Array.from({ length: 301 }, (_, i) => row(i)))).toHaveProperty("error");
  expect(cleanEntries([row(0, "a".repeat(80))])).toHaveProperty("entries");
  expect(cleanEntries([row(0, "a".repeat(81))])).toHaveProperty("error");
  expect(cleanEntries([row(0, "a", "b".repeat(200))])).toHaveProperty("entries");
  expect(cleanEntries([row(0, "a", "b".repeat(201))])).toHaveProperty("error");
});
