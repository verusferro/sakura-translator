import { expect, test } from "bun:test";
import { cachedModel, type ModelFile, type Store } from "../src/models";
import { downloadManga, escalator, greedy, MAX_TOKENS, pixels, SIZE, STOP, SURE_P, withMangaOcr, type Backend, type MangaStatus } from "../src/manga-ocr";
import { asFetch } from "./fetch-mock";

const crop = (w: number, h: number, v: (x: number, y: number) => number) => {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set([v(x, y), v(x, y), v(x, y), 255], (y * w + x) * 4);
  return { data, width: w, height: h };
};

test("input: 3×224² in [-1, 1], white paper 1, ink -1, a left-black/right-white crop keeps its sides", () => {
  const white = pixels(crop(40, 300, () => 255)), black = pixels(crop(40, 300, () => 0));
  expect(white.length).toBe(3 * SIZE * SIZE);
  expect(new Set(white)).toEqual(new Set([1]));
  expect(new Set(black)).toEqual(new Set([-1]));
  const half = pixels(crop(60, 90, (x) => (x < 30 ? 0 : 255)));
  expect(half[100 * SIZE + 5]).toBe(-1);
  expect(half[100 * SIZE + 218]).toBe(1);
  expect(half[SIZE * SIZE + 100 * SIZE + 5]).toBe(-1); // the gray channel is repeated
  const mid = half[100 * SIZE + SIZE / 2]!;
  expect(mid).toBeGreaterThan(-1); // the boundary is smooth, not a step
  expect(mid).toBeLessThan(1);
});

// logits that put (almost) all mass on `id`, `p` being its probability over a vocabulary of 8
const logits = (id: number, p = 0.99) => Float32Array.from({ length: 8 }, (_, c) => (c === id ? Math.log((p * 7) / (1 - p)) : 0));
test("greedy decode: start 2, stop 3, ids ≤ 4 and ## dropped, weakest emitted token is minP, stop token is not counted", async () => {
  const vocab = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]", "あ", "##い", "う"];
  const script = [5, 6, 7];
  const seen: number[][] = [];
  const r = await greedy(async (ids) => { seen.push([...ids]); return ids.length > script.length ? logits(STOP, 0.2) : logits(script[ids.length - 1]!, ids.length === 2 ? 0.6 : 0.95); }, vocab);
  expect(r.text).toBe("あいう");
  expect(r.minP).toBeCloseTo(0.6, 2);
  expect(seen[0]).toEqual([2]);
  expect(seen.at(-1)).toEqual([2, 5, 6, 7]);
});
test("greedy decode stops at the token limit when the model never stops", async () => {
  let calls = 0;
  const r = await greedy(async () => { calls++; return logits(5); }, ["", "", "", "", "", "あ", "", ""]);
  expect(calls).toBe(MAX_TOKENS);
  expect(r.text).toBe("あ".repeat(MAX_TOKENS));
});

const img = () => ({ data: new Uint8ClampedArray(16), width: 2, height: 2 });
const backend = (log: string[], read: (n: number) => Promise<{ text: string; minP: number }> = async () => ({ text: "字", minP: 1 })): Backend => {
  let n = 0;
  return { read: () => read(n++), close: () => { log.push("close"); } };
};
test("escalator: nothing opens until the first read, the backend is reused, released after idle and reopened on demand", async () => {
  const log: string[] = [];
  const read = escalator(async () => { log.push("open"); return backend(log); }, undefined, { idleMs: 40, readMs: 1000, retryMs: 0 });
  expect(log).toEqual([]);
  expect(await read(img())).toBe("字");
  expect(await read(img())).toBe("字");
  expect(log).toEqual(["open"]);
  await Bun.sleep(100);
  expect(log).toEqual(["open", "close"]);
  expect(await read(img())).toBe("字");
  expect(log).toEqual(["open", "close", "open"]);
  await Bun.sleep(100);
});
test("escalator: reads run one at a time", async () => {
  let live = 0, peak = 0;
  const read = escalator(async () => backend([], async () => { peak = Math.max(peak, ++live); await Bun.sleep(10); live--; return { text: "字", minP: 1 }; }), undefined, { idleMs: 20, readMs: 1000, retryMs: 0 });
  await Promise.all([read(img()), read(img()), read(img())]);
  expect(peak).toBe(1);
  await Bun.sleep(60);
});
test("escalator: a failing open, a slow read or an empty text give undefined (PP-OCR's reading stays); failures close the backend and pause for retryMs", async () => {
  const msgs: string[] = [];
  const bad = escalator(async () => { throw new Error("not downloaded"); }, (m) => msgs.push(m), { idleMs: 20, readMs: 1000, retryMs: 0 });
  expect(await bad(img())).toBeUndefined();
  expect(msgs[0]).toContain("not downloaded");

  const log: string[] = [];
  const slow = escalator(async () => backend(log, () => new Promise(() => {})), undefined, { idleMs: 1000, readMs: 20, retryMs: 10_000 });
  expect(await slow(img())).toBeUndefined();
  expect(log).toEqual(["close"]);
  expect(await slow(img())).toBeUndefined(); // inside the pause: not even opened
  expect(log).toEqual(["close"]);

  const empty = escalator(async () => backend([], async () => ({ text: "", minP: 1 })), undefined, { idleMs: 20, readMs: 1000, retryMs: 0 });
  expect(await empty(img())).toBeUndefined();
  await Bun.sleep(60);
});

