import { beforeAll, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import type { Msg, TranslateReply } from "../src/ext";
import { mergeGlossary, type Pins } from "../src/glossary";

let code: string;
beforeAll(async () => {
  const built = await Bun.build({
    entrypoints: [new URL("../src/background.ts", import.meta.url).pathname], target: "browser", format: "iife",
    plugins: [{ name: "controlled-reader-replies", setup(b) {
      b.onLoad({ filter: /\/pipeline\.ts$/ }, () => ({ loader: "js", contents: "export const analyzeImage=(env,img)=>fixture.analyze(env,img);export const shifted=(u)=>u;" }));
      b.onLoad({ filter: /\/providers\.ts$/ }, () => ({ loader: "js", contents: "export const usable=async()=>['fixture'];export const ping=async()=>({});" }));
      b.onLoad({ filter: /\/models\.ts$/ }, () => ({ loader: "js", contents: "export const hasModel=async()=>true;export const cachedModel=async()=>new Uint8Array();" })); // the downloaded models are stored: no IndexedDB here
    } }],
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  code = await built.outputs[0]!.text();
});

function background(saved: Record<string, unknown> = {}, keysApi = true) {
  const changed: ((c: Record<string, unknown>, area: string) => void)[] = [];
  const data = structuredClone(saved), counts: Record<number, { ocr: number; provider: number; inpaint: number }> = {};
  const gates = new Map<string, PromiseWithResolvers<void>>(), previous: Record<number, string[]> = {};
  const failures = new Set<number>();
  const patchFailures = new Set<number>();
  const analysisFailures = new Set<number>(), fetched: string[] = [];
  const replies: Record<string, (nth: number) => { status: number; retryAfter?: string; url?: string } | undefined> = {}; // scripted HTTP answers per image URL; undefined = the normal image
  const glossaryAdds: Record<number, Record<string, string>> = {}, langs: Record<number, string | undefined> = {};
  const glossSeen: Record<number, Record<string, string>> = {}, temps: Record<number, (number | undefined)[]> = {}, replyEn: Record<number, string> = {};
  const removals: number[] = [], sleeps: number[] = []; // rows per storage `remove`; every wait under 20 s (image retries), run at once
  const tall: Record<number, { height: number; units: (top: number, height: number) => number[] }> = {}; // tall[id]: a strip of that height; units(): centre row (window coordinates) of each unit a window of it returns
  let listener: (m: Msg, sender: { tab?: { url?: string } }) => Promise<unknown>;
  const wait = async (stage: string, id: number) => { await gates.get(`${stage}:${id}`)?.promise; };
  const fixture = { async analyze(env: { settings: { providers: { chatgpt: { model: string } } }; temperature?: number }, img: { id: number; data: Uint8ClampedArray; top?: number; height?: number }) {
    const id = img.id, count = counts[id] ??= { ocr: 0, provider: 0, inpaint: 0 }; // `data` holds one byte of the id: too few for a thousand pages
    count.ocr++;
    const ys = tall[id]?.units(img.top ?? 0, img.height ?? 0) ?? [undefined];
    (temps[id] ??= []).push(env.temperature);
    if (analysisFailures.delete(id)) throw new Error("ocr worker died");
    await wait("analysis", id);
    return { lang: id in langs ? langs[id] : "spanish", sources: [`source ${id}`],
      translate: async (ctx: { previous: string[]; glossary: Record<string, string>; pinned?: Pins }) => {
        count.provider++; previous[id] = ctx.previous;
        await wait("provider", id);
        if (failures.delete(id)) throw new Error("controlled provider failure");
        mergeGlossary(ctx, glossaryAdds[id] ?? {}); // the pipeline's own rule
        glossSeen[id] = { ...ctx.glossary };
        return ys.map((y) => ({ box: { x1: 0, y1: (y ?? 5) - 5, x2: 10, y2: (y ?? 5) + 5 }, area: { x1: 0, y1: 0, x2: 10, y2: 10 }, src: `source ${id}`, en: replyEn[id] ?? env.settings.providers.chatgpt.model, pending: true }));
      },
      patches: async () => {
        count.inpaint++;
        await wait("patch", id);
        const failed = patchFailures.delete(id);
        return Object.fromEntries(ys.map((_, i) => [i, failed ? null : "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'%3E%3Cpath fill='white' d='M0 0h1v1H0z'/%3E%3C/svg%3E"]));
      },
    };
  } };
  class Canvas {
    id = 0; top = 0;
    constructor(public width: number, public height: number) {}
    getContext() { return { drawImage: (bmp: { id: number }, _x: number, y: number) => { this.id = bmp.id; this.top = y; }, getImageData: () => ({ width: 720, height: this.height, top: this.top, id: this.id, data: new Uint8ClampedArray([this.id]) }) }; }
  }
  runInNewContext(code, {
    fixture, console, navigator: { hardwareConcurrency: 8, userAgent: "Android fixture" }, Promise, structuredClone,
    OffscreenCanvas: Canvas, WebAssembly, URL, clearTimeout, crypto, // crypto is a real background-page global (chatgpt.ts reads it at load)
    setTimeout: (fn: () => void, ms = 0) => { if (ms > 0 && ms < 20_000) { sleeps.push(ms); return setTimeout(fn, 0); } return setTimeout(fn, ms); },
    fetch: async (url: string) => {
      if (!url.startsWith("asset:")) fetched.push(url);
      const r = replies[url]?.(fetched.filter((u) => u === url).length), blob = async () => ({ id: Number(url.split("/").pop()) });
      if (r) return { ok: r.status < 300, status: r.status, url: r.url, headers: { get: (h: string) => (h === "Retry-After" ? r.retryAfter ?? null : null) }, blob };
      if (!url.startsWith("https://images.test/")) throw new Error("No workers in controlled replay");
      await wait("fetch", Number(url.split("/").pop()));
      return { ok: true, blob };
    },
    createImageBitmap: async (blob: { id: number }) => {
      if (Number.isNaN(blob.id)) throw new Error("The image could not be decoded"); // an SVG logo
      return { id: blob.id, width: 720, height: tall[blob.id]?.height ?? 1000, close() {} };
    },
    browser: { runtime: { getURL: (p: string) => `asset:${p}`, onMessage: { addListener: (fn: typeof listener) => { listener = fn; } } },
      storage: { local: {
        get: async (keys: string | string[] | null) => keys === null ? structuredClone(data) : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, structuredClone(data[key])])),
        ...(keysApi ? { getKeys: async () => Object.keys(data) } : {}),
        set: async (values: Record<string, unknown>) => { Object.assign(data, structuredClone(values)); },
        remove: async (keys: string | string[]) => { removals.push([keys].flat().length); for (const k of [keys].flat()) delete data[k]; },
      }, onChanged: { addListener: (fn: (c: Record<string, unknown>, area: string) => void) => { changed.push(fn); } } }, tabs: { onUpdated: { addListener() {} } },
    },
  });
  const send = (m: Msg, url?: string) => listener(m, url ? { tab: { url } } : {});
  return { data, counts, previous, glossSeen, temps, replyEn, failures, patchFailures, analysisFailures, fetched, replies, glossaryAdds, langs, send, removals, sleeps, tall,
    changed: (key: string) => { for (const fn of changed) fn({ [key]: {} }, "local"); },
    translate: (id: number) => send({ type: "translate", src: `https://images.test/${id}`, page: `https://reader.test/g/123/${id}` }) as Promise<TranslateReply>,
    again: (id: number) => send({ type: "translate", src: `https://images.test/${id}`, page: `https://reader.test/g/123/${id}`, again: true }) as Promise<TranslateReply>,
    prefetch: (id: number, owner = "reader1") => send({ type: "prefetch", src: `https://images.test/${id}`, page: `https://reader.test/g/123/${id}`, owner }),
    hold: (stage: string, id: number) => { gates.set(`${stage}:${id}`, Promise.withResolvers<void>()); },
    release: (stage: string, id: number) => { gates.get(`${stage}:${id}`)!.resolve(); },
  };
}
async function flush() {
  const next = Promise.withResolvers<void>();
  setImmediate(next.resolve);
  await next.promise;
}
async function until(condition: () => boolean) {
  for (let i = 0; i < 100 && !condition(); i++) await flush();
  expect(condition()).toBe(true);
}

