import { beforeAll, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import type { Msg, TranslateReply } from "../src/ext";

let code: string;
beforeAll(async () => {
  const built = await Bun.build({
    entrypoints: [new URL("../src/background.ts", import.meta.url).pathname], target: "browser", format: "iife",
    plugins: [{ name: "controlled-reader-replies", setup(b) {
      b.onLoad({ filter: /\/pipeline\.ts$/ }, () => ({ loader: "js", contents: "export const analyzeImage=(env,img)=>fixture.analyze(env,img);" }));
      b.onLoad({ filter: /\/providers\.ts$/ }, () => ({ loader: "js", contents: "export const usable=async()=>['fixture'];export const ping=async()=>({});" }));
    } }],
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  code = await built.outputs[0]!.text();
});

function background(saved: Record<string, unknown> = {}) {
  const data = structuredClone(saved), counts: Record<number, { ocr: number; provider: number; inpaint: number }> = {};
  const gates = new Map<string, PromiseWithResolvers<void>>(), previous: Record<number, string[]> = {};
  const failures = new Set<number>();
  const glossaryAdds: Record<number, Record<string, string>> = {}, langs: Record<number, string> = {};
  let listener: (m: Msg) => Promise<unknown>;
  const wait = async (stage: string, id: number) => { await gates.get(`${stage}:${id}`)?.promise; };
  const fixture = { async analyze(env: { settings: { providers: { chatgpt: { model: string } } } }, img: { data: Uint8ClampedArray }) {
    const id = img.data[0]!, count = counts[id] ??= { ocr: 0, provider: 0, inpaint: 0 };
    count.ocr++;
    await wait("analysis", id);
    return { lang: langs[id] ?? "spanish", sources: [`source ${id}`],
      translate: async (ctx: { previous: string[]; glossary: Record<string, string> }) => {
        count.provider++; previous[id] = ctx.previous;
        await wait("provider", id);
        if (failures.delete(id)) throw new Error("controlled provider failure");
        Object.assign(ctx.glossary, glossaryAdds[id]);
        return [{ box: { x1: 0, y1: 0, x2: 10, y2: 10 }, area: { x1: 0, y1: 0, x2: 10, y2: 10 }, src: `source ${id}`, en: env.settings.providers.chatgpt.model, pending: true }];
      },
      patches: async () => { count.inpaint++; await wait("patch", id); return { 0: null }; },
    };
  } };
  class Canvas {
    id = 0;
    constructor(public width: number, public height: number) {}
    getContext() { return { drawImage: (bmp: { id: number }) => { this.id = bmp.id; }, getImageData: () => ({ width: 720, height: 1000, data: new Uint8ClampedArray([this.id]) }) }; }
  }
  runInNewContext(code, {
    fixture, console, navigator: { hardwareConcurrency: 8, userAgent: "Android fixture" }, Promise, structuredClone,
    OffscreenCanvas: Canvas, WebAssembly, URL, setTimeout, clearTimeout,
    fetch: async (url: string) => {
      if (!url.startsWith("https://images.test/")) throw new Error("No workers in controlled replay");
      await wait("fetch", Number(url.split("/").pop()));
      return { ok: true, blob: async () => ({ id: Number(url.split("/").pop()) }) };
    },
    createImageBitmap: async (blob: { id: number }) => ({ id: blob.id, width: 720, height: 1000, close() {} }),
    browser: { runtime: { getURL: (p: string) => `asset:${p}`, onMessage: { addListener: (fn: typeof listener) => { listener = fn; } } },
      storage: { local: {
        get: async (keys: string | string[]) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, structuredClone(data[key])])),
        set: async (values: Record<string, unknown>) => { Object.assign(data, structuredClone(values)); },
      }, onChanged: { addListener() {} } }, tabs: { onUpdated: { addListener() {} } },
    },
  });
  const send = (m: Msg) => listener(m);
  return { data, counts, previous, failures, glossaryAdds, langs, send,
    translate: (id: number) => send({ type: "translate", src: `https://images.test/${id}`, page: `https://reader.test/g/123/${id}` }) as Promise<TranslateReply>,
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
  const ctx = Object.entries(b.data).find(([k]) => /^ctx\d+:/.test(k))![1] as { glossary: Record<string, string>; lang: string };
  expect(ctx.glossary).toEqual({ "世田時": "Setaji" });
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
  const ctx = Object.entries(restarted.data).find(([k]) => /^ctx\d+:/.test(k))![1] as { glossary: Record<string, string>; lang: string };
  expect(ctx.glossary).toEqual({ "世田時": "Setaji" });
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
