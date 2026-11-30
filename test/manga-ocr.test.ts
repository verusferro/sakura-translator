import { expect, test } from "bun:test";
import { cachedModel, type ModelFile, type Store } from "../src/models";
import { escalator, greedy, MANGA_DOUBT, MAX_TOKENS, pixels, restoreDigits, RUBY_PAD, SIZE, STOP, SURE_P, WINDOW_ASPECT, WINDOW_WIDTHS, windows, withMangaOcr } from "../src/manga-ocr";
import { createPool, type PoolHost } from "../src/pool";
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

// --- the worker's life through the real pool (pool.ts) over fake workers on the real clock: `answer` is what a worker does with a job
type Fake = { posted: { id?: number; img?: unknown }[]; terminated: boolean; onmessage?: (e: { data: unknown }) => void; onerror?: (e: { message: string }) => void };
const rig = (answer: (w: Fake, id: number) => void, t: { idleMs?: number; deadlineMs?: number; retryMs?: number } = {}, log?: (m: string) => void) => {
  const made: Fake[] = [];
  const host: PoolHost = {
    worker: () => {
      const w = { posted: [], terminated: false, postMessage(m: { id?: number }) { this.posted.push(m); if (m.id !== undefined) queueMicrotask(() => answer(w, m.id!)); }, terminate() { this.terminated = true; } } as Fake & { postMessage(m: unknown): void; terminate(): void };
      made.push(w);
      return w as unknown as Worker;
    },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  const pool = createPool(host, "m.js", "m.onnx", 1, async () => ({}), 0, t.idleMs ?? 60_000, t.deadlineMs ?? 1000);
  return { made, pool, read: escalator(pool, log, t.retryMs ?? 0) };
};
const says = (text: string, minP = 1) => (w: Fake, id: number) => w.onmessage!({ data: { id, text, minP } });

test("escalator: no worker opens until the first read; one worker is reused, closed after the idle time and reopened on demand", async () => {
  const { made, read } = rig(says("字"), { idleMs: 40 });
  await Bun.sleep(5);
  expect(made.length).toBe(0);
  expect((await read(img()))?.text).toBe("字");
  expect((await read(img()))?.text).toBe("字");
  expect(made.length).toBe(1);
  expect(made[0]!.terminated).toBe(false);
  await Bun.sleep(100);
  expect(made[0]!.terminated).toBe(true);
  expect((await read(img()))?.text).toBe("字");
  expect(made.length).toBe(2);
  await Bun.sleep(100);
  expect(made[1]!.terminated).toBe(true);
});
test("escalator: reads run one at a time", async () => {
  let live = 0, peak = 0;
  const { read, pool } = rig((w, id) => { peak = Math.max(peak, ++live); setTimeout(() => { live--; says("字")(w, id); }, 10); });
  await Promise.all([read(img()), read(img()), read(img())]);
  expect(peak).toBe(1);
  pool.stop();
});
test("escalator: a hung read gives undefined after the deadline, kills the worker, and the next read runs on a fresh one", async () => {
  let hang = true;
  const { made, read } = rig((w, id) => { if (!hang) says("字")(w, id); }, { deadlineMs: 30 });
  expect(await read(img())).toBeUndefined();
  expect(made.length).toBe(1);
  expect(made[0]!.terminated).toBe(true);
  hang = false;
  expect((await read(img()))?.text).toBe("字");
  expect(made.length).toBe(2);
  expect(made[1]!.terminated).toBe(false);
  await Bun.sleep(60); // answered inside its deadline: left alone
  expect(made[1]!.terminated).toBe(false);
});
test("escalator: a worker that crashes fails its pending read, and the next read opens a new worker instead of reusing the dead one", async () => {
  let crash = true;
  const msgs: string[] = [];
  const { made, read } = rig((w, id) => { if (crash) w.onerror!({ message: "out of memory" }); else says("字")(w, id); }, {}, (m) => msgs.push(m));
  expect(await read(img())).toBeUndefined();
  expect(msgs[0]).toContain("out of memory");
  crash = false;
  expect((await read(img()))?.text).toBe("字");
  expect(made.length).toBe(2);
  expect(made[0]!.terminated).toBe(true);
});
test("escalator: a worker whose boot failed (every job answers its error) is replaced, not kept until the idle time", async () => {
  let broken = true;
  const msgs: string[] = [];
  const { made, read } = rig((w, id) => (broken ? w.onmessage!({ data: { id, error: "bad model" } }) : says("字")(w, id)), {}, (m) => msgs.push(m));
  expect(await read(img())).toBeUndefined();
  expect(msgs[0]).toContain("bad model");
  broken = false;
  expect((await read(img()))?.text).toBe("字");
  expect(made.length).toBe(2);
});
test("escalator: a failure pauses escalation for retryMs: no worker is opened meanwhile, the first read after it tries again", async () => {
  let broken = true;
  const { made, read } = rig((w, id) => (broken ? w.onmessage!({ data: { id, error: "bad" } }) : says("字")(w, id)), { retryMs: 80 });
  expect(await read(img())).toBeUndefined();
  broken = false;
  expect(await read(img())).toBeUndefined(); // inside the pause, though the worker would answer now
  expect(made.length).toBe(1);
  await Bun.sleep(90);
  expect((await read(img()))?.text).toBe("字");
  expect(made.length).toBe(2);
});
test("escalator: a model that will not load, or an empty text, give undefined (PP-OCR's reading stays)", async () => {
  const msgs: string[] = [];
  const bad = escalator({ run: async () => { throw new Error("not downloaded"); }, stop() {} }, (m) => msgs.push(m), 0);
  expect(await bad(img())).toBeUndefined();
  expect(msgs[0]).toContain("not downloaded");
  const { read, pool } = rig(says(""));
  expect(await read(img())).toBeUndefined();
  pool.stop();
});

test("withMangaOcr re-reads only weak Japanese results (also behind the auto probe's language line) and copies the crop first", async () => {
  const reads: number[] = [];
  const read = async (i: { data: Uint8ClampedArray | Uint8Array }) => { reads.push(i.data.length); return { text: "新", minP: 1 }; };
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
  const says = (minP: number) => async () => ({ text: "新", minP });
  expect(await withMangaOcr(base, says(1))(img(), "japanese")).toEqual({ text: "新", ruby: [] });
  expect(await withMangaOcr(base, async () => undefined)(img(), "japanese")).toEqual({ text: "旧", ruby: [], garbled: true });
  // a scribble (garbled, or faint: see ocr.ts) is re-read only for a reading manga-ocr is sure of (SURE_P)
  const faint = async () => ({ text: "旧", ruby: [], weak: true as const, faint: true as const }), plain = async () => ({ text: "旧", ruby: [], weak: true as const });
  for (const [name, pp, flag] of [["garbled", base, { garbled: true }], ["faint", faint, { faint: true }]] as const) {
    expect((await withMangaOcr(pp, says(SURE_P))(img(), "japanese")).text, name).toBe("新");
    expect(await withMangaOcr(pp, says(SURE_P - 0.01))(img(), "japanese"), name).toEqual({ text: "旧", ruby: [], ...flag });
  }
  // a plain weak crop takes a reading from MANGA_DOUBT up (a fluent phrase at 0.02 for a three-column crop of mixed lettering was no reading)
  expect((await withMangaOcr(plain, says(MANGA_DOUBT - 0.01))(img(), "japanese")).text).toBe("旧");
  expect((await withMangaOcr(plain, says(MANGA_DOUBT))(img(), "japanese")).text).toBe("新");
  expect(await withMangaOcr(faint, async () => undefined)(img(), "japanese")).toEqual({ text: "旧", ruby: [], faint: true });
});

test("withMangaOcr: a reading with no letter (a dot run for a shout it cannot read) replaces PP-OCR's only from SURE_P up, whatever the crop's flags", async () => {
  const pp = async () => ({ text: "ウッ", ruby: [], weak: true as const, short: true as const });
  const says = (text: string, minP: number) => async () => ({ text, minP });
  expect(await withMangaOcr(pp, says("......", MANGA_DOUBT + 0.15))(img(), "japanese")).toEqual({ text: "ウッ", ruby: [] }); // 0.25: over MANGA_DOUBT, under SURE_P
  expect((await withMangaOcr(pp, says("......", SURE_P))(img(), "japanese")).text).toBe("......"); // an ellipsis it is sure of stands
  expect((await withMangaOcr(pp, says("1800", MANGA_DOUBT + 0.15))(img(), "japanese")).text).toBe("1800"); // digits are a reading
  expect((await withMangaOcr(pp, says("あ......", MANGA_DOUBT + 0.15))(img(), "japanese")).text).toBe("あ......");
});

test("withMangaOcr writes a furigana column PP-OCR left unread after its kanji: once in the text, kana only, surely read; the reader gets the column's own pixels", async () => {
  const W = 40, data = new Uint8ClampedArray(W * 40 * 4);
  for (let p = 0; p < W * 40; p++) data.set([p % W, Math.floor(p / W), 0, 255], p * 4); // every pixel tells where it is
  const crop = () => ({ data: data.slice(), width: W, height: 40 });
  const ruby = [{ x1: 10, y1: 5, x2: 16, y2: 25, base: "東国" }, { x1: 11, y1: 5, x2: 17, y2: 25, base: "東国" }, { x1: 30, y1: 5, x2: 36, y2: 25, base: "国" }];
  const base = (text: string, weak = false) => async () => ({ text, ruby, ...(weak ? { weak: true as const } : {}) });
  const seen: { w: number; h: number; first: number[] }[] = [];
  const reader = (text: string, minP = 0.9) => async (i: { data: Uint8ClampedArray | Uint8Array; width: number; height: number }) => { seen.push({ w: i.width, h: i.height, first: [...i.data.subarray(0, 2)] }); return { text, minP }; };
  // 東国 stands once (written after it) and is read once though two boxes carry it; 国 is a single kanji (RUBY_BASE_MIN): not read. The crop is the box and RUBY_PAD px round it
  const out = await withMangaOcr(base("japanese\n東国にて"), reader("オスタニア"))(crop(), "auto");
  expect(out.text).toBe("japanese\n東国(オスタニア)にて");
  expect(seen).toEqual([{ w: 6 + 2 * RUBY_PAD, h: 20 + 2 * RUBY_PAD, first: [10 - RUBY_PAD, 5 - RUBY_PAD] }]);
  // a reading that is not kana, or not sure, or a base that is not in the text: the text stays
  expect((await withMangaOcr(base("東国にて"), reader("Ostania"))(crop(), "japanese")).text).toBe("東国にて");
  expect((await withMangaOcr(base("東国にて"), reader("オスタニア", SURE_P - 0.01))(crop(), "japanese")).text).toBe("東国にて");
  expect((await withMangaOcr(base("北にて"), reader("オスタニア"))(crop(), "japanese")).text).toBe("北にて");
  // one column of furigana is one script: a reading mixing hiragana and katakana (ヒこし for じこし) is a misread, no hint is better than a wrong one
  expect((await withMangaOcr(base("東国にて"), reader("ヒこし"))(crop(), "japanese")).text).toBe("東国にて");
  // the weak re-read's text takes the reading too, and the ruby boxes stay as they were
  const weak = await withMangaOcr(base("旧", true), async (i) => ({ text: i.width === W ? "東国で" : "オスタニア", minP: 1 }))(crop(), "japanese");
  expect(weak.text).toBe("東国(オスタニア)で");
  expect(weak.ruby).toEqual(ruby);
});

// ja-fix p22's jagged balloon of drawn strokes: PP-OCR read two unsure letters "正く", manga-ocr "じゃ、" at 0.072, which a plain weak crop took and the translator lettered as 'Well then,'
test("withMangaOcr: a short weak crop whose manga-ocr reading it doubts itself is scribble; a longer one, a failed read, or a doubt above MANGA_DOUBT is not", async () => {
  const says = (minP: number) => async () => ({ text: "新", minP });
  const short = async () => ({ text: "旧", ruby: [], weak: true as const, short: true as const }), long = async () => ({ text: "旧旧旧旧", ruby: [], weak: true as const });
  // the cut-off is pinned as a number, not read from MANGA_DOUBT: moving the constant must show here and in PLAN.md's cut-off table
  expect(MANGA_DOUBT).toBe(0.1);
  expect(await withMangaOcr(short, says(0.099))(img(), "japanese")).toEqual({ text: "旧", ruby: [], garbled: true });
  expect(await withMangaOcr(short, says(0.099))(img(), "auto")).toEqual({ text: "旧", ruby: [], garbled: true });
  expect(await withMangaOcr(short, says(0.1))(img(), "japanese")).toEqual({ text: "新", ruby: [] });
  // PP-OCR's longer reading is no scribble evidence (not garbled), but a reading under the doubt replaces nothing either: PP-OCR's stands as read
  expect(await withMangaOcr(long, says(0.099))(img(), "japanese")).toEqual({ text: "旧旧旧旧", ruby: [] });
  expect(await withMangaOcr(long, says(0.1))(img(), "japanese")).toEqual({ text: "新", ruby: [] });
  expect(await withMangaOcr(short, async () => undefined)(img(), "japanese")).toEqual({ text: "旧", ruby: [] }); // a failed read is no doubt
  const faintShort = async () => ({ text: "旧", ruby: [], weak: true as const, short: true as const, faint: true as const });
  expect(await withMangaOcr(faintShort, says(0.05))(img(), "japanese")).toEqual({ text: "旧", ruby: [], garbled: true }); // one flag: garbled, not both
  expect(await withMangaOcr(faintShort, says(0.2))(img(), "japanese")).toEqual({ text: "旧", ruby: [], faint: true });
});

// ja-fix p10's bubble: three tight columns read as rows by PP-OCR ("すち頭|a"), manga-ocr reads 頭の中それだけにするの...♥. A rows reading is re-read, but replaced only by a reading manga-ocr is sure of
test("withMangaOcr: a rows reading takes manga-ocr's reading only at SURE_P, a failed read keeps it, the flags are not passed on", async () => {
  const rows = async () => ({ text: "すち頭\na", ruby: [], weak: true as const, rows: true as const });
  const says = (minP: number) => async () => ({ text: "頭の中それだけにする", minP });
  expect(await withMangaOcr(rows, says(SURE_P))(img(), "japanese")).toEqual({ text: "頭の中それだけにする", ruby: [] });
  const auto = async () => ({ text: "japanese\nすち頭\na", ruby: [], weak: true as const, rows: true as const });
  expect(await withMangaOcr(auto, says(SURE_P))(img(), "auto")).toEqual({ text: "japanese\n頭の中それだけにする", ruby: [] });
  expect(await withMangaOcr(rows, says(SURE_P - 0.01))(img(), "japanese")).toEqual({ text: "すち頭\na", ruby: [] }); // unsure: PP-OCR's reading stands, as read
  expect(await withMangaOcr(rows, async () => undefined)(img(), "japanese")).toEqual({ text: "すち頭\na", ruby: [] });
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

test("withMangaOcr through the real escalator: a scribble or faint crop keeps PP-OCR's flag unless manga-ocr's weakest token is at least 0.4; a plain weak crop takes any reading", async () => {
  const open = (minP: number) => escalator({ run: async () => ({ text: "新", minP }) as never, stop() {} });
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
  const broken = escalator({ run: async () => { throw new Error("no model"); }, stop() {} }, undefined, 0);
  expect((await withMangaOcr(pp(plain), broken)(img(), "japanese")).text).toBe("旧"); // a model not stored yet: PP-OCR's reading stays
});

// Chainsaw Man p5: "1800" set sideways in one cell of a column; PP-OCR read it, manga-ocr (which replaces the weak reading) gave "100円" and the translator lettered "100 yen".
test("a digit run manga-ocr shortened is PP-OCR's run again, any other difference is manga-ocr's", async () => {
  expect(restoreDigits("もう残り\n1800円に\nなっちゃった", "もう残り100円になっちゃった")).toBe("もう残り1800円になっちゃった");
  expect(restoreDigits("1０００年も", "1000年も")).toBe("1000年も"); // the same digits: not a dropped one
  expect(restoreDigits("1800円", "1900円")).toBe("1900円"); // not a part of it
  expect(restoreDigits("5万Fと3人", "5万Fと30人")).toBe("5万Fと30人"); // longer than PP-OCR's
  expect(restoreDigits("12円", "円")).toBe("円"); // no run to restore into
  expect(restoreDigits("1800円と5人", "100円と5人")).toBe("1800円と5人");
  expect(restoreDigits("1800円", "100円と5人")).toBe("100円と5人"); // another number of runs
  const weak = async (lang: string) => ({ text: lang === "auto" ? "japanese\nもう残り\n1800円に" : "もう残り\n1800円に", ruby: [], weak: true as const });
  const says = async () => ({ text: "もう残り100円に", minP: 0.65 });
  expect((await withMangaOcr(async (_i, l) => weak(l), says)(img(), "japanese")).text).toBe("もう残り1800円に");
  expect((await withMangaOcr(async (_i, l) => weak(l), says)(img(), "auto")).text).toBe("japanese\nもう残り1800円に");
  // the same in a crop long enough to be read in windows (`windows`): the accepted windows' reading gets PP-OCR's digits back too
  const long = { data: new Uint8ClampedArray(10 * 200 * 4).fill(255), width: 10, height: 200 };
  let first = true;
  const window = async () => { const text = first ? "もう残り100円に" : ""; first = false; return { text, minP: 0.65 }; };
  expect((await withMangaOcr(async (_i, l) => weak(l), window)(long, "japanese")).text).toBe("もう残り1800円に");
  // a window with lettering that was refused: PP-OCR's number may be that window's (a 2025年 header), so the taken window keeps its own digits
  let n = 0;
  const refused = async () => ({ text: n++ === 0 ? "もう残り" : n === 2 ? "100円に" : "", minP: n === 1 ? 0.2 : 0.65 });
  expect((await withMangaOcr(async (_i, l) => weak(l), refused)(long, "japanese")).text).toBe("100円に");
});

// A windowed reading's erase is what its taken windows hold: a furigana box PP-OCR found in a refused window is no annotation of that reading.
test("the ruby boxes of refused windows are not part of a windowed reading", async () => {
  const long = { data: new Uint8ClampedArray(10 * 200 * 4).fill(255), width: 10, height: 200 };
  const ruby = [{ x1: 0, y1: 5, x2: 4, y2: 20 }, { x1: 0, y1: 188, x2: 4, y2: 196 }];
  let n = 0;
  const lastSure = async () => { n++; return { text: n === windows(long).length ? "そもそも" : "", minP: 0.65 }; };
  const r = await withMangaOcr(async () => ({ text: "そもそも", ruby, weak: true as const }), lastSure)(long, "japanese");
  expect(r.span![0]).toBeGreaterThan(20);
  expect(r.ruby).toEqual([ruby[1]!]);
});

// A crop WINDOW_ASPECT times longer than wide is squashed by manga-ocr into 224 x 224 and it writes a fluent line it invents (chainsaw-man p34's margin ad, 12:1: 今回の記事では、): it is read in windows of WINDOW_WIDTHS widths cut at blank rows,
// and the windows manga-ocr is sure of are kept, the others dropped.
const bars = (w: number, h: number, ink: (y: number) => boolean) => {
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 0; y < h; y++) if (ink(y)) for (let x = 0; x < w; x++) data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3);
  return { data, width: w, height: h };
};
test("windows: a crop under WINDOW_ASPECT is read whole, a longer one is cut at the blank rows nearest each window's end", () => {
  const W = 10, ink = (y: number) => y % 40 < 30; // 30 rows of ink, 10 blank: blank rows at 30-39, 70-79, ...
  expect(windows(bars(W, W * WINDOW_ASPECT - 1, ink))).toEqual([]);
  const ws = windows(bars(W, 200, ink));
  expect(ws.length).toBeGreaterThan(1);
  expect(ws.reduce((n, w) => n + w.height, 0)).toBe(200); // the windows tile the crop
  for (const w of ws.slice(0, -1)) { expect(w.width).toBe(W); expect(w.height).toBeGreaterThanOrEqual(WINDOW_WIDTHS * W - 6); expect(w.height).toBeLessThanOrEqual(WINDOW_WIDTHS * W + 6); }
  const wide = windows({ data: new Uint8ClampedArray(200 * W * 4).fill(255), width: 200, height: W }); // a wide crop is cut across
  expect(wide.length).toBeGreaterThan(1);
  expect(wide.every((w) => w.height === W)).toBe(true);
  expect(wide.reduce((n, w) => n + w.width, 0)).toBe(200);
  // a nominal end that is already blank stays the cut: the nearest of equally blank rows, not the first in reach (an all-blank 200-row crop is cut every 30 rows)
  expect(windows(bars(W, 200, () => false)).map((w) => w.height)).toEqual([30, 30, 30, 30, 30, 30, 20]);
});
test("withMangaOcr: a very long weak crop is read in windows, the sure windows are kept and the unsure ones dropped", async () => {
  const crop = () => bars(10, 200, () => false);
  const pp = async () => ({ text: "旧", ruby: [], weak: true as const });
  let n = 0;
  const read = async (i: { height: number }) => ({ text: `窓${n++}`, minP: i.height === crop().height ? 1 : n % 2 ? SURE_P : SURE_P - 0.01 }); // windows alternate: sure, unsure, sure…
  const out = await withMangaOcr(pp, read)(crop(), "japanese");
  expect(out.text.split("\n").length).toBeGreaterThan(0);
  expect(out.text).not.toBe("旧");
  expect(out.text.split("\n").length).toBeLessThan(n); // some windows were dropped
  expect((await withMangaOcr(pp, async () => ({ text: "窓", minP: SURE_P - 0.01 })) (crop(), "japanese")).text).toBe("旧"); // no window is sure: PP-OCR's reading stands
  expect((await withMangaOcr(pp, async () => ({ text: "新", minP: MANGA_DOUBT }))(bars(10, 79, () => false), "japanese")).text).toBe("新"); // under the aspect: one read, MANGA_DOUBT is enough
});
test("withMangaOcr: a crop read in windows reports the span from its first sure window to its last", async () => {
  const pp = async () => ({ text: "旧", ruby: [], weak: true as const });
  const sure = (which: number[]) => { let k = 0; return async () => ({ text: `窓${k}`, minP: which.includes(k++) ? SURE_P : 0 }); };
  // the all-blank 200-row crop is cut at [30, 30, 30, 30, 30, 30, 20]: windows 2 and 4 sure -> rows 60 to 150
  expect((await withMangaOcr(pp, sure([2, 4]))(bars(10, 200, () => false), "japanese")).span).toEqual([60, 150]);
  expect((await withMangaOcr(pp, sure([6]))(bars(10, 200, () => false), "japanese")).span).toEqual([180, 200]);
  // a wide crop is cut across: the span is along x
  expect((await withMangaOcr(pp, sure([1]))({ data: new Uint8ClampedArray(200 * 10 * 4).fill(255), width: 200, height: 10 }, "japanese")).span).toEqual([30, 60]);
  // a crop under the aspect is read whole: no span
  expect((await withMangaOcr(pp, async () => ({ text: "新", minP: 1 }))(bars(10, 79, () => false), "japanese")).span).toBeUndefined();
});