test("the background start checks both downloaded models and reports them under the options page's keys", async () => {
  const b = background();
  await until(() => !!b.data.jocr && !!b.data.erase);
  expect(b.data.jocr).toEqual({ state: "ready" });
  expect(b.data.erase).toEqual({ state: "ready", text: { state: "ready" } });
});

test("three future pages overlap providers, retain chronological context, and reuse running/final image and patch jobs by model", async () => {
  const b = background();
  expect("units" in await b.translate(1)).toBe(true);
  for (const id of [2, 3, 4]) { b.hold("provider", id); b.hold("patch", id); expect(await b.prefetch(id)).toBe(true); }
  await until(() => !!b.counts[4]?.provider);
  expect(await b.prefetch(5)).toBe(false);
  expect(b.counts[5]).toBeUndefined();
  expect(b.previous[2]).toEqual(["source 1"]);
  expect(b.previous[3]).toEqual(["source 1", "source 2"]);
  expect(b.previous[4]).toEqual(["source 1", "source 2", "source 3"]);
  const ctx = Object.values(b.data).find((v) => v && typeof v === "object" && "previous" in v) as { previous: string[] };
  expect(ctx.previous).toEqual(["source 1"]);
  const navigation = b.translate(2);
  b.release("provider", 2);
  const first = await navigation;
  expect("units" in first).toBe(true);
  if (!("units" in first)) throw new Error(first.error);
  await b.translate(2); // still pending inpainting, not a finished cache hit
  expect(b.counts[2]).toEqual({ ocr: 1, provider: 1, inpaint: 1 });
  expect(Object.keys(b.data).some((k) => /^tl\d+:/.test(k) && k.endsWith("/2"))).toBe(false);
  b.data.settings = { rev: 2, provider: "chatgpt", providers: { chatgpt: { model: "different-model" } } };
  const different = await b.translate(2);
  expect("units" in different && different.key !== first.key).toBe(true);
  expect(b.counts[2]?.provider).toBe(2);
  b.release("patch", 2);
  await b.send({ type: "patches", key: first.key });
  await until(() => Object.keys(b.data).filter((k) => /^tl\d+:/.test(k) && k.endsWith("/2")).length === 2);
  delete b.data.settings;
  await b.translate(2);
  expect(b.counts[2]).toEqual({ ocr: 2, provider: 2, inpaint: 2 }); // finished cache replay adds no work
  for (const id of [3, 4]) { b.release("provider", id); b.release("patch", id); }
  await until(() => Object.keys(b.data).filter((k) => /^tl\d+:/.test(k)).length === 5);
});

