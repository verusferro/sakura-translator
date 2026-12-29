import { beforeAll, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import type { Msg, MoreReply, PatchReply, TranslateReply } from "../src/ext";
import { mergeGlossary, type Pins } from "../src/glossary";
import { shifted } from "../src/pipeline";
import { dirKey } from "../src/settings";

let code: string;
beforeAll(async () => {
  const built = await Bun.build({
    entrypoints: [new URL("../src/background.ts", import.meta.url).pathname], target: "browser", format: "iife",
    plugins: [{ name: "controlled-reader-replies", setup(b) {
      b.onLoad({ filter: /\/pipeline\.ts$/ }, () => ({ loader: "js", contents: "export const analyzeImage=(env,img,rows)=>fixture.analyze(env,img,rows);export const shifted=(u,dy)=>fixture.shifted(u,dy);export const PROMPT_ID=\"p1\";export const STRIP=3;" }));
      b.onLoad({ filter: /\/providers\.ts$/ }, () => ({ loader: "js", contents: "export const ping=async()=>({});" }));
      b.onLoad({ filter: /\/pagestore\.ts$/ }, () => ({ loader: "js", contents: "export const getPage=async(k)=>structuredClone(pages[k]);export const putPage=async(k,row)=>{writes.push(k);pages[k]=structuredClone(row)};export const dropPages=async(stale)=>{for(const k of Object.keys(pages))if(stale(k))delete pages[k]};export const pagesHeld=async()=>Object.entries(pages).map(([key,{open,read,renewed}])=>({key,open,read,renewed}));" })); // the real store: pagestore.test.ts
    } }],
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  code = await built.outputs[0]!.text();
});

type Pages = Record<string, { units: { en: string }[]; story: object }>;
function background(saved: Record<string, unknown> = {}, keysApi = true, savedPages: Pages = {}) {
  const pages = structuredClone(savedPages), pagesOf = (id?: number) => Object.keys(pages).filter((k) => id === undefined || k.endsWith(`/${id}`)); // the page store's rows
  const scripts: string[] = [], aheadScripts: string[] = [], regs: { matches: string[]; js: { file: string }[]; runAt?: string; world?: string }[] = [], injected: number[] = [], tabs: { id: number; url: string }[] = []; // the match patterns content.js and ahead.js are registered for; the tabs it was put into by hand; the open tabs
  let updated: (id: number, info: { status?: string }, tab: { url?: string }) => void;
  const changed: ((c: Record<string, unknown>, area: string) => void)[] = [];
  const data = structuredClone(saved) as Record<string, any>, counts: Record<number, { ocr: number; provider: number; inpaint: number }> = {};
  // Background checks tryOrder() before translating: every fixture starts with a set-up default provider unless the test replaces settings itself.
  const s = (data.settings && typeof data.settings === "object" ? data.settings : {}) as Record<string, any>;
  data.settings = { ...s, provider: "opencode", fallback: false, providers: { ...(s.providers ?? {}), opencode: { key: "k", model: "fixture", ...(s.providers?.opencode ?? {}) } } };
  const gates = new Map<string, PromiseWithResolvers<void>>(), previous: Record<number, string[]> = {};
  const failures = new Set<number>();
  const patchFailures = new Set<number>(), busy = new Set<number>(); // busy[id]: its next render leaves a unit as drawn because the glyph net was busy
  const analysisFailures = new Set<number>(), fetched: string[] = [];
  const replies: Record<string, (nth: number) => { status: number; retryAfter?: string; url?: string } | undefined> = {}; // scripted HTTP answers per image URL; undefined = the normal image
  const glossaryAdds: Record<number, Record<string, string>> = {}, langs: Record<number, string | undefined> = {};
  const glossSeen: Record<number, Record<string, string>> = {}, temps: Record<number, (number | undefined)[]> = {}, replyEn: Record<number, string> = {}, dirs: (string | undefined)[] = [];
  const earlies: Record<number, [en: string, y: number][]> = {}, told: [tab: number, ask: string, en?: string][] = []; // earlies[id]: the balloons ready before the reply ("": those so far are void); what each asker was told early
  const removals: number[] = [], sleeps: number[] = []; // rows per storage `remove`; every wait under 20 s (image retries), run at once
  const stalls: Record<string, ("headers" | "body")[]> = {}, timeouts: { ms: number; fn: () => void; handle: Timer }[] = []; // stalls[url]: how each next fetch of it hangs until its signal aborts; timeouts: the pending waits of 20 s or more (the image download limit), run out by hand
  const tall: Record<number, { height: number; units: (top: number, height: number) => number[] }> = {}; // tall[id]: a strip of that height; units(): centre row (window coordinates) of each unit a window of it returns
  const widths: Record<number, number> = {}, blank = new Set<number>(); // blank: images whose rows at a join are flat
  const ends: Record<number, { above: boolean; below: boolean }> = {}, followed: string[] = []; // ends[id]: something on the image ends at its top / bottom; followed: redirect targets asked for
  const reads: { id: number; height: number; own?: number[]; page?: number[]; draws: number[][] }[] = []; // each analysis: its canvas height, the rows it owns, the page's own rows, and what was drawn on it as [image, from row, rows, at row]
  let listener: (m: Msg, sender: { tab?: { id?: number; url?: string } }) => Promise<unknown>;
  const failuresAt = new Set<string>(), writes: string[] = []; // a provider failure of one window (`id@top`); the keys of every storage write
  const wait = async (stage: string, id: number | string) => { await gates.get(`${stage}:${id}`)?.promise; }; // `id@top`: the window of a strip starting at `top`
  const fixture = { shifted, async analyze(env: { settings: { providers: { opencode: { model: string } } }; temperature?: number; partial?: () => void }, img: { id: number; data: Uint8ClampedArray; top?: number; height?: number; draws?: number[][] }, rows?: { own: number[]; page: number[] }) {
    const own = rows?.own;
    reads.push({ id: img.id, height: img.height!, own: own && [...own], page: rows && [...rows.page], draws: img.draws! });
    const id = img.id, at = `${id}@${img.top ?? 0}`, count = counts[id] ??= { ocr: 0, provider: 0, inpaint: 0 }; // `data` holds one byte of the id: too few for a thousand pages
    count.ocr++;
    const ys = (tall[id]?.units(img.top ?? 0, img.height ?? 0) ?? [undefined]).filter((y) => y === undefined || !own || (y >= own[0]! && y < own[1]!)); // the pipeline's own rule
    (temps[id] ??= []).push(env.temperature);
    dirs.push((env as { dir?: string }).dir);
    if (analysisFailures.delete(id)) throw new Error("ocr worker died");
    await wait("analysis", id); await wait("analysis", at);
    return { lang: id in langs ? langs[id] : "spanish", sources: [`source ${id}`], ends: ends[id] ?? { above: false, below: false },
      translate: async (ctx: { previous: string[]; glossary: Record<string, string>; pinned?: Pins }, early?: (u?: { en: string; box: object; area: object }) => void) => {
        for (const [en, y] of earlies[id] ?? []) early?.(en ? { en, box: { x1: 0, y1: y - 5, x2: 10, y2: y + 5 }, area: { x1: 0, y1: 0, x2: 10, y2: 10 } } : undefined);
        count.provider++; previous[id] = ctx.previous;
        await wait("provider", id); await wait("provider", at);
        if (failures.delete(id) || failuresAt.delete(at)) throw new Error("controlled provider failure");
        mergeGlossary(ctx, glossaryAdds[id] ?? {}); // the pipeline's own rule
        glossSeen[id] = { ...ctx.glossary };
        if (busy.delete(id)) env.partial!();
        return ys.map((y) => ({ box: { x1: 0, y1: (y ?? 5) - 5, x2: 10, y2: (y ?? 5) + 5 }, area: { x1: 0, y1: 0, x2: 10, y2: 10 }, src: `source ${id}`, en: replyEn[id] ?? env.settings.providers.opencode.model, pending: true }));
      },
      patches: async () => {
        count.inpaint++;
        await wait("patch", id); await wait("patch", at);
        const failed = patchFailures.delete(id);
        return Object.fromEntries(ys.map((_, i) => [i, failed ? null : "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'%3E%3Cpath fill='white' d='M0 0h1v1H0z'/%3E%3C/svg%3E"]));
      },
    };
  } };
  class Canvas {
    draws: number[][] = [];
    constructor(public width: number, public height: number) {}
    getContext() {
      return {
        drawImage: (bmp: { id: number }, _x: number, sy: number, _w: number, h: number, _dx: number, dy: number) => { this.draws.push([bmp.id, sy, h, dy]); },
        getImageData: () => {
          // the page is the tallest draw (a neighbour's margin is at most a page width); one row is the look at a join: flat where the test says
          const [id, top] = this.draws.reduce((a, b) => (b[2]! > a[2]! ? b : a));
          const data = this.height === 1 ? Uint8ClampedArray.from({ length: this.width * 4 }, (_, i) => (blank.has(id!) || i % 16 < 8 ? 255 : 0)) : new Uint8ClampedArray([id!]);
          return { width: this.width, height: this.height, top, id, data, draws: this.draws };
        },
      };
    }
  }
  runInNewContext(code, {
    fixture, pages, writes, console, navigator: { hardwareConcurrency: 8, userAgent: "Android fixture" }, Promise, structuredClone,
    OffscreenCanvas: Canvas, WebAssembly, URL, AbortController, crypto, Blob, atob, // crypto is a real background-page global
    indexedDB: { deleteDatabase() {} }, // the old model store is dropped at start
    clearTimeout: (handle: Timer) => { const i = timeouts.findIndex((t) => t.handle === handle); if (i >= 0) timeouts.splice(i, 1); clearTimeout(handle); },
    setTimeout: (fn: () => void, ms = 0) => {
      if (ms > 0 && ms < 20_000 && ms !== 5000) { sleeps.push(ms); return setImmediate(fn) as never; } // a wait is over by the next turn of the test's own flush()
      const handle = setTimeout(fn, ms);
      if (ms >= 20_000 || ms === 5000) timeouts.push({ ms, fn, handle }); // 5000: the download limit of a neighbour image
      return handle;
    },
    fetch: async (url: string, init?: { signal: AbortSignal; redirect?: string }) => {
      if (!url.startsWith("asset:")) fetched.push(url);
      const stall = stalls[url]?.shift(), aborted = () => { const hang = Promise.withResolvers<never>(); init!.signal.addEventListener("abort", () => hang.reject(new Error("aborted"))); return hang.promise; };
      if (stall === "headers") return aborted();
      if (stall === "body") return { ok: true, blob: aborted };
      const r = replies[url]?.(fetched.filter((u) => u === url).length), blob = async () => ({ id: Number(url.split("/").pop()) });
      if (r?.url && r.url !== url) {
        if (init?.redirect === "error") throw new TypeError("redirected");
        followed.push(r.url);
      }
      if (r) return { ok: r.status < 300, status: r.status, url: r.url, headers: { get: (h: string) => (h === "Retry-After" ? r.retryAfter ?? null : null) }, blob };
      if (!url.startsWith("https://images.test/")) throw new Error("No workers in controlled replay");
      await wait("fetch", Number(url.split("/").pop()));
      return { ok: true, blob };
    },
    createImageBitmap: async (blob: { id?: number } | Blob) => {
      const id = blob instanceof Blob ? new Uint8Array(await blob.arrayBuffer())[0]! : blob.id;
      if (Number.isNaN(id)) throw new Error("The image could not be decoded"); // an SVG logo
      return { id: id!, width: widths[id!] ?? 720, height: tall[id!]?.height ?? 1000, close() {} };
    },
    browser: { runtime: { getURL: (p: string) => `asset:${p}`, onMessage: { addListener: (fn: typeof listener) => { listener = fn; } } },
      storage: { local: {
        get: async (keys: string | string[] | null) => keys === null ? structuredClone(data) : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, structuredClone(data[key])])),
        ...(keysApi ? { getKeys: async () => Object.keys(data) } : {}),
        set: async (values: Record<string, unknown>) => { writes.push(...Object.keys(values)); Object.assign(data, structuredClone(values)); },
        remove: async (keys: string | string[]) => { removals.push([keys].flat().length); for (const k of [keys].flat()) delete data[k]; },
      }, onChanged: { addListener: (fn: (c: Record<string, unknown>, area: string) => void) => { changed.push(fn); } } },
      contentScripts: { register: async (s: { matches: string[]; js: { file: string }[]; runAt?: string; world?: string }) => { regs.push(s); const list = s.world === "MAIN" ? aheadScripts : scripts; list.push(...s.matches); return { unregister: async () => { const at = regs.indexOf(s); if (at >= 0) regs.splice(at, 1); for (const m of s.matches) list.splice(list.indexOf(m), 1); } }; } },
      tabs: { onUpdated: { addListener: (fn: typeof updated) => { updated = fn; } }, executeScript: async (id: number) => { injected.push(id); }, sendMessage: async (tab: number, m: { ask: string; unit?: { en: string } }) => { told.push([tab, m.ask, m.unit?.en]); },
        query: async ({ url }: { url: string[] }) => tabs.filter((t) => url.some((m) => t.url.startsWith(m.replace("*", "https").slice(0, -1)))) },
    },
  });
  const send = (m: Msg, url?: string, id?: number) => listener(m, url || id !== undefined ? { tab: { url, id } } : {});
  const expire = () => { const t = timeouts.pop()!; clearTimeout(t.handle); t.fn(); }; // the newest pending long wait runs out
  /** The `units` message for part `part` of image `id` (the asker holds `from` units), and the patch indexes of a part of a page. */
  const page = (id: number) => `https://reader.test/g/123/${id}`;
  const jobs = new Map<string, number>(); // the strip job each page key's latest `translate` reply named
  const reply = async (r: Promise<TranslateReply>) => { const got = await r; if ("units" in got && got.job !== undefined) jobs.set(got.key, got.job); return got; };
  const more = (id: number, key: string, part: number, from: number, job = jobs.get(key)!) => send({ type: "units", key, job, part, from, page: page(id) }) as Promise<MoreReply>;
  const patchKeys = async (key: string, part: number, job = jobs.get(key)!) => Object.keys(((await send({ type: "patches", key, part, job })) as PatchReply).patches).map(Number);
  /** A page whole: the reply to `translate` and every later part, in order. */
  const strip = async (id: number) => {
    const first = await reply(send({ type: "translate", src: `https://images.test/${id}`, page: page(id) }) as Promise<TranslateReply>);
    if (!("units" in first)) throw new Error(first.error);
    const units = [...first.units];
    for (let part = 1, hasMore = first.more; hasMore; part++) {
      const next = await more(id, first.key, part, units.length);
      if ("error" in next) throw new Error(next.error);
      units.push(...next.units);
      hasMore = next.more;
    }
    return { key: first.key, units };
  };
  const beside = (id: number, above?: number | string, below?: number | string) => {
    const at = (n?: number | string) => (typeof n === "number" ? `https://images.test/${n}` : n);
    return reply(send({ type: "translate", src: `https://images.test/${id}`, page: page(id), above: at(above), below: at(below) }) as Promise<TranslateReply>);
  };
  const besideRows = (id: number, above: string, aboveRows: string, below: string, belowRows: string) =>
    reply(send({ type: "translate", src: `https://images.test/${id}`, page: page(id), above, aboveRows, below, belowRows }) as Promise<TranslateReply>);
    return { ends, followed, beside, besideRows, widths, blank, reads, data, pages, pagesOf, scripts, aheadScripts, regs, injected, tabs, updated: (id: number, status: string, url: string) => updated(id, { status }, { url }),
    site: (host: string, on: boolean) => { data[`site:${host}`] = on; for (const fn of changed) fn({ [`site:${host}`]: { newValue: on } }, "local"); }, // the popup's switch
    setAhead: (n: number) => { data.ahead = n; for (const fn of changed) fn({ ahead: { newValue: n } }, "local"); },
    counts, previous, glossSeen, temps, dirs, replyEn, failures, failuresAt, writes, strip, more, patchKeys, patchFailures, busy, analysisFailures, fetched, replies, glossaryAdds, langs, send, removals, sleeps, tall, stalls, timeouts, expire,
    changed: (key: string) => { for (const fn of changed) fn({ [key]: {} }, "local"); },
    earlies, told, translate: (id: number, tab?: number, ask = `ask${id}`) => reply(send({ type: "translate", src: `https://images.test/${id}`, page: `https://reader.test/g/123/${id}`, ask, ...(tab !== undefined && { early: true as const }) }, undefined, tab) as Promise<TranslateReply>),
    again: (id: number) => reply(send({ type: "translate", src: `https://images.test/${id}`, page: `https://reader.test/g/123/${id}`, again: true }) as Promise<TranslateReply>),
    /** A long list: every page on one address, each request naming the pages after it (content.ts `afterOf`). */
    inList: (id: number, again?: true) => send({ type: "translate", src: `https://images.test/${id}`, page: "https://reader.test/g/123", after: [1, 2, 3, 4, 5, 6, 7, 8, 9].filter((n) => n > id).map((n) => `https://images.test/${n}`), ...(again && { again }) }) as Promise<TranslateReply>,
    prefetch: (id: number, owner = "reader1") => send({ type: "prefetch", src: `https://images.test/${id}`, page: `https://reader.test/g/123/${id}`, owner }),
    hold: (stage: string, id: number, top?: number) => { gates.set(`${stage}:${top === undefined ? id : `${id}@${top}`}`, Promise.withResolvers<void>()); },
    release: (stage: string, id: number, top?: number) => { gates.get(`${stage}:${top === undefined ? id : `${id}@${top}`}`)!.resolve(); },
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

test("three future pages overlap providers, retain chronological context, and reuse running/final image and patch jobs whatever the model", async () => {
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
  expect(b.pagesOf(2)).toEqual([]);
  b.data.settings = { rev: 2, provider: "opencode", providers: { opencode: { key: "k", model: "different-model" } } };
  const different = await b.translate(2);
  expect("units" in different && different.key === first.key).toBe(true); // another model keeps the page: same row, no new call
  expect(b.counts[2]?.provider).toBe(1);
  b.release("patch", 2);
  await b.send({ type: "patches", key: first.key });
  await until(() => b.pagesOf(2).length === 1);
  delete b.data.settings;
  await b.translate(2);
  expect(b.counts[2]).toEqual({ ocr: 1, provider: 1, inpaint: 1 }); // finished cache replay adds no work
  for (const id of [3, 4]) { b.release("provider", id); b.release("patch", id); }
  await until(() => b.pagesOf().length === 4);
});

// The model is sent the last 40 lines (pipeline.ts); the context keeps many more so a name seen again 20 pages later is attested (pipeline.ts `attested`).
test("the series context keeps more earlier lines than the model is sent", async () => {
  const b = background();
  for (let id = 1; id <= 45; id++) expect("units" in await b.translate(id)).toBe(true);
  expect(b.previous[45]).toHaveLength(44);
});

test("a long list read from the middle: a page gets the text of the pages before it, in page order, never of those after it, and the names learnt anywhere", async () => {
  const b = background({ "ctx:https://reader.test/g/123": { previous: ["older chapter"] } }); // a row from before lines named their page
  b.glossaryAdds[5] = { "名": "Aiko" };
  b.tall[4] = strip14000(); // four windows
  for (const id of [5, 6, 7, 4]) expect("units" in await b.inList(id)).toBe(true);
  await until(() => b.counts[4]?.provider === 4);
  expect(b.previous[4]).toEqual(["older chapter", "source 4", "source 4", "source 4"]); // its own windows above the last one
  expect(b.glossSeen[4]).toEqual({ "名": "Aiko" });
  await b.inList(8);
  const inOrder = ["older chapter", "source 4", "source 4", "source 4", "source 4", "source 5", "source 6", "source 7"];
  expect(b.previous[8]).toEqual(inOrder);
  // the order outlives the background, and "translate again" leaves out the later pages and the page's own lines
  const restarted = background(b.data, true, b.pages);
  await restarted.inList(6, true);
  expect(restarted.previous[6]).toEqual(inOrder.slice(0, 6));
  await restarted.inList(3);
  expect(restarted.previous[3]).toEqual(["older chapter"]);
});

test("a full story drops the lines of later pages before those of the page just read", async () => {
  const later = Array(1000).fill("later");
  const b = background({ "ctx:https://reader.test/g/123": { previous: later, from: later.map(() => "https://images.test/9") } });
  await b.inList(1);
  await b.inList(2);
  expect(b.previous[2]).toEqual(["source 1"]);
});

test("a page with a unit left as drawn because the glyph net was busy is shown but not cached", async () => {
  const b = background();
  b.busy.add(7);
  const first = await b.translate(7);
  if (!("units" in first)) throw new Error(first.error);
  expect(first.units.length).toBe(1);
  await b.send({ type: "patches", key: first.key });
  await flush();
  expect(b.pages[first.key]).toBeUndefined();
  await b.translate(7);
  await until(() => b.pages[first.key] !== undefined);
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
  expect(b.pages[first.key]).toBeUndefined();
  const retry = await b.translate(7);
  expect("units" in retry).toBe(true);
  await until(() => b.pages[first.key] !== undefined);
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

test("ready: a page counts once its translation returned units, whatever the model; a failed page never does", async () => {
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
  b.data.settings = { rev: 2, provider: "opencode", providers: { opencode: { key: "k", model: "other-model" } } };
  b.changed("settings");
  expect(await ready(2, 4)).toEqual(["ready", "ready"]); // another model keeps the pages translated so far
});

test("clear-pages drops every cached page row and the memory of replies, but keeps settings, series context and running jobs", async () => {
  const b = background({ settings: { rev: 2 }, font: "comic", ahead: 5, "ctx1:old:series": { previous: ["x"], glossary: {} }, "rp:p1:https://images.test/9:0a1b": {} });
  await b.translate(1);
  await until(() => b.pagesOf(1).length === 1);
  const ready = () => b.send({ type: "ready", srcs: ["https://images.test/1"] });
  expect(await ready()).toEqual(["ready"]);
  b.hold("provider", 2);
  await b.prefetch(2);
  await until(() => !!b.counts[2]?.provider);
  await b.send({ type: "clear-pages" });
  expect(b.pagesOf()).toEqual([]);
  expect(Object.keys(b.data).filter((k) => k.startsWith("rp:"))).toEqual([]);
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
  await until(() => b.pagesOf().length === 2);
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
  await until(() => b.pagesOf(3).length === 1);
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

test("an image below the screen whose download ends first waits for the one on screen, until it is scrolled to", async () => {
  const b = background(), below = (id: number) => b.send({ type: "translate", src: `https://images.test/${id}`, page: "https://reader.test/g/123/1", ask: `ask${id}`, offScreen: true }, undefined, 1) as Promise<TranslateReply>;
  b.hold("fetch", 1);
  const shown = b.translate(1), second = below(2), third = below(3);
  await until(() => b.fetched.length >= 3);
  await quiet();
  expect([b.counts[2]?.ocr, b.counts[3]?.ocr]).toEqual([undefined, undefined]);
  await b.send({ type: "shown", ask: "ask3" });
  expect(await third).toHaveProperty("units"); // on screen now: it waits for nobody
  expect(b.counts[2]?.ocr).toBeUndefined();
  b.release("fetch", 1);
  expect(await shown).toHaveProperty("units");
  expect(await second).toHaveProperty("units");
});

test("pages of a long list each get the text of the pages above as context, though the first image arrives last", async () => {
  const b = background(), below = (id: number) => b.send({ type: "translate", src: `https://images.test/${id}`, page: "https://reader.test/g/123/1", ask: `ask${id}`, offScreen: true }, undefined, 1) as Promise<TranslateReply>;
  b.hold("fetch", 1); b.hold("provider", 1); // and page 1's translation is the slowest
  const shown = b.translate(1), rest = [below(2), below(3)];
  await quiet();
  b.release("fetch", 1);
  await Promise.all(rest);
  expect(b.previous[1]).toEqual([]);
  expect(b.previous[2]).toEqual(["source 1"]);
  expect(b.previous[3]).toEqual(["source 1", "source 2"]);
  b.release("provider", 1);
  await shown;
});

test("an image on screen that fails does not hold the ones below it", async () => {
  const b = background();
  b.hold("fetch", 1);
  const shown = b.translate(1), second = b.send({ type: "translate", src: "https://images.test/2", page: "https://reader.test/g/123/1", ask: "ask2", offScreen: true }, undefined, 1) as Promise<TranslateReply>;
  await quiet();
  await b.send({ type: "abandon", ask: "ask1" });
  expect(await second).toHaveProperty("units");
  b.release("fetch", 1);
  await shown;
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

test("balloons ready before the reply go to every request that waits for the page, void ones are taken back, and a page read ahead tells the reader who gets there", async () => {
  const b = background({ "gloss:https://reader.test/g/123": { glossary: { "名": "Aiko" }, pinned: { Eiko: "Aiko" } } });
  b.earlies[1] = [["first", 500], ["", 0], ["Eiko!", 500]]; b.earlies[2] = [["ahead", 500]];
  for (const id of [1, 2]) b.hold("provider", id);
  const pages = [b.translate(1, 7, "a"), b.translate(1, 7, "b")]; // two images of one page with the same source
  await until(() => b.told.length === 6);
  for (const ask of ["a", "b"]) expect(b.told.filter((t) => t[1] === ask)).toEqual([[7, ask, "first"], [7, ask, undefined], [7, ask, "Aiko!"]]); // in the user's pinned spelling
  await b.prefetch(2);
  await until(() => b.counts[2]?.provider === 1);
  expect(b.told).toHaveLength(6); // nobody looks at page 2 yet
  const next = b.translate(2, 7);
  await until(() => b.told.length === 7);
  expect(b.told[6]).toEqual([7, "ask2", "ahead"]);
  for (const id of [1, 2]) b.release("provider", id);
  await Promise.all([...pages, next]);
});
test("a strip shows balloons early from its first window only", async () => {
  const b = background();
  b.tall[3] = { height: 9000, units: () => [100] };
  b.earlies[3] = [["top", 100], ["lower", 2000]]; // every window has these to show
  await b.translate(3, 7);
  await until(() => b.counts[3]!.provider >= 3);
  expect(b.told.map((t) => t[2])).toEqual(["top", "lower"]);
});
test("running prefetch adoption imports only that page's glossary and language, not the unread future", async () => {
  const b = background();
  await b.translate(1);
  b.glossaryAdds[2] = { "世田時": "Setaji" }; b.langs[2] = "japanese";
  b.glossaryAdds[3] = { "別": "Other" }; b.langs[3] = "korean";
  b.hold("provider", 2);
  await b.prefetch(2); await b.prefetch(3);
  await until(() => b.pagesOf(3).length === 1);
  const navigation = b.translate(2);
  await flush();
  b.release("provider", 2);
  await navigation;
  const ctx = Object.entries(b.data).find(([k]) => /^ctx:/.test(k))![1] as { lang: string };
  expect((b.data["gloss:https://reader.test/g/123"] as { glossary: Record<string, string> }).glossary).toEqual({ "世田時": "Setaji" });
  expect(ctx.lang).toBe("japanese");
});

test("completed cache adoption restores the page-local glossary and language after background restart", async () => {
  const b = background();
  await b.translate(1);
  b.glossaryAdds[2] = { "世田時": "Setaji" }; b.langs[2] = "japanese";
  b.glossaryAdds[3] = { "別": "Other" }; b.langs[3] = "korean";
  await b.prefetch(2); await b.prefetch(3);
  await until(() => b.pagesOf().length === 3);
  const restarted = background(b.data, true, b.pages);
  await restarted.translate(2);
  const ctx = Object.entries(restarted.data).find(([k]) => /^ctx:/.test(k))![1] as { lang: string };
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
  const ctx = Object.entries(b.data).find(([k]) => /^ctx:/.test(k))![1] as { lang: string };
  expect(ctx.lang).toBe("korean");
});

test("a page that read nothing and knew no language leaves the series language as it was", async () => {
  const b = background();
  await b.translate(1);
  b.langs[2] = undefined;
  await b.translate(2);
  const ctx = Object.entries(b.data).find(([k]) => /^ctx:/.test(k))![1] as { lang: string };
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

test("startup drops pages of other CACHE_VERSIONs, the page rows older releases kept in storage.local, replies to another prompt and stale error rows; keeps current pages, all context rows and this prompt's replies", async () => {
  const v = Number(/CACHE_VERSION = (\d+)/.exec(code)![1]);
  const keep = { "ctx:https://reader.test/g/1": {}, [`ctx${v - 1}:m:s`]: {}, [`ctx${v}:s`]: {}, "rp:p1:https://images.test/1:0a1b": { items: [], glossary_add: {} }, settings: {}, "site:reader.test": true, lang: "korean" };
  const stale = { [`tl${v}:https://images.test/1`]: [], [`tl${v - 1}:m:https://images.test/1`]: [], "tl:m:unversioned": [], "rp:p0:https://images.test/1:0a1b": {}, [`story${v}:x`]: {}, "error:https://reader.test/g/1": "boom" };
  const page = { units: [], story: {} };
  for (const keysApi of [true, false]) { // getKeys() (Firefox 143+) or the get(null) fallback
    const b = background({ ...keep, ...stale }, keysApi, { [`tl${v}:https://images.test/1`]: page, [`tl${v - 1}:https://images.test/1`]: page });
    await until(() => Object.keys(stale).every((k) => !(k in b.data)));
    expect(b.pagesOf()).toEqual([`tl${v}:https://images.test/1`]);
    expect(Object.keys(keep).filter((k) => !(k in b.data))).toEqual([]); // every current row survives (other startup writes may add rows of their own)
  }
});

test("a page whose OCR fails is reported and not cached as translated; the next attempt works", async () => {
  const b = background();
  b.analysisFailures.add(11);
  expect(await b.translate(11)).toEqual({ error: expect.stringContaining("ocr worker died") });
  await flush();
  expect(b.pagesOf()).toEqual([]);
  expect("units" in await b.translate(11)).toBe(true);
});

test("the content script runs only on the sites switched on: registered at start and by the switch, put into the site's open tabs, gone when switched off", async () => {
  const b = background({ "site:on.test": true, "site:off.test": false, "dir:site:rtl.test": "rtl" });
  await until(() => b.scripts.length === 2);
  expect(b.scripts).toEqual(["*://on.test/*", "*://www.on.test/*"]);
  b.tabs.push({ id: 7, url: "https://www.new.test/ch/1" }, { id: 8, url: "https://other.test/" });
  b.site("new.test", true);
  await until(() => b.injected.length === 1);
  expect(b.injected).toEqual([7]);
  expect(b.scripts).toContain("*://new.test/*");
  b.updated(9, "complete", "https://new.test/ch/2"); // restored from the back/forward cache
  b.updated(8, "complete", "https://other.test/");
  b.tabs.push({ id: 10, url: "https://quick.test/" });
  b.site("quick.test", true); b.site("quick.test", false); // switched off again before the registration is through
  b.site("new.test", false);
  await until(() => b.scripts.length === 2);
  b.updated(9, "complete", "https://new.test/ch/2");
  await flush();
  expect(b.injected).toEqual([7, 9]);
  expect(b.scripts).toEqual(["*://on.test/*", "*://www.on.test/*"]);
});

test("the page-world ahead script is registered at document_start in MAIN only while the look-ahead setting is above zero", async () => {
  const b = background({ "site:on.test": true, ahead: 0 });
  await until(() => b.scripts.length === 2);
  expect(b.aheadScripts).toEqual([]);
  expect(b.regs.filter((r) => r.world === "MAIN")).toEqual([]);
  b.setAhead(3);
  await until(() => b.aheadScripts.length === 2);
  expect(b.aheadScripts).toEqual(["*://on.test/*", "*://www.on.test/*"]);
  expect(b.regs.filter((r) => r.world === "MAIN")).toEqual([{ matches: ["*://on.test/*", "*://www.on.test/*"], js: [{ file: "/ahead.js" }], runAt: "document_start", world: "MAIN" }]);
  b.setAhead(0);
  await until(() => b.aheadScripts.length === 0);
  b.site("on.test", false);
  await until(() => b.scripts.length === 0);
  b.setAhead(2);
  await flush();
  expect(b.aheadScripts).toEqual([]); // off sites do not get it back
});

test("a page the reader moved past is cancelled before it starts, so the new page is next; a started page, or one another reader still waits for, is not", async () => {
  const b = background();
  b.hold("analysis", 1); // page 1 is being analysed when the reader flips on
  const first = b.translate(1);
  await until(() => b.counts[1]?.ocr === 1);
  const stale = [2, 3, 4].map((id) => b.translate(id));
  await flush();
  for (const id of [1, 2, 3, 4]) await b.send({ type: "abandon", ask: `ask${id}` });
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
  await b.send({ type: "abandon", ask: "ask7" });
  b.release("analysis", 6);
  expect("units" in await busy && "units" in await a && "units" in await c).toBe(true);
  expect(b.counts[7]).toMatchObject({ ocr: 1, provider: 1 });
  // a prefetched page is not the reader's to abandon
  b.hold("analysis", 8);
  const holder = b.translate(8);
  await until(() => b.counts[8]?.ocr === 1);
  expect(await b.prefetch(9)).toBe(true);
  await flush();
  await b.send({ type: "abandon", ask: "ask9" });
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
  b.data.settings = { rev: 2, provider: "opencode", providers: { opencode: { key: "k", model: "other-model" } } };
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
  const save = (entries: unknown, url?: string) => b.send({ type: "glossary-save", entries: entries as never, series: "https://reader.test/g/123" }, url); // the series the get reply named
  expect(await get()).toEqual({ error: expect.stringContaining("No web page") });
  expect(await get("about:blank")).toEqual({ error: expect.stringContaining("No web page") });
  expect(await get(page)).toEqual({ entries: [["田", "Ta Na; female"], ["X", "Ex"]], series: "https://reader.test/g/123" });
  expect(await get("https://reader.test/other/1/2")).toEqual({ entries: [], series: "https://reader.test/other/1" }); // another series: its own (empty) glossary
  for (const entries of [undefined, "x", [{ src: "a" }], [{ src: "", en: "b" }], [{ src: "a", en: "x".repeat(201) }], [{ src: "a", en: "b" }, { src: "a", en: "c" }]])
    expect(await save(entries, page)).toEqual({ error: expect.any(String) });
  expect(await save([{ src: "a", en: "b" }])).toEqual({ error: expect.stringContaining("No web page") });
  expect((b.data[SERIES] as Row).glossary).toEqual({ 田: "Ta Na; female", X: "Ex" }); // nothing invalid was saved
  expect(await save([{ src: "田", en: "Tana; female" }, { src: "新", en: "Shin" }], page)).toEqual({ renames: [["Ta Na", "Tana"], ["新", "Shin"]] });
  expect(b.data[SERIES]).toEqual({ glossary: { 田: "Tana; female", 新: "Shin" }, pinned: { 田: "Tana; female", 新: "Shin", X: null } });
  b.glossaryAdds[1] = { 田: "Wrong", X: "Back", 山: "Yama" };
  await b.translate(1);
  expect(b.glossSeen[1]).toEqual({ 田: "Tana; female", 新: "Shin", 山: "Yama" }); // the fix stays, the deleted name stays gone, a new name is still learned
  expect((b.data[SERIES] as Row).glossary).toEqual({ 田: "Tana; female", 新: "Shin", 山: "Yama" });
  // a pinned wrong English spelling also fixes the English of fresh and cached replies, while the cached row keeps what the model wrote
  expect(await save([{ src: "vegunaria", en: "vignaria" }], page)).toEqual({ renames: [["vegunaria", "vignaria"]] });
  b.replyEn[2] = "Vegunaria met vegunaria";
  const en = (r: TranslateReply) => "units" in r && r.units[0]!.en, row = () => b.pages[b.pagesOf(2)[0]!]?.units;
  expect(en(await b.translate(2))).toBe("Vignaria met vignaria");
  await until(() => row() !== undefined);
  expect(row()![0]!.en).toBe("Vegunaria met vegunaria");
  expect(en(await b.translate(2))).toBe("Vignaria met vignaria"); // reload: from the cache, no new call
  expect(b.counts[2]!.provider).toBe(1);
  b.data.settings = { rev: 2 };
  expect(await get(page)).toEqual({ error: expect.stringContaining("off") });
  expect(await save([], page)).toEqual({ error: expect.stringContaining("off") });
});

// The panel read series A's glossary; the page then moved on in place (no reload, the tab's URL is now series B) and Save was pressed: A's rows replaced B's glossary.
test("a glossary save is refused when the tab is on another series than the one the panel read, and writes nothing", async () => {
  const b = background({ settings: { rev: 2, editGlossary: true }, "gloss:https://reader.test/g/123": { glossary: { A: "Alpha" }, pinned: {} }, "gloss:https://reader.test/g/456": { glossary: { B: "Beta" }, pinned: {} } });
  const a = "https://reader.test/g/123/1", other = "https://reader.test/g/456/1";
  const opened = (await b.send({ type: "glossary-get" }, a)) as { entries: [string, string][]; series: string };
  expect(opened.entries).toEqual([["A", "Alpha"]]);
  const refused = await b.send({ type: "glossary-save", entries: [{ src: "A", en: "Alpha2" }], series: opened.series }, other); // the tab is on series 456 now
  expect(refused).toEqual({ error: expect.stringContaining("open the glossary again") });
  expect((b.data["gloss:https://reader.test/g/456"] as Row).glossary).toEqual({ B: "Beta" });
  expect((b.data["gloss:https://reader.test/g/123"] as Row).glossary).toEqual({ A: "Alpha" });
  expect(await b.send({ type: "glossary-save", entries: [{ src: "A", en: "Alpha2" }] } as never, a)).toEqual({ error: expect.stringContaining("open the glossary again") }); // no series named: refused too
  expect(await b.send({ type: "glossary-save", entries: [{ src: "A", en: "Alpha2" }], series: opened.series }, "https://reader.test/g/123/9")).toEqual({ renames: [["Alpha", "Alpha2"]] }); // another page of the same series is fine
  expect((b.data["gloss:https://reader.test/g/123"] as Row).glossary).toEqual({ A: "Alpha2" });
});

test("an image download that hangs, in its headers or in its body, is aborted after the limit and retried like a network error", async () => {
  const b = background();
  const url = (id: number) => `https://images.test/${id}`, count = (id: number) => b.fetched.filter((u) => u === url(id)).length;
  const base = b.timeouts.length;
  b.stalls[url(21)] = ["headers", "body"];
  const reply = b.translate(21);
  for (const n of [1, 2]) {
    await until(() => count(21) === n && b.timeouts.length > base);
    expect(b.timeouts.at(-1)!.ms).toBe(30_000); // IMAGE_TIMEOUT, unmeasured
    b.expire();
  }
  expect("units" in await reply).toBe(true); // the third try is a normal download
  expect(count(21)).toBe(3);
  expect(b.sleeps).toHaveLength(2); // each timeout waited the usual backoff before the next try
  expect(b.timeouts).toHaveLength(base); // no timer outlives its download
  b.stalls[url(22)] = Array(6).fill("headers"); // every try hangs: the image fails after IMAGE_TRIES, saying why
  const failed = b.translate(22);
  for (let n = 1; n <= 6; n++) {  await until(() => count(22) === n && b.timeouts.length > base); b.expire(); }
  expect(await failed).toEqual({ error: expect.stringContaining("took longer than 30 s"), image: true });
  expect(count(22)).toBe(6);
});

test("translate again skips the cached reply, asks with temperature 0.7 for that one request, redoes the analysis and replaces the cached row; other pages are untouched", async () => {
  const b = background();
  const row = (id: number) => b.pages[b.pagesOf(id)[0]!]?.units[0]?.en;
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
  const story = Object.entries(b.data).find(([k]) => /^ctx:/.test(k))![1] as { previous: string[] };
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

// A 14000 px strip (a webtoon page): windows of 4096 px starting every 3376 (512 px overlap) at 0, 3376, 7168 and 10128, the last one 3248 px high. A unit belongs to the window holding its
// centre outside the 256 px each side of a cut. A window gives one part of the reply: its units in order; the indexes of the page never change once a part is out.
const strip14000 = (): { height: number; units: (top: number) => number[] } => ({ height: 14000, units: (top) => (top === 0 ? [100, 3700, 3900] : [100, 400, 3000]) });
const centres = (units: { box: { y1: number; y2: number } }[]) => units.map((u) => (u.box.y1 + u.box.y2) / 2);
const quiet = async () => { for (let i = 0; i < 10; i++) await flush(); };
const cacheWrites = (b: { writes: string[] }) => b.writes.filter((k) => /^tl\d+:/.test(k));

test("a strip taller than one window is cut in overlapping windows and each unit is kept once", async () => {
  const b = background();
  b.tall[20] = strip14000();
  const { units } = await b.strip(20);
  expect(b.counts[20]!.ocr).toBe(4);
  // windows overlap by a page width (720): window 0 keeps centres below 4096 - 360 (3900 is dropped), the others those from 360 on (each one's 100 is dropped); the last window's end is the image's own
  expect(centres(units)).toEqual([100, 3700, 3776, 6376, 7152, 9752, 10528, 13128]); // in the strip's own rows: windows start every 3376
  b.tall[21] = { height: 4096, units: () => [] }; // one window holds exactly 4096 px
  await b.translate(21);
  expect(b.counts[21]!.ocr).toBe(1);
  b.tall[22] = { height: 4097, units: () => [] };
  await b.translate(22);
  expect(b.counts[22]!.ocr).toBe(2);
});

test("an image no taller than one window is one reply without `more`, cached once", async () => {
  const b = background();
  b.tall[23] = { height: 4096, units: () => [100, 2000] };
  const reply = await b.translate(23);
  if (!("units" in reply)) throw new Error(reply.error);
  expect(Object.keys(reply).sort()).toEqual(["key", "units"]);
  expect(reply.units).toHaveLength(2);
  expect(reply.key.endsWith(":https://images.test/23")).toBe(true);
  expect(b.counts[23]).toEqual({ ocr: 1, provider: 1, inpaint: 1 });
  await until(() => cacheWrites(b).length > 0);
  await quiet();
  expect(cacheWrites(b)).toEqual([reply.key]);
});

test("the first part of a strip arrives before its later windows are analysed, the rest in order with stable indexes", async () => {
  const b = background();
  b.tall[40] = strip14000();
  b.hold("analysis", 40, 3376); // the second window's analysis is not done
  b.hold("patch", 40, 10128); // the job stays alive (it is dropped once the page is cached), so the parts come from it
  const first = await b.translate(40); // arrives without it
  if (!("units" in first)) throw new Error(first.error);
  expect(first.more).toBe(true);
  expect(centres(first.units)).toEqual([100, 3700]);
  expect(b.counts[40]).toMatchObject({ ocr: 2, provider: 1 }); // the second window has started and waits; the third and fourth have not
  let second: MoreReply | undefined;
  void b.more(40, first.key, 1, 2).then((r) => { second = r; });
  await quiet();
  expect(second).toBeUndefined(); // part 1 is out only when its window is
  b.release("analysis", 40, 3376);
  await until(() => second !== undefined);
  if (!second || "error" in second) throw new Error("part 1 failed");
  expect(second.more).toBe(true);
  expect(centres(second.units)).toEqual([3776, 6376]);
  const third = await b.more(40, first.key, 2, 4), fourth = await b.more(40, first.key, 3, 6);
  expect(third).toMatchObject({ more: true });
  expect("more" in fourth).toBe(false); // the last part says nothing more follows
  // each part's patches carry the indexes of the whole page
  expect([await b.patchKeys(first.key, 0), await b.patchKeys(first.key, 1), await b.patchKeys(first.key, 2)]).toEqual([[0, 1], [2, 3], [4, 5]]);
  b.release("patch", 40, 10128);
  expect(await b.patchKeys(first.key, 3)).toEqual([6, 7]);
});

test("a part's erase patches do not wait for the later windows' inpainting; the page is cached once, whole, after the last, and replayed whole", async () => {
  const b = background();
  b.tall[47] = strip14000();
  b.hold("patch", 47, 3376);
  const first = await b.translate(47);
  if (!("units" in first)) throw new Error(first.error);
  expect(await b.patchKeys(first.key, 0)).toEqual([0, 1]); // resolves while window 1's inpainting is held
  for (const part of [1, 2, 3]) await b.more(47, first.key, part, 2 * part);
  await quiet();
  expect(cacheWrites(b)).toEqual([]); // nothing cached while a window is still being inpainted
  b.release("patch", 47, 3376);
  await until(() => cacheWrites(b).length > 0);
  await quiet();
  expect(cacheWrites(b)).toEqual([first.key]); // once
  expect(b.pages[first.key]!.units).toHaveLength(8); // whole page
  const replay = await b.translate(47);
  if (!("units" in replay)) throw new Error(replay.error);
  expect(replay.units).toHaveLength(8);
  expect("more" in replay).toBe(false); // a cache hit is one reply
  expect(b.counts[47]!.ocr).toBe(4);
  const late = await b.more(47, first.key, 2, 4); // a slow asker whose job is gone gets the rest of the cached page
  if ("error" in late) throw new Error(late.error);
  expect(late.units).toHaveLength(4);
  expect("more" in late).toBe(false);
});

test("a second requester of a running strip gets the first part and every later one, also those finished before it joined", async () => {
  const b = background();
  b.tall[42] = strip14000();
  b.hold("provider", 42, 10128); // the last window's translation is not done
  const one = await b.translate(42);
  await until(() => b.counts[42]?.provider === 4);
  const two = await b.translate(42); // joins the running job: windows 0 to 2 are translated already
  expect(two).toEqual(one);
  if (!("key" in two)) throw new Error(two.error);
  const parts = [1, 2, 3].map((part) => b.more(42, two.key, part, 2 * part));
  expect(await parts[0]).toMatchObject({ more: true });
  expect(await parts[1]).toMatchObject({ more: true });
  b.release("provider", 42, 10128);
  expect("more" in (await parts[2]!)).toBe(false);
  expect(b.counts[42]).toMatchObject({ ocr: 4, provider: 4 }); // one pipeline for both
});

test("a strip abandoned while a window is queued stops analysing the rest, before its first reply and after it", async () => {
  const b = background();
  b.tall[43] = strip14000();
  b.hold("analysis", 43, 0);
  const never = b.translate(43);
  await until(() => b.counts[43]?.ocr === 1);
  await b.send({ type: "abandon", ask: "ask43" });
  b.release("analysis", 43, 0);
  expect(await never).toEqual({ error: "Prefetch cancelled" });
  await quiet();
  expect(b.counts[43]).toMatchObject({ ocr: 1, provider: 0 }); // the running analysis finished; no later window started, nothing went to the provider
  b.tall[44] = strip14000(); // after the first part: the window running then finishes, the ones behind it never start
  b.hold("analysis", 44, 3376);
  const first = await b.translate(44);
  if (!("units" in first)) throw new Error(first.error);
  await until(() => b.counts[44]?.ocr === 2);
  await b.send({ type: "abandon", ask: "ask44" });
  b.release("analysis", 44, 3376);
  expect("error" in await b.more(44, first.key, 1, 2)).toBe(true);
  await quiet();
  expect(b.counts[44]).toMatchObject({ ocr: 2, provider: 1 });
  expect(cacheWrites(b)).toEqual([]);
  expect((await b.strip(44)).units).toHaveLength(8); // asked again later, the strip is translated afresh
  expect(b.counts[44]!.ocr).toBe(2 + 4);
});

test("a window that fails keeps the parts already out and fails the later ones; nothing is cached; the pill sees pending, then failed", async () => {
  const b = background(), url = (id: number) => `https://images.test/${id}`;
  b.tall[45] = strip14000();
  b.failuresAt.add("45@3376");
  b.hold("provider", 45, 3376); // the failing window's call is still out while the first part is used
  const first = await b.translate(45);
  if (!("units" in first)) throw new Error(first.error);
  expect(first.more).toBe(true);
  expect(await b.send({ type: "ready", srcs: [url(45)] })).toEqual(["pending"]);
  expect(await b.patchKeys(first.key, 0)).toEqual([0, 1]); // what is up gets its erase
  b.release("provider", 45, 3376);
  expect(await b.more(45, first.key, 1, 2)).toEqual({ error: expect.stringContaining("controlled provider failure") });
  expect("error" in await b.more(45, first.key, 2, 4)).toBe(true); // the windows behind a failed one fail with it
  await quiet();
  expect(await b.send({ type: "ready", srcs: [url(45)] })).toEqual(["failed"]);
  expect(cacheWrites(b)).toEqual([]);
});

test("the pill's ready means the whole strip is translated", async () => {
  const b = background(), src = "https://images.test/46";
  b.tall[46] = strip14000();
  b.hold("analysis", 46, 10128);
  const first = await b.translate(46);
  if (!("units" in first)) throw new Error(first.error);
  expect(await b.send({ type: "ready", srcs: [src] })).toEqual(["pending"]);
  b.release("analysis", 46, 10128);
  for (const part of [1, 2, 3]) await b.more(46, first.key, part, 2 * part);
  await until(() => cacheWrites(b).length > 0);
  expect(await b.send({ type: "ready", srcs: [src] })).toEqual(["ready"]);
});

test("every window's text is the story the next page sees, and each window gets the earlier windows' text as context", async () => {
  const b = background();
  b.tall[50] = strip14000();
  b.tall[51] = { height: 1000, units: () => [100] };
  await b.strip(50);
  expect(b.previous[50]).toEqual(["source 50", "source 50", "source 50"]); // the fourth window's context: the three before it
  await b.translate(51);
  expect(b.previous[51]).toEqual(Array(4).fill("source 50"));
});

test("clearing rows removes at most 100 at a time", async () => {
  const old = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`tl1:old:https://images.test/${i}`, []]));
  const b = background(old); // the start-up cleanup drops rows of other cache versions
  await until(() => b.removals.length >= 3);
  expect(b.removals).toEqual([100, 100, 50]);
});

test("a strip's windows are translated four at a time", async () => {
  const b = background();
  b.tall[30] = { height: 5 * 3376 + 4096, units: () => [] }; // six windows
  b.hold("provider", 30);
  const reply = b.strip(30);
  await until(() => b.counts[30]?.provider === 4);
  for (let i = 0; i < 10; i++) await flush();
  expect(b.counts[30]!.ocr).toBe(6);
  expect(b.counts[30]!.provider).toBe(4); // the other two wait for a free call
  b.release("provider", 30);
  expect((await reply).units).toEqual([]);
  expect(b.counts[30]!.provider).toBe(6);
});

// The reading direction a user sets for a site (`dir:site:<host>`, absent = Auto) is read by the background for the page's site on every translation: it reaches the pipeline,
// is part of the page's cache row only when set (Auto keeps the row it always had), and a change applies to the next page without a reload.
test("a site's reading direction reaches the pipeline and the cache key only when set, applies to the next page, and leaves other sites alone", async () => {
  const b = background();
  const auto = (await b.translate(1)) as { key: string };
  expect(b.dirs).toEqual([undefined]);
  expect(auto.key).toMatch(/^tl\d+:https:\/\/images\.test\/1$/); // no direction and no model in it
  b.data[dirKey("https://reader.test/g/123/1")] = "rtl"; // what the options page stores; no reload, no message
  const rtl = (await b.translate(1)) as { key: string };
  expect(b.dirs).toEqual([undefined, "rtl"]); // analysed again: the units differ
  expect(rtl.key).toBe(auto.key.replace(/:https:/, ":rtl:https:"));
  expect(await b.send({ type: "ready", srcs: ["https://images.test/1"] }, "https://www.reader.test/g/123/2")).toEqual(["ready"]); // www and the bare host are one site
  b.data[dirKey("https://reader.test/")] = "ltr";
  expect(((await b.translate(1)) as { key: string }).key).toBe(auto.key.replace(/:https:/, ":ltr:https:"));
  expect(b.dirs).toEqual([undefined, "rtl", "ltr"]);
  await b.send({ type: "translate", src: "https://images.test/2", page: "https://other.test/g/123/2" }); // another site: Auto
  expect(b.dirs).toEqual([undefined, "rtl", "ltr", undefined]);
  b.data[dirKey("https://reader.test/")] = "sideways"; // not a direction: Auto
  expect(((await b.translate(1)) as { key: string }).key).toBe(auto.key);
  expect(b.counts[1]!.ocr).toBe(3); // the Auto row of 1 was still there: found, not analysed again
});

// ---- continuations of a tall page (reviewer's findings): a part is the job's own, a joiner gets the page's text, "translate again" does not deadlock
test("a slow asker whose strip is cached gets no units, not an error, when the last windows held no text", async () => {
  const b = background();
  b.tall[60] = { height: 14000, units: (top) => (top === 0 ? [100] : []) };
  const first = await b.translate(60);
  if (!("units" in first)) throw new Error(first.error);
  await until(() => cacheWrites(b).length > 0); // the job is gone: the cached row (one unit) answers
  await quiet();
  expect(await b.more(60, first.key, 3, 1)).toEqual({ units: [] });
});

test("translate again while a speculative strip still has windows queued is not a deadlock", async () => {
  const b = background();
  b.tall[61] = strip14000();
  b.hold("analysis", 61, 3376); // window 1 is being analysed, windows 2 and 3 wait behind it (and behind the foreground, for a speculative job)
  expect(await b.prefetch(61)).toBe(true);
  await until(() => b.counts[61]?.ocr === 2);
  let again: Awaited<ReturnType<typeof b.again>> | undefined;
  void b.again(61).then((r) => { again = r; });
  await quiet();
  b.release("analysis", 61, 3376);
  await until(() => again !== undefined);
  expect(again).toMatchObject({ more: true });
  expect(b.counts[61]!.ocr).toBeGreaterThanOrEqual(6); // the old job's windows were read, then the new job's
});

test("a slow asker keeps the parts of the translation it was given, also after translate again started another one", async () => {
  const b = background();
  b.tall[62] = strip14000();
  const first = await b.translate(62), oldJob = (first as { job: number }).job;
  if (!("units" in first)) throw new Error(first.error);
  await until(() => cacheWrites(b).length > 0);
  await quiet();
  b.replyEn[62] = "second wording";
  b.hold("patch", 62, 10128); // the new job stays unfinished: its row is not written
  const next = await b.again(62);
  if (!("units" in next)) throw new Error(next.error);
  expect(next.units[0]!.en).toBe("second wording");
  const late = await b.more(62, first.key, 1, 2, oldJob);
  if ("error" in late) throw new Error(late.error);
  expect(late.units.length).toBeGreaterThan(0);
  expect(late.units.map((u) => u.en)).not.toContain("second wording"); // the first translation's rest, not the new job's part 1
  b.release("patch", 62, 10128);
});

test("a foreground requester joining a prefetched strip still adopts the text of every window into the series story", async () => {
  const b = background();
  b.tall[63] = strip14000();
  b.hold("analysis", 63, 3376); // the first part is out while later windows are unread
  expect(await b.prefetch(63)).toBe(true);
  await until(() => b.counts[63]?.ocr === 2);
  const joined = await b.translate(63);
  expect(joined).toMatchObject({ more: true });
  b.release("analysis", 63, 3376);
  await until(() => b.counts[63]?.ocr === 4);
  const story = () => (Object.entries(b.data).find(([k, v]) => k.startsWith("ctx") && v && typeof v === "object" && "previous" in v)?.[1] as { previous: string[] } | undefined)?.previous ?? [];
  await until(() => story().includes("source 63"));
});

// A strip the site sliced into images (content.ts sends what touches the page): the rows of a neighbour are read with the page only where the art runs through the join.
test("a page is read with its neighbours' rows at a join that is not blank, its own rows marked and its units placed in its own coordinates", async () => {
  const b = background();
  b.tall[71] = { height: 200, units: () => [] };
  const reply = await b.beside(70, 71, 72);
  if (!("units" in reply)) throw new Error(reply.error);
  // half a page width (360) of each neighbour, at most its height: all 200 rows of the one above
  expect(b.reads).toEqual([{ id: 70, height: 200 + 1000 + 360, own: [200, 1200], page: [200, 1200], draws: [[71, 0, 200, 0], [70, 0, 1000, 200], [72, 0, 360, 1200]] }]);
  expect(reply.units).toMatchObject([{ box: { y1: -200, y2: -190 } }]); // moved up by the rows read above the page
});

test("a canvas neighbour's edge rows are cropped and decoded like a neighbour image, never fetched by URL, and its pixel id keys the cache", async () => {
  const b = background(), row = (id: number) => `data:image/png;base64,${btoa(String.fromCharCode(id))}`;
  b.ends[70] = { above: true, below: true };
  const first = await b.besideRows(70, "px:720x2800:aaa", row(71), "px:720x800:bbb", row(72));
  if (!("units" in first)) throw new Error(first.error);
  // Half a page width (360 rows) of each canvas neighbour; the whole 1000 px tall neighbour is not sent or read.
  expect(b.reads).toEqual([{ id: 70, height: 1720, own: [360, 1360], page: [360, 1360], draws: [[71, 640, 360, 0], [70, 0, 1000, 360], [72, 0, 360, 1360]] }]);
  expect(b.fetched).toEqual(["https://images.test/70"]);
  expect(first.units).toMatchObject([{ box: { y1: -360, y2: -350 } }]);
  await quiet();
  const changed = await b.besideRows(70, "px:720x2800:ccc", row(71), "px:720x800:bbb", row(72));
  if (!("units" in changed)) throw new Error(changed.error);
  expect(changed.key).not.toBe(first.key); // a different canvas above is a different page and join
  expect(b.reads).toHaveLength(2);
  await quiet();
  const cached = await b.besideRows(70, "px:720x2800:ccc", row(71), "px:720x800:bbb", row(72));
  if (!("units" in cached)) throw new Error(cached.error);
  expect(cached.key).toBe(changed.key);
  expect(b.reads).toHaveLength(2); // the same canvas pixels reuse the cache
});

test("a blank join adds no rows: nothing crosses a flat row on either side", async () => {
  const b = background();
  b.blank.add(71); // the image above ends flat
  await b.beside(70, 71, 72);
  expect(b.reads[0]).toEqual({ id: 70, height: 1360, own: [0, 1000], page: [0, 1000], draws: [[70, 0, 1000, 0], [72, 0, 360, 1000]] });
  b.blank.add(73); // this page's own edges are flat
  await b.beside(73, 74, 75);
  expect(b.reads[1]).toEqual({ id: 73, height: 1000, own: [0, 1000], page: [0, 1000], draws: [[73, 0, 1000, 0]] });
});

test("a neighbour that fails or has another pixel width is left out; a failed one leaves the page uncached, to be read with it on a later visit", async () => {
  const b = background();
  b.replies["https://images.test/71"] = () => ({ status: 404 });
  expect("units" in await b.beside(70, 71)).toBe(true);
  expect(b.reads[0]).toMatchObject({ height: 1000, draws: [[70, 0, 1000, 0]] });
  b.widths[76] = 800;
  const reply = await b.beside(75, undefined, 76);
  if (!("units" in reply)) throw new Error(reply.error);
  expect(b.reads[1]).toMatchObject({ height: 1000, draws: [[75, 0, 1000, 0]] });
  await quiet();
  expect(cacheWrites(b)).toEqual([reply.key]); // the width is the page's last word, the failed download is not
  await b.beside(77, "http://192.168.0.1/page.png");
  expect(b.fetched).not.toContain("http://192.168.0.1/page.png");
});

test("on the way back a page is not read again for neighbours that are not up yet, nor for any at an edge nothing on it ends at", async () => {
  const b = background();
  b.ends[70] = { above: true, below: true };
  const joined = await b.beside(70, 71, 72);
  await quiet();
  for (const [above, below] of [[undefined, 72], [71, undefined], [undefined, undefined]]) expect(await b.beside(70, above, below)).toMatchObject({ key: (joined as { key: string }).key });
  expect(b.counts[70]!.ocr).toBe(1);
  await b.beside(70, 73, 72); // another image above, at an edge something ends at
  expect(b.counts[70]!.ocr).toBe(2);
  await b.beside(73, 74, 75); // nothing on this page ends at an edge
  await quiet();
  await b.beside(73, 76, undefined);
  await b.translate(73);
  expect(b.counts[73]!.ocr).toBe(1);
});

test("translated again, a page never comes back in the wording it had with other neighbours", async () => {
  const b = background();
  await b.beside(70, 71, 72);
  await quiet();
  b.replyEn[70] = "another wording";
  await b.again(70);
  await quiet();
  for (const [above, below] of [[undefined, 72], [71, 72]] as const) { // also the very neighbours the old wording was read with
    const back = await b.beside(70, above, below);
    expect("units" in back && back.units[0]!.en).toBe("another wording");
    await quiet();
  }
  const n = b.counts[70]!.ocr;
  await b.beside(70, 71, 72);
  expect(b.counts[70]!.ocr).toBe(n); // read anew once, then stored
});

test("a reading still running when the page is translated again is neither joined by later readers nor stored", async () => {
  const b = background();
  b.hold("analysis", 70);
  const old = b.beside(70, 71, 72);
  await until(() => b.counts[70]?.ocr === 1);
  b.release("analysis", 70);
  b.hold("patch", 70); // it is read and lettered, its erase still runs
  await old;
  b.replyEn[70] = "another wording";
  await b.again(70);
  await quiet();
  const later = await b.beside(70, 71, 72);
  expect("units" in later && later.units[0]!.en).toBe("another wording");
  b.release("patch", 70);
  await quiet();
  const back = await b.beside(70, 71, 72);
  expect("units" in back && back.units[0]!.en).toBe("another wording");
});

test("who was shown a reading that another tab had translated again still gets its erases, however late it asks", async () => {
  const b = background();
  b.hold("patch", 73);
  const shown = await b.beside(73, 74, 75);
  if (!("units" in shown)) throw new Error(shown.error);
  expect(shown.units[0]!.pending).toBe(true);
  await b.again(73);
  b.release("patch", 73);
  await quiet();
  expect(b.pages[shown.key]).toBeUndefined();
  const late = await b.send({ type: "patches", key: shown.key }) as unknown as { patches: Record<number, string | null> };
  expect(late.patches[0]).toBeTruthy();
});

test("a page read with a neighbour is not the cached page read without", async () => {
  const b = background();
  b.ends[70] = { above: false, below: true };
  const alone = await b.translate(70);
  await quiet();
  const joined = await b.beside(70, undefined, 72);
  await quiet();
  expect(b.counts[70]!.ocr).toBe(2);
  expect("key" in alone && "key" in joined && alone.key !== joined.key).toBe(true);
  await b.beside(70, undefined, 72);
  await b.translate(70);
  expect(b.counts[70]!.ocr).toBe(2); // each is cached
});

test("a page that is no strip is one window whatever its size, so a balloon is read once", async () => {
  const b = background();
  b.widths[80] = 4102; // a 4102x5800 book page: taller than one window, not three widths tall
  b.tall[80] = { height: 5800, units: () => [3900] };
  const reply = await b.translate(80);
  if (!("units" in reply)) throw new Error(reply.error);
  expect(reply.units).toHaveLength(1);
  expect(b.reads).toHaveLength(1);
  expect(b.reads[0]).toMatchObject({ height: 5800 });
});

// ---- neighbours: found by an outside review
test("a neighbour that redirects is left out without the redirect being followed", async () => {
  const b = background();
  b.replies["https://images.test/71"] = () => ({ status: 200, url: "http://192.168.0.1/page.png" });
  expect("units" in await b.beside(70, 71)).toBe(true);
  expect(b.followed).toEqual([]);
  expect(b.reads[0]).toMatchObject({ draws: [[70, 0, 1000, 0]] });
});

test("no neighbour is fetched past a flat edge of the page, and one that hangs is given up after 5 s", async () => {
  const b = background();
  b.blank.add(70);
  await b.beside(70, 71, 72);
  expect(b.fetched).toEqual(["https://images.test/70"]);
  b.stalls["https://images.test/74"] = ["headers"];
  let reply: Awaited<ReturnType<typeof b.beside>> | undefined;
  void b.beside(73, 74).then((r) => { reply = r; });
  await until(() => b.timeouts.at(-1)?.ms === 5000);
  b.expire();
  await until(() => reply !== undefined);
  expect(reply).toHaveProperty("units");
  expect(b.fetched.filter((u) => u.endsWith("/74"))).toHaveLength(1); // one try
});

test("the later parts and patches of a strip that is not cached stay for its reader, for a while", async () => {
  const b = background();
  b.tall[90] = strip14000();
  b.replies["https://images.test/91"] = () => ({ status: 404 });
  const first = await b.beside(90, 91);
  if (!("units" in first)) throw new Error(first.error);
  await until(() => b.counts[90]?.inpaint === 4);
  await quiet(); // every window is done and the job is gone
  expect(cacheWrites(b)).toEqual([]);
  for (const part of [1, 2, 3]) expect(await b.more(90, first.key, part, 2 * part)).toHaveProperty("units");
  expect(await b.patchKeys(first.key, 1)).toEqual([2, 3]);
  b.expire();
  expect(await b.more(90, first.key, 1, 2)).toHaveProperty("error");
});

test("abandon drops the request it names, not another one for the same image read with other neighbours", async () => {
  const b = background(), ask = (id: string, side: "above" | "below", other: number) => b.send({ type: "translate", src: "https://images.test/7", page: "https://reader.test/g/123/7", ask: id, [side]: `https://images.test/${other}` }, undefined, 1) as Promise<TranslateReply>;
  b.hold("analysis", 1);
  const busy = b.translate(1);
  await until(() => b.counts[1]?.ocr === 1);
  const mine = ask("mine", "above", 8), other = ask("other", "below", 9);
  await quiet();
  await b.send({ type: "abandon", ask: "mine" });
  b.release("analysis", 1);
  await busy;
  expect(await mine).toEqual({ error: "Prefetch cancelled" });
  expect(await other).toHaveProperty("units");
});

test("the cache key keeps the two neighbour addresses apart, whatever they hold", async () => {
  const b = background(), at = (n: number) => `https://images.test/${n}`;
  b.ends[70] = { above: true, below: true };
  const one = await b.beside(70, `${at(1)} ${at(2)}`, at(3)), two = await b.beside(70, at(1), `${at(2)} ${at(3)}`);
  expect("key" in one && "key" in two && one.key !== two.key).toBe(true);
});

test("the reply names the edges a later neighbour could change the page at, also when it comes from the cache", async () => {
  const b = background();
  b.ends[70] = { above: true, below: true };
  expect(await b.translate(70)).toMatchObject({ open: ["above", "below"] });
  await until(() => cacheWrites(b).length > 0);
  await quiet();
  expect(await b.translate(70)).toMatchObject({ open: ["above", "below"] });
  expect(b.counts[70]!.ocr).toBe(1);
  b.blank.add(71); // nothing crosses a flat row
  b.ends[71] = { above: true, below: true };
  expect(await b.translate(71)).not.toHaveProperty("open");
});