test("withMangaOcr re-reads only weak Japanese results (also behind the auto probe's language line) and copies the crop first", async () => {
  const reads: number[] = [];
  const read = async (i: { data: Uint8ClampedArray | Uint8Array }) => { reads.push(i.data.length); return "新"; };
  const base = (weak: boolean) => async (i: { data: Uint8ClampedArray | Uint8Array }, lang: string) => {
    i.data.fill(0); // the real ocr transfers the pixels away
    return { text: lang === "auto" ? "japanese\n旧\n旧" : "旧", ruby: [], ...(weak ? { weak: true as const } : {}) };
  };
  const i = img();
  i.data.fill(7);
  expect((await withMangaOcr(base(true), read)(i, "japanese")).text).toBe("新");
  expect(reads).toEqual([16]);
  const auto = await withMangaOcr(base(true), read)(img(), "auto");
  expect(auto.text).toBe("japanese\n新");
  expect(auto.weak).toBeUndefined();
  expect((await withMangaOcr(base(false), read)(img(), "japanese")).text).toBe("旧");
  expect((await withMangaOcr(base(true), read)(img(), "korean")).text).toBe("旧");
  expect(reads.length).toBe(2);
  expect((await withMangaOcr(base(true), async () => undefined)(img(), "japanese")).text).toBe("旧"); // read failed: PP-OCR's text stays
});

test("withMangaOcr: a text manga-ocr is sure of is no scribble, a read it fails or doubts keeps PP-OCR's garbled flag", async () => {
  const base = async () => ({ text: "旧", ruby: [], weak: true as const, garbled: true as const });
  expect(await withMangaOcr(base, async () => "新")(img(), "japanese")).toEqual({ text: "新", ruby: [] });
  expect(await withMangaOcr(base, async () => undefined)(img(), "japanese")).toEqual({ text: "旧", ruby: [], garbled: true });
  // a scribble (garbled, or faint: see ocr.ts) is re-read only for a reading manga-ocr is sure of (SURE_P); a plain weak crop takes any reading
  const asked: number[] = [];
  const ask = async (_: unknown, minP = 0) => { asked.push(minP); return "新"; };
  await withMangaOcr(base, ask)(img(), "japanese");
  await withMangaOcr(async () => ({ text: "旧", ruby: [], weak: true as const, faint: true as const }), ask)(img(), "japanese");
  await withMangaOcr(async () => ({ text: "旧", ruby: [], weak: true as const }), ask)(img(), "japanese");
  expect(asked).toEqual([SURE_P, SURE_P, 0]);
  expect(await withMangaOcr(async () => ({ text: "旧", ruby: [], weak: true as const, faint: true as const }), async () => undefined)(img(), "japanese")).toEqual({ text: "旧", ruby: [], faint: true });
});

// --- the shared download: verified once, then served from the store
const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
const mapStore = (): Store & { map: Map<string, Uint8Array> } => {
  const map = new Map<string, Uint8Array>();
  return { map, has: async (k) => map.has(k), get: async (k) => map.get(k), put: async (k, b) => { map.set(k, b); } };
};
test("cachedModel: downloads with progress, checks size and sha256, stores, then never fetches again", async () => {
  const body = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);
  const file: ModelFile = { name: "t", url: "https://models.test/t.bin", size: 1000, sha256: sha(body) };
  const real = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = asFetch(async () => { fetches++; return new Response(new ReadableStream({ start(c) { c.enqueue(body.slice(0, 400)); c.enqueue(body.slice(400)); c.close(); } })); });
  try {
    const store = mapStore(), progress: number[] = [];
    expect(await cachedModel(file, (n) => progress.push(n), store)).toEqual(body);
    expect(progress).toEqual([400, 1000]);
    expect(store.map.size).toBe(1);
    expect(await cachedModel(file, undefined, store)).toEqual(body);
    expect(fetches).toBe(1);

    const tampered = mapStore();
    await expect(cachedModel({ ...file, sha256: "0".repeat(64) }, undefined, tampered)).rejects.toThrow(/sha256/);
    expect(tampered.map.size).toBe(0);
    await expect(cachedModel({ ...file, size: 999 }, undefined, tampered)).rejects.toThrow(/larger than/);
    await expect(cachedModel({ ...file, size: 1001 }, undefined, tampered)).rejects.toThrow(/expected 1001/);
    expect(tampered.map.size).toBe(0);

    globalThis.fetch = asFetch(async () => new Response("no", { status: 503 }));
    await expect(cachedModel({ ...file, name: "u" }, undefined, mapStore())).rejects.toThrow(/HTTP 503/);
  } finally { globalThis.fetch = real; }
});