// The model is sent the last 40 lines (pipeline.ts); the context keeps many more so a name seen again 20 pages later is attested (pipeline.ts `attested`).
test("the series context keeps more earlier lines than the model is sent", async () => {
  const b = background();
  for (let id = 1; id <= 45; id++) expect("units" in await b.translate(id)).toBe(true);
  expect(b.previous[45]).toHaveLength(44);
});

test("failed inpainting is not cached as a completed translation and a later attempt can recover", async () => {
  const b = background();
  b.patchFailures.add(7);
  b.hold("patch", 7);
  const first = await b.translate(7);
  if (!("units" in first)) throw new Error(first.error);
  const patches = b.send({ type: "patches", key: first.key });
  b.release("patch", 7);
  await patches;
  await flush();
  expect(b.data[first.key]).toBeUndefined();
  const retry = await b.translate(7);
  expect("units" in retry).toBe(true);
  await until(() => b.data[first.key] !== undefined);
  await b.translate(7);
  expect(b.counts[7]).toEqual({ ocr: 2, provider: 2, inpaint: 2 });
});

test("an undecodable image fails only itself, a provider failure still fails the page", async () => {
  const b = background();
  const logo = await b.send({ type: "translate", src: "https://images.test/logo.svg", page: "https://reader.test/g/123/1" });
  expect(logo).toEqual({ error: expect.stringContaining("could not be decoded"), image: true });
  b.failures.add(8);
  const provider = await b.translate(8);
  expect(provider).toEqual({ error: expect.stringContaining("controlled provider failure") });
  expect("image" in provider).toBe(false);
  await flush(); // let the failed single-flight release
  expect("units" in await b.translate(8)).toBe(true); // the page itself still translates
});

test("ready: a page counts once its translation returned units, for the current settings only; a failed page never does", async () => {
  const b = background();
  const ready = (...ids: number[]) => b.send({ type: "ready", srcs: ids.map((id) => `https://images.test/${id}`) }) as Promise<string[]>;
  b.hold("provider", 2); b.failures.add(3);
  await b.prefetch(2); await b.prefetch(3); await b.prefetch(4);
  await until(() => !!b.counts[4]?.provider);
  await flush();
  expect(await ready(2, 3, 4)).toEqual(["pending", "failed", "ready"]); // 2 still waits for its provider, 3 failed for good (no reply, nothing running: the pill stops asking), 4 replied
  b.release("provider", 2);
  let states = await ready(2, 3, 4);
  for (let i = 0; i < 100 && states[0] !== "ready"; i++) { await flush(); states = await ready(2, 3, 4); }
  expect(states).toEqual(["ready", "failed", "ready"]);
  b.data.settings = { rev: 2, provider: "chatgpt", providers: { chatgpt: { model: "other-model" } } };
  b.changed("settings"); // the cached model tag is dropped only by the storage change
  expect(await ready(2, 4)).toEqual(["failed", "failed"]); // replies belong to the old model and nothing runs for the new one
});

test("clear-pages drops every cached page row and the memory of replies, but keeps settings, series context and running jobs", async () => {
  const b = background({ settings: { rev: 2 }, font: "comic", ahead: 5, "ctx1:old:series": { previous: ["x"], glossary: {} }, "tl1:old:https://images.test/9": [], "story1:old:https://images.test/9": {} });
  await b.translate(1);
  await until(() => Object.keys(b.data).filter((k) => /^tl\d+:/.test(k) && k.endsWith("/1")).length === 1);
  const ready = () => b.send({ type: "ready", srcs: ["https://images.test/1"] });
  expect(await ready()).toEqual(["ready"]);
  b.hold("provider", 2);
  await b.prefetch(2);
  await until(() => !!b.counts[2]?.provider);
  await b.send({ type: "clear-pages" });
  expect(Object.keys(b.data).filter((k) => /^(?:tl|story)\d*:/.test(k))).toEqual([]);
  expect(Object.keys(b.data).sort()).toEqual(expect.arrayContaining(["settings", "font", "ahead"]));
  expect(Object.keys(b.data).some((k) => k.startsWith("ctx"))).toBe(true);
  expect(await ready()).toEqual(["failed"]); // no reply remembered, nothing running for it
  expect(await b.send({ type: "ready", srcs: ["https://images.test/2"] })).toEqual(["pending"]); // the running job is left alone
  b.release("provider", 2);
});

test("pause cancels queued local work, foreground navigation can retry it, and speculative failures do not poison normal translation", async () => {
  const b = background();
  b.hold("analysis", 2);
  await b.prefetch(2);
  await until(() => !!b.counts[2]?.ocr);
  await b.prefetch(3); await b.prefetch(4);
  await b.send({ type: "cancel-prefetch", owner: "reader1" });
  const navigation = b.translate(3);
  b.release("analysis", 2);
  expect("units" in await navigation).toBe(true);
  await until(() => Object.keys(b.data).filter((k) => /^tl\d+:/.test(k)).length === 2);
  expect(b.counts[3]?.ocr).toBe(1);
  expect(b.counts[4]).toBeUndefined();
  b.failures.add(6);
  expect(await b.prefetch(6, "new-reader")).toBe(true);
  await until(() => !!b.counts[6]?.provider);
  await flush(); // let the failed single-flight release
  expect("units" in await b.translate(6)).toBe(true);
  expect(b.counts[6]?.provider).toBe(2);
});

test("replenishing after navigation adopts the visible OCR but keeps joined future sources out of shared context", async () => {
  const b = background();
  await b.translate(1);
  b.hold("provider", 2); b.hold("provider", 3);
  await b.prefetch(2); await b.prefetch(3);
  await until(() => !!b.counts[3]?.provider);
  const navigation = b.translate(2);
  await flush();
  expect(await b.prefetch(3, "reader2")).toBe(true);
  b.release("provider", 3);
  await until(() => Object.keys(b.data).some((k) => /^tl\d+:/.test(k) && k.endsWith("/3")));
  expect(await b.prefetch(4, "reader2")).toBe(true);
  await until(() => !!b.counts[4]?.provider);
  expect(b.previous[4]).toEqual(["source 1", "source 2", "source 3"]);
  const ctx = Object.values(b.data).find((v) => v && typeof v === "object" && "previous" in v) as { previous: string[] };
  expect(ctx.previous).toEqual(["source 1", "source 2"]);
  b.release("provider", 2);
  await navigation;
});

test("a fast speculative download cannot overtake the visible image still fetching", async () => {
  const b = background();
  b.hold("fetch", 1);
  const visible = b.translate(1);
  await b.prefetch(2);
  await flush();
  expect(b.counts[2]).toBeUndefined();
  b.release("fetch", 1);
  await visible;
  await until(() => !!b.counts[2]?.provider);
  expect(b.previous[2]).toEqual(["source 1"]);
});

test("promoted reader navigation escapes a blocked unread speculative download without a duplicate pipeline", async () => {
  const b = background();
  await b.translate(1);
  b.hold("fetch", 2);
  await b.prefetch(2); await b.prefetch(3);
  await flush();
  const visible = await b.translate(3);
  expect("units" in visible).toBe(true);
  expect(b.counts[2]).toBeUndefined(); // image2 still blocked, never analysed
  expect(b.counts[3]).toEqual({ ocr: 1, provider: 1, inpaint: 1 });
  await b.send({ type: "cancel-prefetch", owner: "reader1" });
  b.release("fetch", 2);
  await flush();
});

test("running prefetch adoption imports only that page's glossary and language, not the unread future", async () => {
  const b = background();
  await b.translate(1);
  b.glossaryAdds[2] = { "世田時": "Setaji" }; b.langs[2] = "japanese";
  b.glossaryAdds[3] = { "別": "Other" }; b.langs[3] = "korean";
  b.hold("provider", 2);
  await b.prefetch(2); await b.prefetch(3);
  await until(() => Object.keys(b.data).some((k) => /^tl\d+:/.test(k) && k.endsWith("/3")));
  const navigation = b.translate(2);
  await flush();
  b.release("provider", 2);
  await navigation;
  const ctx = Object.entries(b.data).find(([k]) => /^ctx\d+:/.test(k))![1] as { lang: string };
  expect((b.data["gloss:https://reader.test/g/123"] as { glossary: Record<string, string> }).glossary).toEqual({ "世田時": "Setaji" });
  expect(ctx.lang).toBe("japanese");
});