test("downloadManga: a failed download stores nothing and reports no ready; the next start downloads again, and a stored model needs no fetch", async () => {
  const bodies = [Uint8Array.from([1, 2, 3]), Uint8Array.from([4, 5, 6, 7])];
  const files: ModelFile[] = bodies.map((b, i) => ({ name: `f${i}`, url: `https://models.test/f${i}`, size: b.length, sha256: sha(b) }));
  const real = globalThis.fetch;
  let fetches = 0, broken = true;
  globalThis.fetch = (async (u: string) => { fetches++; const i = Number(String(u).slice(-1)); return new Response(broken && i === 1 ? new Uint8Array(4).fill(9) : bodies[i]); }) as typeof fetch;
  try {
    const store = mapStore(), seen: MangaStatus[] = [];
    await expect(downloadManga((s) => seen.push(s), store, files)).rejects.toThrow(/sha256/); // the second file fails its hash
    expect(seen.some((s) => s.state === "ready")).toBe(false);
    expect(seen.at(-1)?.state).toBe("downloading"); // progress was reported, then the hash check failed
    expect(store.map.size).toBe(1); // only the verified file is kept

    broken = false; // the next background start
    const done: MangaStatus[] = [];
    await downloadManga((s) => done.push(s), store, files);
    expect(done.at(-1)).toEqual({ state: "ready" });
    expect(store.map.size).toBe(2);
    expect(fetches).toBe(3); // the stored first file was not fetched again
  } finally { globalThis.fetch = real; }
});

test("withMangaOcr through the real escalator: a scribble or faint crop keeps PP-OCR's flag unless manga-ocr's weakest token is at least 0.4; a plain weak crop takes any reading", async () => {
  const open = (minP: number) => escalator(async () => backend([], async () => ({ text: "新", minP })), undefined, { idleMs: 1000, readMs: 1000, retryMs: 0 });
  const pp = (extra: object) => async (_i: unknown, lang: string) => ({ text: lang === "auto" ? "japanese\n旧" : "旧", ruby: [], ...extra }) as never;
  const garbled = { weak: true as const, garbled: true as const }, faint = { weak: true as const, faint: true as const }, plain = { weak: true as const };
  // the cut-off is pinned as a number, not read from SURE_P: moving the constant must show here and in PLAN.md's cut-off table
  for (const [flag, extra] of [["garbled", garbled], ["faint", faint]] as const) {
    expect((await withMangaOcr(pp(extra), open(0.4))(img(), "japanese")).text, flag).toBe("新");
    expect((await withMangaOcr(pp(extra), open(0.4))(img(), "auto")).text, flag).toBe("japanese\n新");
    expect(await withMangaOcr(pp(extra), open(0.39))(img(), "japanese"), flag).toEqual({ text: "旧", ruby: [], [flag]: true });
    expect(await withMangaOcr(pp(extra), open(0.39))(img(), "auto"), flag).toEqual({ text: "japanese\n旧", ruby: [], [flag]: true });
  }
  expect((await withMangaOcr(pp(plain), open(0.1))(img(), "japanese")).text).toBe("新");
  expect((await withMangaOcr(pp({}), open(0.9))(img(), "japanese")).text).toBe("旧"); // not weak: never re-read
  expect((await withMangaOcr(pp(plain), open(0.9))(img(), "korean")).text).toBe("旧");
  const broken = escalator(async () => { throw new Error("no model"); }, undefined, { idleMs: 1000, readMs: 1000, retryMs: 0 });
  expect((await withMangaOcr(pp(plain), broken)(img(), "japanese")).text).toBe("旧"); // a model not stored yet: PP-OCR's reading stays
});