test("completed cache adoption restores the page-local glossary and language after background restart", async () => {
  const b = background();
  await b.translate(1);
  b.glossaryAdds[2] = { "世田時": "Setaji" }; b.langs[2] = "japanese";
  b.glossaryAdds[3] = { "別": "Other" }; b.langs[3] = "korean";
  await b.prefetch(2); await b.prefetch(3);
  await until(() => Object.keys(b.data).filter((k) => /^tl\d+:/.test(k)).length === 3);
  const restarted = background(b.data);
  await restarted.translate(2);
  const ctx = Object.entries(restarted.data).find(([k]) => /^ctx\d+:/.test(k))![1] as { lang: string };
  expect((restarted.data["gloss:https://reader.test/g/123"] as { glossary: Record<string, string> }).glossary).toEqual({ "世田時": "Setaji" });
  expect(ctx.lang).toBe("japanese");
  expect(restarted.counts).toEqual({});
});

test("an older provider reply cannot overwrite the language of a later page already read", async () => {
  const b = background();
  await b.translate(1);
  b.langs[2] = "japanese"; b.langs[3] = "korean";
  b.hold("provider", 2);
  await b.prefetch(2); await b.prefetch(3);
  await until(() => !!b.counts[3]?.provider);
  const older = b.translate(2);
  await flush();
  await b.translate(3);
  b.release("provider", 2);
  await older;
  const ctx = Object.entries(b.data).find(([k]) => /^ctx\d+:/.test(k))![1] as { lang: string };
  expect(ctx.lang).toBe("korean");
});

test("a page that read nothing and knew no language leaves the series language as it was", async () => {
  const b = background();
  await b.translate(1);
  b.langs[2] = undefined;
  await b.translate(2);
  const ctx = Object.entries(b.data).find(([k]) => /^ctx\d+:/.test(k))![1] as { lang: string };
  expect(ctx.lang).toBe("spanish");
});

test("cancelled queued downloads release speculative capacity even while an active unread fetch is stalled", async () => {
  const b = background();
  await b.translate(1);
  b.hold("fetch", 2);
  await b.prefetch(2); await b.prefetch(3); await b.prefetch(4);
  await flush();
  await b.send({ type: "cancel-prefetch", owner: "reader1" });
  await flush();
  expect(await b.prefetch(5, "other-reader")).toBe(true);
  expect(b.counts[2]).toBeUndefined();
  await b.send({ type: "cancel-prefetch", owner: "other-reader" });
  b.release("fetch", 2);
  await flush();
});

test("an image that answers 4xx fails at once; 5xx and one 429 (after Retry-After) are retried", async () => {
  const b = background();
  b.replies["https://images.test/404"] = () => ({ status: 404 });
  expect(await b.translate(404)).toEqual({ error: "HTTP 404", image: true });
  expect(b.fetched).toEqual(["https://images.test/404"]); // was 6 fetches over ~31 s
  b.replies["https://images.test/6"] = (nth) => (nth === 1 ? { status: 503 } : undefined);
  expect("units" in await b.translate(6)).toBe(true);
  expect(b.fetched.filter((u) => u.endsWith("/6"))).toHaveLength(2);
  b.replies["https://images.test/7"] = () => ({ status: 429, retryAfter: "1" });
  expect(await b.translate(7)).toEqual({ error: "HTTP 429", image: true });
  expect(b.fetched.filter((u) => u.endsWith("/7"))).toHaveLength(2); // one more try after Retry-After, then given up
});

test("page-controlled image URLs on private, loopback, link-local or .local hosts are refused before any fetch, redirects included", async () => {
  const b = background(), page = "https://reader.test/g/1";
  for (const host of ["192.168.1.5", "10.0.0.1", "127.0.0.1", "0.0.0.0", "2130706433", "0x7f.1", "172.16.0.9", "172.31.255.1", "169.254.169.254", "100.64.0.1", "224.0.0.1", "localhost", "app.localhost", "printer.local", "nas", "[::1]", "[fe80::1]", "[::ffff:7f00:1]"]) {
    const src = `http://${host}/a.jpg`;
    expect(await b.send({ type: "translate", src, page })).toEqual({ error: expect.stringContaining("public web address"), image: true });
    expect(await b.send({ type: "prefetch", src, page, owner: "o" })).toBe(true);
  }
  expect(await b.send({ type: "translate", src: "file:///etc/passwd", page })).toMatchObject({ image: true });
  await flush();
  expect(b.fetched).toEqual([]);
  for (const host of ["172.32.0.1", "100.128.0.1", "8.8.8.8"]) { // just outside the private ranges: they get as far as fetching
    const src = `https://${host}/a.jpg`;
    b.replies[src] = () => ({ status: 404 });
    expect(await b.send({ type: "translate", src, page })).toEqual({ error: "HTTP 404", image: true });
  }
  b.replies["https://images.test/9"] = () => ({ status: 200, url: "http://10.0.0.1/x.png" }); // a public host that redirects into the LAN
  expect(await b.translate(9)).toEqual({ error: "The image redirected to a non-public address", image: true });
  expect("units" in await b.translate(1)).toBe(true);
});

test("startup drops cache rows of other CACHE_VERSIONs and stale error rows, keeps current ones", async () => {
  const v = Number(/CACHE_VERSION = (\d+)/.exec(code)![1]);
  const keep = { [`tl${v}:m:https://images.test/1`]: [], [`ctx${v}:m:https://reader.test/g/1`]: {}, [`story${v}:m:x`]: {}, settings: {}, "site:reader.test": true, lang: "korean" };
  const stale = { [`tl${v - 1}:m:https://images.test/1`]: [], [`ctx${v - 1}:m:s`]: {}, [`story${v - 1}:m:x`]: {}, "tl:m:unversioned": [], [`tl${v + 1}:m:other`]: [], "error:https://reader.test/g/1": "boom" };
  for (const keysApi of [true, false]) { // getKeys() (Firefox 143+) or the get(null) fallback
    const b = background({ ...keep, ...stale }, keysApi);
    await until(() => Object.keys(stale).every((k) => !(k in b.data)));
    expect(Object.keys(keep).filter((k) => !(k in b.data))).toEqual([]); // every current row survives (other startup writes may add rows of their own)
  }
});

test("a page whose OCR fails is reported and not cached as translated; the next attempt works", async () => {
  const b = background();
  b.analysisFailures.add(11);
  expect(await b.translate(11)).toEqual({ error: expect.stringContaining("ocr worker died") });
  await flush();
  expect(Object.keys(b.data).filter((k) => /^(?:tl|story)\d+:/.test(k))).toEqual([]);
  expect("units" in await b.translate(11)).toBe(true);
});

test("a page the reader moved past is cancelled before it starts, so the new page is next; a started page, or one another reader still waits for, is not", async () => {
  const b = background(), src = (id: number) => `https://images.test/${id}`;
  b.hold("analysis", 1); // page 1 is being analysed when the reader flips on
  const first = b.translate(1);
  await until(() => b.counts[1]?.ocr === 1);
  const stale = [2, 3, 4].map((id) => b.translate(id));
  await flush();
  for (const id of [1, 2, 3, 4]) await b.send({ type: "abandon", src: src(id) });
  const last = b.translate(5);
  b.release("analysis", 1);
  expect(await Promise.all(stale)).toEqual([2, 3, 4].map(() => ({ error: "Prefetch cancelled" })));
  expect("units" in await last).toBe(true);
  expect("units" in await first).toBe(true); // started work may finish
  expect([2, 3, 4].map((id) => b.counts[id])).toEqual([undefined, undefined, undefined]); // no OCR, no provider call
  expect(b.counts[5]).toMatchObject({ ocr: 1, provider: 1 });
  // one image shown twice: abandoning it once leaves the other reader's request alive
  b.hold("analysis", 6);
  const busy = b.translate(6);
  await until(() => b.counts[6]?.ocr === 1);
  const [a, c] = [b.translate(7), b.translate(7)];
  await flush();
  await b.send({ type: "abandon", src: src(7) });
  b.release("analysis", 6);
  expect("units" in await busy && "units" in await a && "units" in await c).toBe(true);
  expect(b.counts[7]).toMatchObject({ ocr: 1, provider: 1 });
  // a prefetched page is not the reader's to abandon
  b.hold("analysis", 8);
  const holder = b.translate(8);
  await until(() => b.counts[8]?.ocr === 1);
  expect(await b.prefetch(9)).toBe(true);
  await flush();
  await b.send({ type: "abandon", src: src(9) });
  b.release("analysis", 8);
  await holder;
  await until(() => b.counts[9]?.provider === 1);
});

const SERIES = "gloss:https://reader.test/g/123";
type Row = { glossary: Record<string, string>; pinned: Record<string, string | null> };

test("the glossary lives in its own row: it survives another model and 'Clear translated pages', and only 'Clear glossaries' removes it", async () => {
  const b = background();
  b.glossaryAdds[1] = { 田: "Ta" };
  await b.translate(1);
  expect((b.data[SERIES] as Row).glossary).toEqual({ 田: "Ta" });
  const stories = Object.entries(b.data).filter(([k]) => k.startsWith("ctx"));
  expect(stories.length).toBe(1);
  expect(stories[0]![1]).not.toHaveProperty("glossary"); // the versioned row keeps only the story lines
  b.data.settings = { rev: 2, provider: "chatgpt", providers: { chatgpt: { model: "other-model" } } };
  b.changed("settings");
  await b.translate(2);
  expect(b.glossSeen[2]).toEqual({ 田: "Ta" }); // another model tag, same glossary
  await b.send({ type: "clear-pages" });
  expect((b.data[SERIES] as Row).glossary).toEqual({ 田: "Ta" });
  await b.translate(3);
  expect(b.glossSeen[3]).toEqual({ 田: "Ta" });
  await b.send({ type: "clear-glossaries" });
  expect(b.data[SERIES]).toBeUndefined();
  await b.translate(4);
  expect(b.glossSeen[4]).toEqual({});
});

test("glossary editing: checked in the background, the series comes from the tab, edits are pinned and the model cannot undo them", async () => {
  const b = background({ settings: { rev: 2, editGlossary: true }, [SERIES]: { glossary: { 田: "Ta Na; female", X: "Ex" }, pinned: {} } });
  const page = "https://reader.test/g/123/7", get = (url?: string) => b.send({ type: "glossary-get" }, url);
  expect(await get()).toEqual({ error: expect.stringContaining("No web page") });
  expect(await get("about:blank")).toEqual({ error: expect.stringContaining("No web page") });
  expect(await get(page)).toEqual({ entries: [["田", "Ta Na; female"], ["X", "Ex"]] });
  expect(await get("https://reader.test/other/1/2")).toEqual({ entries: [] }); // another series: its own (empty) glossary
  for (const entries of [undefined, "x", [{ src: "a" }], [{ src: "", en: "b" }], [{ src: "a", en: "x".repeat(201) }], [{ src: "a", en: "b" }, { src: "a", en: "c" }]])
    expect(await b.send({ type: "glossary-save", entries: entries as never }, page)).toEqual({ error: expect.any(String) });
  expect(await b.send({ type: "glossary-save", entries: [{ src: "a", en: "b" }] })).toEqual({ error: expect.stringContaining("No web page") });
  expect((b.data[SERIES] as Row).glossary).toEqual({ 田: "Ta Na; female", X: "Ex" }); // nothing invalid was saved
  expect(await b.send({ type: "glossary-save", entries: [{ src: "田", en: "Tana; female" }, { src: "新", en: "Shin" }] }, page)).toEqual({ renames: [["Ta Na", "Tana"], ["新", "Shin"]] });
  expect(b.data[SERIES]).toEqual({ glossary: { 田: "Tana; female", 新: "Shin" }, pinned: { 田: "Tana; female", 新: "Shin", X: null } });
  b.glossaryAdds[1] = { 田: "Wrong", X: "Back", 山: "Yama" };
  await b.translate(1);
  expect(b.glossSeen[1]).toEqual({ 田: "Tana; female", 新: "Shin", 山: "Yama" }); // the fix stays, the deleted name stays gone, a new name is still learned
  expect((b.data[SERIES] as Row).glossary).toEqual({ 田: "Tana; female", 新: "Shin", 山: "Yama" });
  // a pinned wrong English spelling also fixes the English of fresh and cached replies, while the cached row keeps what the model wrote
  expect(await b.send({ type: "glossary-save", entries: [{ src: "vegunaria", en: "vignaria" }] }, page)).toEqual({ renames: [["vegunaria", "vignaria"]] });
  b.replyEn[2] = "Vegunaria met vegunaria";
  const en = (r: TranslateReply) => "units" in r && r.units[0]!.en, row = () => Object.entries(b.data).find(([k]) => /^tl\d+:/.test(k) && k.endsWith("/2"))?.[1] as { en: string }[] | undefined;
  expect(en(await b.translate(2))).toBe("Vignaria met vignaria");
  await until(() => row() !== undefined);
  expect(row()![0]!.en).toBe("Vegunaria met vegunaria");
  expect(en(await b.translate(2))).toBe("Vignaria met vignaria"); // reload: from the cache, no new call
  expect(b.counts[2]!.provider).toBe(1);
  b.data.settings = { rev: 2 };
  expect(await get(page)).toEqual({ error: expect.stringContaining("off") });
  expect(await b.send({ type: "glossary-save", entries: [] }, page)).toEqual({ error: expect.stringContaining("off") });
});

test("translate again skips the cached reply, asks with temperature 0.7 for that one request, redoes the analysis and replaces the cached row; other pages are untouched", async () => {
  const b = background();
  const row = (id: number) => (Object.entries(b.data).find(([k]) => /^tl\d+:/.test(k) && k.endsWith(`/${id}`))?.[1] as { en: string }[] | undefined)?.[0]?.en;
  await b.translate(1);
  await b.prefetch(2);
  await until(() => row(1) !== undefined && row(2) !== undefined);
  const model = row(1);
  await b.translate(1);
  expect(b.counts[1]).toEqual({ ocr: 1, provider: 1, inpaint: 1 }); // a normal reload is a cache hit
  b.replyEn[1] = "another wording";
  const again = await b.again(1);
  expect("units" in again && again.units[0]!.en).toBe("another wording"); // not the cached reply
  expect(b.counts[1]).toEqual({ ocr: 2, provider: 2, inpaint: 2 }); // analysed and asked again
  expect(b.temps[1]).toEqual([undefined, 0.7]); // only the repeat carries a temperature
  expect(b.previous[1]).toEqual([]); // its own lines are not history for itself
  await until(() => row(1) === "another wording"); // the cached row is replaced once its patches are in
  expect(row(2)).toBe(model); // an ahead page keeps its reply
  await b.translate(1);
  expect(b.counts[1]).toEqual({ ocr: 2, provider: 2, inpaint: 2 }); // later reloads read the new row
  expect(b.temps[2]).toEqual([undefined]);
  const story = Object.entries(b.data).find(([k]) => /^ctx\d+:/.test(k))![1] as { previous: string[] };
  expect(story.previous.filter((l) => l === "source 1")).toHaveLength(1); // not added twice
});

test("an image that always answers 5xx is tried 6 times, 1, 2, 4, 8 and 16 s apart", async () => {
  const b = background();
  b.replies["https://images.test/5"] = () => ({ status: 503 });
  expect(await b.translate(5)).toEqual({ error: "HTTP 503", image: true });
  expect(b.fetched.filter((u) => u.endsWith("/5"))).toHaveLength(6);
  expect(b.sleeps).toHaveLength(5);
  for (const [i, ms] of b.sleeps.entries()) { // 75..125% jitter around 1 s x 2^i
    expect(ms).toBeGreaterThanOrEqual(1000 * 2 ** i * 0.75);
    expect(ms).toBeLessThanOrEqual(1000 * 2 ** i * 1.25);
  }
});

test("a 429 waits Retry-After, at most 10 s", async () => {
  const b = background();
  b.replies["https://images.test/8"] = (nth) => (nth === 1 ? { status: 429, retryAfter: "3" } : undefined);
  expect("units" in await b.translate(8)).toBe(true);
  b.replies["https://images.test/9"] = (nth) => (nth === 1 ? { status: 429, retryAfter: "3600" } : undefined);
  expect("units" in await b.translate(9)).toBe(true);
  expect(b.sleeps).toEqual([3000, 10_000]);
});

test("the series context keeps the last 1000 lines", async () => {
  const b = background();
  for (let id = 1; id <= 1002; id++) await b.translate(id);
  expect(b.previous[1001]).toHaveLength(1000);
  expect(b.previous[1001]![0]).toBe("source 1"); // 1000 earlier pages: all kept
  expect(b.previous[1002]).toHaveLength(1000);
  expect(b.previous[1002]![0]).toBe("source 2"); // 1001 earlier pages: the oldest is dropped
});

test("a strip taller than one window is cut in overlapping windows and each unit is kept once", async () => {
  const b = background();
  // 20000 px: windows [0, 16384) and [15872, 20000). A unit belongs to the window holding its centre, 256 px from each cut inside the 512 px overlap.
  b.tall[20] = { height: 20000, units: (top) => (top === 0 ? [100, 15972, 16200] : [100, 328, 4000]) };
  const reply = await b.translate(20);
  if (!("units" in reply)) throw new Error(reply.error);
  expect(b.counts[20]!.ocr).toBe(2);
  // window 0 keeps centres below 16384 - 256, window 1 those from 256 on: 15972 is seen twice (window 1: 100) and kept once
  expect(reply.units.map((u) => (u.box.y1 + u.box.y2) / 2)).toEqual([100, 15972, 328, 4000]);
  b.tall[21] = { height: 16384, units: () => [] }; // one window holds exactly 16384 px
  await b.translate(21);
  expect(b.counts[21]!.ocr).toBe(1);
  b.tall[22] = { height: 16385, units: () => [] };
  await b.translate(22);
  expect(b.counts[22]!.ocr).toBe(2);
});

test("clearing rows removes at most 100 at a time", async () => {
  const old = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`tl1:old:https://images.test/${i}`, []]));
  const b = background(old); // the start-up cleanup drops rows of other cache versions
  await until(() => b.removals.length >= 3);
  expect(b.removals).toEqual([100, 100, 50]);
});

test("a strip's windows are translated four at a time", async () => {
  const b = background();
  b.tall[30] = { height: 5 * 15872 + 600, units: () => [] }; // six windows
  b.hold("provider", 30);
  const reply = b.translate(30);
  await until(() => b.counts[30]?.provider === 4);
  for (let i = 0; i < 10; i++) await flush();
  expect(b.counts[30]!.ocr).toBe(6);
  expect(b.counts[30]!.provider).toBe(4); // the other two wait for a free call
  b.release("provider", 30);
  expect("units" in await reply).toBe(true);
  expect(b.counts[30]!.provider).toBe(6);
});
