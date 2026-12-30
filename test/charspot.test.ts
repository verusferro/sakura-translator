import { expect, test } from "bun:test";
import { blankCut, charInput, CHAR_P, foreignHan, glyphs, kanaPoor, layout, lined, LONE_P, reader, restoreDigits, SURE_MEAN, withCharspot, type Char, type Reading, tiltOf } from "../src/charspot";
import { furigana, rubySheet } from "../src/furigana";
import { createPool, type PoolHost } from "../src/pool";
import type { Img } from "../src/pipeline";
import type { OcrResult } from "../src/ocr";

const img = () => ({ data: new Uint8ClampedArray(16), width: 2, height: 2 });
/** `text` as one vertical column of 10 px characters, each scored `p`. */
const glyph = (text: string, p = 0.9): Char[] => [...text].map((c, i) => ({ c, p, x1: 0, x2: 10, y1: i * 10, y2: i * 10 + 10 }));
const textOf = (r?: Reading) => r?.chars.map((c) => c.c).join("");

test("a small-lettered block is cut through plain paper only: the widest stripe of its middle half, none where ink crosses every line", () => {
  const w = 40, h = 80, page = (ink: (x: number, y: number) => boolean) => {
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink(x, y)) data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3);
    return { data, width: w, height: h };
  };
  // rows of text (a checker, so no column is plain) with a 2 px leading and one paragraph gap (rows 44-51)
  const rows = page((x, y) => (x + y) % 2 === 0 && y % 12 < 10 && !(y >= 44 && y < 52));
  expect(blankCut(rows, false)).toBe(48);
  expect(blankCut(rows, true)).toBe(0);
  expect(blankCut(page((x) => x === 7), false)).toBe(0); // a frame line crosses every row
});

test("tilt: letters along a turned column say its angle; staggered upright columns, marks and uneven lettering do not", () => {
  const at = (c: string, x: number, y: number) => ({ c, p: 1, x1: x - 10, y1: y - 10, x2: x + 10, y2: y + 10 });
  const column = (text: string, x: number, y: number, a = 0) => [...text].map((c, i) => at(c, x - i * 24 * Math.sin(a), y + i * 24 * Math.cos(a)));
  expect(tiltOf(column("早くも任務に", 100, 20, -0.18))).toBeCloseTo(-0.18, 2);
  expect(tiltOf([...column("早くも任務に", 100, 20, 0.2), ...column("困難な壁", 71, 14, 0.2)])).toBeCloseTo(0.2, 2); // the second starts under the first one's end
  expect(tiltOf([...column("最期の", 100, 20), ...column("性行為", 70, 60), ...column("よらく", 40, 100)])).toBeUndefined();
  expect(tiltOf([at("呃", 100, 20), at("，", 108, 40), ...column("請問", 70, 20), ...column("你是", 40, 20)])).toBeUndefined();
  expect(tiltOf([at("ご", 100, 20), at("そ", 108, 44), at("り", 95, 68), at("ご", 106, 92)])).toBeUndefined();
});

// --- input and output of the model
test("input: at most 256 cells of 16 px, the shape kept, raw 0-255 channels, padded with the median border colour", () => {
  const w = 40, h = 300, data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set([x < 20 ? 0 : 200, 100, 50, 255], (y * w + x) * 4);
  const r = charInput({ data, width: w, height: h });
  expect([r.width % 16, r.height % 16]).toEqual([0, 0]);
  expect((r.width / 16) * (r.height / 16)).toBeLessThanOrEqual(256);
  expect(r.data.length).toBe(3 * r.width * r.height);
  expect(r.fx / r.fy).toBeCloseTo(1, 1); // one scale both ways: characters keep their shape
  const at = (c: number, x: number, y: number) => r.data[(c * r.height + y) * r.width + x];
  expect([at(0, 2, 50), at(0, Math.round(35 / r.fx), 50), at(1, 2, 50), at(2, 2, 50)]).toEqual([0, 200, 100, 50]);
  expect(at(1, r.width - 1, r.height - 1)).toBe(100); // the padding (or the crop's own last pixel) is the border's colour
});
test("ids: the vocabulary, the reject class (nothing), then the marks set in one cell; hearts are written as PP-OCR writes them", () => {
  expect(glyphs(JSON.stringify({ characters: ["あ", "♡", "♥"] }))).toEqual(["あ", "♥", "♥", "", "!!", "!?", "?!", "??", "!!!", "!!?", "!?!", "!??", "?!!", "?!?", "??!", "???"]);
});
test("a reading breaks its lines where the characters go on in another column or row", () => {
  const at = (c: string, x: number, y: number, s = 20): Char => ({ c, p: 1, x1: x, y1: y, x2: x + s, y2: y + s });
  // two columns, right to left; the small ッ and the 、 sit off the middle of their column
  expect(lined([at("行", 40, 0), at("ッ", 47, 22, 12), at("た", 40, 40), at("、", 52, 60, 8), at("よ", 10, 0), at("ね", 10, 22)])).toBe("行ッた、\nよね");
  expect(lined([at("あ", 0, 0), at("い", 22, 0), at("う", 44, 2), at("え", 0, 30), at("お", 22, 30)])).toBe("あいう\nえお"); // rows
  expect(lined([at("だ", 20, 0), at("3", 16, 24, 14), at("0", 30, 24, 14), at("万", 20, 44)])).toBe("だ30万"); // two digits in one cell of a column
  expect(lined([at("4", 30, 10, 16), at("5", 30, 34, 16), at("歳", 30, 52, 16)])).toBe("4 5歳"); // a written space between stacked digits
  expect(lined([at("4", 30, 10, 16), at("5", 30, 30.3, 16), at("歳", 30, 48, 16)])).toBe("45歳"); // widest ordinary gap (0.27)
  expect(lined([at("4", 30, 10, 16), at("5", 30, 27, 16), at("歳", 30, 44, 16)])).toBe("45歳"); // ordinary leading
  expect(lined([at("9", 0, 0, 16), at("2", 24, 0, 16), at("P", 40, 0, 16)])).toBe("92P"); // horizontal rows: a wide gap is no written space
  expect(lined([at("あ", 0, 0)])).toBe("あ");
});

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
  return { made, pool, read: reader(pool, log, t.retryMs ?? 0) };
};
const says = (text: string) => (w: Fake, id: number) => w.onmessage!({ data: { id, chars: glyph(text), ruby: [] } });

test("reader: no worker opens until the first read; one worker is reused, closed after the idle time and reopened on demand", async () => {
  const { made, read } = rig(says("字"), { idleMs: 40 });
  await Bun.sleep(5);
  expect(made.length).toBe(0);
  expect(textOf(await read(img()))).toBe("字");
  expect(textOf(await read(img()))).toBe("字");
  expect(made.length).toBe(1);
  expect(made[0]!.terminated).toBe(false);
  await Bun.sleep(100);
  expect(made[0]!.terminated).toBe(true);
  expect(textOf(await read(img()))).toBe("字");
  expect(made.length).toBe(2);
  await Bun.sleep(100);
  expect(made[1]!.terminated).toBe(true);
});
test("reader: a hung read gives undefined after the deadline, kills the worker, and the next read runs on a fresh one", async () => {
  let hang = true;
  const { made, read } = rig((w, id) => { if (!hang) says("字")(w, id); }, { deadlineMs: 30 });
  expect(await read(img())).toBeUndefined();
  expect(made.length).toBe(1);
  expect(made[0]!.terminated).toBe(true);
  hang = false;
  expect(textOf(await read(img()))).toBe("字");
  expect(made.length).toBe(2);
  expect(made[1]!.terminated).toBe(false);
  await Bun.sleep(60); // answered inside its deadline: left alone
  expect(made[1]!.terminated).toBe(false);
});
test("reader: a worker that crashes fails its pending read, and the next read opens a new worker instead of reusing the dead one", async () => {
  let crash = true;
  const msgs: string[] = [];
  const { made, read } = rig((w, id) => { if (crash) w.onerror!({ message: "out of memory" }); else says("字")(w, id); }, {}, (m) => msgs.push(m));
  expect(await read(img())).toBeUndefined();
  expect(msgs[0]).toContain("out of memory");
  crash = false;
  expect(textOf(await read(img()))).toBe("字");
  expect(made.length).toBe(2);
  expect(made[0]!.terminated).toBe(true);
});
test("reader: a worker whose boot failed (every job answers its error) is replaced, not kept until the idle time", async () => {
  let broken = true;
  const msgs: string[] = [];
  const { made, read } = rig((w, id) => (broken ? w.onmessage!({ data: { id, error: "bad model" } }) : says("字")(w, id)), {}, (m) => msgs.push(m));
  expect(await read(img())).toBeUndefined();
  expect(msgs[0]).toContain("bad model");
  broken = false;
  expect(textOf(await read(img()))).toBe("字");
  expect(made.length).toBe(2);
});
test("reader: a failure pauses the reads for retryMs: no worker is opened meanwhile, the first read after it tries again", async () => {
  let broken = true;
  const { made, read } = rig((w, id) => (broken ? w.onmessage!({ data: { id, error: "bad" } }) : says("字")(w, id)), { retryMs: 80 });
  expect(await read(img())).toBeUndefined();
  broken = false;
  expect(await read(img())).toBeUndefined(); // inside the pause, though the worker would answer now
  expect(made.length).toBe(1);
  await Bun.sleep(90);
  expect(textOf(await read(img()))).toBe("字");
  expect(made.length).toBe(2);
});
test("reader: a model that will not load gives undefined (PP-OCR's reading stays), and the reads queued behind the first failure add no log line and no stop of their own", async () => {
  const msgs: string[] = [];
  let stops = 0;
  const bad = reader({ run: async () => { throw new Error("no model"); }, stop() { stops++; } }, (m) => msgs.push(m));
  expect(await Promise.all([bad(img()), bad(img()), bad(img())])).toEqual([undefined, undefined, undefined]);
  expect(msgs).toEqual(["charspot skipped: no model"]);
  expect(stops).toBe(1);
});

// --- furigana: found beside CharSpot's characters, read from one picture
const page = (w: number, h: number, ink: (x: number, y: number) => boolean): Img => {
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink(x, y)) data.set([0, 0, 0], (y * w + x) * 4);
  return { data, width: w, height: h };
};
const char = (c: string, x: number, y: number, s = 20): Char => ({ c, p: 1, x1: x, y1: y, x2: x + s, y2: y + s });
const mark = (x1: number, y1: number, x2: number, y2: number) => (x: number, y: number) => x >= x1 && x < x2 && y >= y1 && y < y2;
test("furigana: the small ink right of a run of kanji, none beside kana, and no outline or art that runs on past it", () => {
  // a column 東国に at x 20, its furigana three marks at x 42 to 49; a balloon outline at x 60 to 62; art joined to the zone's far edge beside に
  const marks = [mark(42, 12, 49, 18), mark(42, 24, 49, 30), mark(43, 36, 49, 42)], img = page(80, 90, (x, y) => marks.some((m) => m(x, y)) || mark(60, 0, 62, 90)(x, y) || mark(41, 55, 70, 60)(x, y));
  const chars = [char("東", 20, 10), char("国", 20, 32), char("に", 20, 54)], { lines, down, size } = layout(chars);
  expect([down, size]).toEqual([true, 20]);
  expect(furigana(img, lines, down, size)).toEqual([{ x1: 42, y1: 12, x2: 49, y2: 42, base: "東国" }]);
  // over the first half of a compound it is that half's (とうきょう beside 東京大学)
  const whole = [char("東", 20, 10), char("国", 20, 32), char("大", 20, 54), char("学", 20, 76)];
  expect(furigana(page(80, 110, (x, y) => marks.some((m) => m(x, y))), [whole], true, 20)).toMatchObject([{ base: "東国" }]);
  // the same marks beside kana are nothing, unless they are a row of dots: emphasis, lettering the erase takes too
  const kana = [char("に", 20, 10), char("は", 20, 32), char("と", 20, 54)];
  expect(furigana(img, [kana], true, 20)).toEqual([]);
  const dots = page(80, 90, (x, y) => [18, 40, 62].some((t) => mark(44, t, 47, t + 3)(x, y)));
  expect(furigana(dots, [kana], true, 20)).toEqual([{ x1: 44, y1: 18, x2: 47, y2: 65 }]);
});
test("furigana over a horizontal line lies above its kanji", () => {
  const img = page(90, 60, (x, y) => mark(12, 12, 18, 18)(x, y) || mark(38, 12, 44, 18)(x, y)), chars = [char("万", 10, 22), char("円", 32, 22), char("で", 54, 22)];
  expect(furigana(img, [chars], false, 20)).toEqual([{ x1: 12, y1: 12, x2: 44, y2: 18, base: "万円" }]);
});
test("the picture of the furigana holds each column enlarged in its own strip, the gaps between them blank", () => {
  const img = page(80, 90, (x, y) => mark(42, 12, 48, 18)(x, y) || mark(62, 40, 68, 46)(x, y));
  const { img: sheet, strips, gap } = rubySheet(img, [{ x1: 42, y1: 12, x2: 48, y2: 18, base: "東" }, { x1: 62, y1: 40, x2: 68, y2: 46, base: "国" }], true);
  const dark = (from: number, to: number) => { let n = 0; for (let y = 0; y < sheet.height; y++) for (let x = from; x < to; x++) if (sheet.data[(y * sheet.width + x) * 4]! < 128) n++; return n; };
  expect(strips).toHaveLength(2);
  for (const [from, to] of strips) expect(dark(from, to)).toBeGreaterThan(400); // a 6 px mark at about five times its size
  expect(dark(0, strips[0]![0]) + dark(strips[0]![1], strips[1]![0]) + dark(strips[1]![1], sheet.width)).toBe(0);
  expect(strips[1]![0] - strips[0]![1]).toBe(gap);
});

// --- which reader is asked, and which reading stands
const reads = (text: string, p = 0.9, ruby: Reading["ruby"] = []) => async (): Promise<Reading> => ({ chars: glyph(text, p), ruby });
/** The wrapper over a PP-OCR that reads `text`, counting how often it is asked. */
const rigged = (text: string, extra: Partial<OcrResult> = {}) => {
  const asked: string[] = [];
  const ocr = async (_i: Img, lang: string): Promise<OcrResult> => { asked.push(lang); return { text: lang === "auto" ? `japanese\n${text}` : text, ruby: [], ...extra }; };
  return { asked, ocr };
};
const both = async (ppText: string, extra: Partial<OcrResult>, read: () => Promise<Reading | undefined>) => withCharspot(rigged(ppText, extra).ocr, read)(img(), "japanese");

test("withCharspot: an unsure reading is read again at half size, which stands where it is clearly surer and its letters are not tiny", async () => {
  // grey printed as a checker of dots: `read` sees the dots at full size and the even grey they make at half size
  const dots = (): Img => { const data = new Uint8ClampedArray(80 * 80 * 4).fill(255); for (let i = 0; i < 6400; i++) if ((i % 80 + (i / 80 | 0)) % 2) data.fill(0, i * 4, i * 4 + 3); return { data, width: 80, height: 80 }; };
  const run = async (full: number, half: number, size = 30) => {
    const seen: number[] = [];
    const read = async (i: Img): Promise<Reading> => { seen.push(i.data[0]!); return i.width === 80 ? { chars: [{ c: "キ", p: full, x1: 0, y1: 0, x2: 60, y2: 60 }], ruby: [] } : { chars: [{ c: "毒", p: half, x1: 5, y1: 6, x2: 5 + size, y2: 6 + size }], ruby: [{ x1: 1, y1: 2, x2: 3, y2: 4, base: "毒", kana: "どく" }] }; };
    const r = await withCharspot(async () => ({ text: "毒", ruby: [] }), read)(dots(), "japanese");
    return { seen, text: r.text, ruby: r.ruby.map(({ x1, y1, x2, y2 }) => [x1, y1, x2, y2]) };
  };
  expect(await run(0.4, 0.96)).toEqual({ seen: [255, 128], text: "毒", ruby: [[2, 4, 6, 8]] }); // its boxes come back in the crop's pixels
  expect((await run(0.72, 0.96)).text).toBe("毒");
  expect((await run(0.85, 0.99)).seen).toEqual([255]); // sure enough: read once
  for (const [full, half, size] of [[0.79, 0.82, 30], [0.4, 0.75, 30], [0.4, 0.96, 8]] as const) expect((await run(full, half, size)).ruby).toEqual([]); // not clearly surer, not sure, tiny
});
test("withCharspot: one letter is a pen stroke where PP-OCR doubts it and reads something else, lettering where it reads the same", async () => {
  expect(await both("毒", { weak: true }, reads("毒", 0.86))).toMatchObject({ text: "毒" });
  expect((await both("毒", { weak: true }, reads("毒", 0.86))).garbled).toBeUndefined();
  expect((await both("音", { weak: true }, reads("っ", 0.86))).garbled).toBe(true);
});
test("withCharspot: a sure reading says how far the text is turned, level too; PP-OCR's tilt stands where it is unsure", async () => {
  for (const p of [0.74, 0.69]) expect((await both("もう残り1800円に", { tilt: 0.1 }, reads("もう残り0円に", p))).tilt).toBe(p > 0.7 ? undefined : 0.1);
});

test("withCharspot: a sure Japanese reading is the answer and PP-OCR is never asked; a series known to be Japanese needs no language guess either", async () => {
  const { asked, ocr } = rigged("旧い");
  const f = withCharspot(ocr, reads("これは新しい"));
  expect(await f(img(), "japanese")).toEqual({ text: "これは新しい", ruby: [], mass: expect.closeTo(5.4, 5), checked: true });
  expect(await f(img(), "auto", "japanese")).toEqual({ text: "japanese\nこれは新しい", ruby: [], mass: expect.closeTo(5.4, 5), checked: true });
  expect(asked).toEqual([]);
  // the first page of a series, or a series of another language: PP-OCR names the language, CharSpot reads what it finds Japanese
  expect((await f(img(), "auto")).text).toBe("japanese\nこれは新しい");
  expect((await f(img(), "auto", "korean")).text).toBe("japanese\nこれは新しい");
  expect(asked).toEqual(["auto", "auto"]);
});
// ja-b1 p10: a page of drawn shouts, the first of its series; PP-OCR read nothing and the page stayed untranslated
test("withCharspot: where PP-OCR can name no language on a new series CharSpot's sure Japanese is taken; in a series of another language, or read unsurely, it is not", async () => {
  const nothing = async (): Promise<OcrResult> => ({ text: "", ruby: [] });
  expect((await withCharspot(nothing, reads("うめぇなぁこれ"))(img(), "auto")).text).toBe("japanese\nうめぇなぁこれ");
  for (const [text, p, series] of [["うめぇなぁこれ", 0.9, "korean"], ["うめぇなぁこれ", 0.79, undefined], ["挑戦成功", 0.9, undefined]] as const) expect((await withCharspot(nothing, reads(text, p))(img(), "auto", series)).text).toBe("");
});
test("withCharspot: PP-OCR is asked too when CharSpot is unsure, a digit or four characters in a row are shaky, or the reading holds no kana", async () => {
  const shaky = (text: string, at: number[], p: number) => async (): Promise<Reading> => ({ chars: glyph(text).map((c, i) => (at.includes(i) ? { ...c, p } : c)), ruby: [] });
  for (const [why, read, n] of [
    ["sure", reads("これは新しい"), 0], ["unsure", reads("これは新しい", 0.69), 1], ["a shaky digit", shaky("もう0円になる", [2], 0.7), 1], ["a sure digit", reads("もう30円になる"), 0],
    ["four in a row", shaky("この日のズエアスは絶好調だ", [4, 5, 6, 7], 0.7), 1], ["one shaky character", shaky("この日のズエアは絶好調だった", [4], 0.6), 0], ["no kana", reads("危険危険"), 1],
  ] as const) {
    const { asked, ocr } = rigged("旧い");
    await withCharspot(ocr, read)(img(), "japanese");
    expect(asked.length, why).toBe(n);
  }
  // an "auto" probe of a Japanese series: kanji alone, too little kana or a middling score may be another language, so every recognizer is asked
  for (const read of [reads("挑戦成功"), reads("実力強大的公会カ満"), reads("変ヲきすみユ", 0.79)]) { const { asked, ocr } = rigged("旧い"); await withCharspot(ocr, read)(img(), "auto", "japanese"); expect(asked).toEqual(["auto"]); }
});
test("withCharspot: both readers get the pixels whole though each takes them away, and other languages never reach CharSpot", async () => {
  const seen: string[] = [];
  const ocr = async (i: Img, lang: string): Promise<OcrResult> => { seen.push(`pp ${i.data[0]}`); i.data.fill(0); return { text: lang === "auto" ? "japanese\n旧い" : "旧い", ruby: [] }; };
  const read = async (i: Img) => { seen.push(`charspot ${i.data[0]}`); i.data.fill(0); return { chars: glyph("危険危険"), ruby: [] }; };
  const crop = () => ({ data: new Uint8ClampedArray(16).fill(7), width: 2, height: 2 });
  await withCharspot(ocr, read)(crop(), "japanese");
  await withCharspot(ocr, read)(crop(), "auto");
  expect(seen).toEqual(["charspot 7", "pp 7", "pp 7", "charspot 7"]);
  for (const [lang, text] of [["korean", "안녕"], ["chinese", "你好"], ["latin", "Hola"], ["auto", "korean\n안녕"]] as const)
    expect(await withCharspot(async () => ({ text, ruby: [] }), async () => { throw new Error("not Japanese"); })(crop(), lang)).toEqual({ text, ruby: [] });
});
test("withCharspot: CharSpot reads the clean spot crop while PP-OCR reads the original crop", async () => {
  const seen: string[] = [];
  const ocr = async (i: Img, lang: string): Promise<OcrResult> => { seen.push(`pp ${i.data[0]}`); i.data.fill(0); return { text: lang === "auto" ? "japanese\n旧い" : "旧い", ruby: [] }; };
  const read = async (i: Img) => { seen.push(`charspot ${i.data[0]}`); i.data.fill(0); return { chars: glyph("危険危険"), ruby: [] }; };
  const crop = (v: number) => ({ data: new Uint8ClampedArray(16).fill(v), width: 2, height: 2 });
  await withCharspot(ocr, read)(crop(7), "japanese", undefined, crop(9));
  await withCharspot(ocr, read)(crop(7), "auto", undefined, crop(9));
  expect(seen).toEqual(["charspot 9", "pp 7", "pp 7", "charspot 9"]);
});

test("withCharspot: a probe PP-OCR names Chinese is Japanese where CharSpot's kana outvote it, and names nothing in a Japanese series where CharSpot cannot read it", async () => {
  const probe = (read: () => Promise<Reading>, series?: "japanese" | "chinese") => withCharspot(async () => ({ text: "chinese", ruby: [] }), read)(img(), "auto", series);
  for (const series of [undefined, "japanese"] as const) expect((await probe(reads("ふふふ"), series)).text).toBe("japanese\nふふふ");
  // kana invented among Han in Chinese dialogue: two of them, or three that are under 0.4 of the letters
  expect((await probe(reads("即係せ即係せ"))).text).toBe("chinese");
  expect((await probe(reads("核近惚生多少イオ好ど"))).text).toBe("chinese");
  expect((await probe(reads("ふふふ", 0.5))).text).toBe("chinese");
  expect((await probe(reads("ふふふ", 0.5), "japanese")).text).toBe("");
  expect((await probe(async () => { throw new Error("a Chinese series pays no read"); }, "chinese")).text).toBe("chinese");
});

test("withCharspot: a reading is taken from a mean score of 0.7 up; under it PP-OCR's stands with its flags, and a crop both doubt is scribble", async () => {
  // the cut-offs are pinned as numbers: moving a constant must show here and in docs/cutoffs.md
  expect([SURE_MEAN, CHAR_P]).toEqual([0.7, 0.5]);
  for (const flags of [{ weak: true as const, garbled: true as const }, { weak: true as const, faint: true as const }, { weak: true as const }, {}])
    expect(await both("旧い", flags, reads("新しい", 0.71))).toMatchObject({ text: "新しい", ruby: [] });
  const doubted = (flags: Partial<OcrResult>) => both("旧い", flags, reads("新しい", 0.69));
  expect(await doubted({})).toEqual({ text: "旧い", ruby: [], checked: true });
  expect(await doubted({ weak: true })).toEqual({ text: "旧い", ruby: [], garbled: true, checked: true });
  expect(await doubted({ faint: true })).toEqual({ text: "旧い", ruby: [], faint: true, checked: true });
  expect(await doubted({ garbled: true })).toEqual({ text: "旧い", ruby: [], garbled: true, checked: true });
  // a failed read is no doubt: PP-OCR's own flags stand, and no more
  expect(await both("旧い", { weak: true }, async () => undefined)).toEqual({ text: "旧い", ruby: [] });
  // a character under 0.5 is a stroke of the art: left out, though it counts in the mean
  expect((await both("旧", {}, async () => ({ chars: [...glyph("新しい", 0.95), ...glyph("ノ", 0.49)], ruby: [] }))).text).toBe("新しい");
  expect((await both("旧", {}, async () => ({ chars: [...glyph("新しい", 0.72), ...glyph("ノノ", 0.49)], ruby: [] }))).text).toBe("旧");
});

test("withCharspot: a sure reading outlives a failing PP-OCR, an unsure one does not hide the failure; the erase gets the furigana boxes of both readers", async () => {
  const down = async (): Promise<OcrResult> => { throw new Error("worker gone"); }, a = { x1: 1, y1: 1, x2: 2, y2: 2 }, b = { x1: 5, y1: 5, x2: 6, y2: 6 };
  expect(await withCharspot(down, reads("もう残り0円に", 0.74))(img(), "japanese")).toMatchObject({ text: "もう残り0円に", checked: true });
  await expect(withCharspot(down, reads("もう残り0円に", 0.69))(img(), "japanese")).rejects.toThrow("worker gone");
  await expect(withCharspot(down, reads("挑戦成功", 0.9))(img(), "auto", "japanese")).rejects.toThrow("worker gone"); // may be another language
  for (const p of [0.74, 0.69]) expect((await both("もう残り1800円に", { ruby: [b] }, reads("もう残り0円に", p, [{ ...a }]))).ruby).toEqual([a, b]);
  expect((await both("旧い", {}, async () => undefined)).checked).toBeUndefined(); // no model yet: nobody has checked
});

// zh-soshiki-2: a Chinese scanlation whose margins hold Japanese ads was read as a Japanese page, and CharSpot turned its Chinese into look-alikes ("这刀好快" 返刀好快)
test("withCharspot: a sure reading of PP-OCR's without kana stands against CharSpot's without kana; one PP-OCR doubts, or one with kana, does not", async () => {
  expect(["这个刀好快", "是这样吧", "緊急事態", "立入禁止", "人々", "腕!!", ""].map(foreignHan)).toEqual([true, true, false, false, false, false, false]);
  expect([kanaPoor("危険危険"), kanaPoor("百文是你的工酬の"), kanaPoor("腕"), kanaPoor("悪魔を殺せば"), kanaPoor("…!!")]).toEqual([true, true, false, false, false]);
  expect((await both("危险危险", {}, reads("危険危険"))).text).toBe("危险危险");
  expect((await both("研何寒", { weak: true }, reads("発表会以来"))).text).toBe("発表会以来");
  expect((await both("向上？", {}, reads("何よ?"))).text).toBe("何よ?");
});

// A drawn eye the detector boxed read っ at 0.86, a bubble of three large dots う… at 0.8 (PP-OCR: nothing, "n")
test("withCharspot: a single letter PP-OCR does not back is a stroke of the drawing unless it scores 0.92; lone marks, a longer reading, or a letter PP-OCR saw as one stand", async () => {
  expect(LONE_P).toBe(0.92);
  const read = async (ppText: string, text: string, p = 0.91) => (await both(ppText, {}, reads(text, p))).text;
  expect(await read("", "っ")).toBe("");
  expect(await read("n", "う…")).toBe("n");
  expect(await read("•\n7", "へ?", 0.93)).toBe("へ?");
  expect(await read("", "…")).toBe("…");
  expect(await read("", "えっ")).toBe("えっ");
  expect(await read("2", "2つ")).toBe("2つ"); // a digit beside it: no lone letter
  expect(await read("之", "え")).toBe("え");
  // a scribble CharSpot read あ and PP-OCR, unsure, 十: a letter it doubts backs nothing
  expect(await both("十", { weak: true }, reads("あ", 0.78))).toMatchObject({ text: "十", garbled: true });
});

test("withCharspot: a reading both readers are unsure of is lettering where they read mostly the same, scribble where they do not", async () => {
  // a free caption of three words: each reader stumbles on another letter of it
  const sent = await both("巻ぎ付く\n嚙みつく\n尻尾", { weak: true }, reads("巻き付く噛みつく尻尾", 0.69));
  expect(sent.text).toContain("尻尾");
  expect(sent.garbled).toBeUndefined();
  // where its lines run down CharSpot's reading stands, where they run across PP-OCR's
  const down = async (): Promise<Reading> => ({ chars: glyph("巻き付く噛みつく尻尾", 0.69).map((c, i) => ({ ...c, x1: 0, x2: 16, y1: 20 * i, y2: 20 * i + 16 })), ruby: [] });
  const across = async (): Promise<Reading> => ({ chars: glyph("巻き付く噛みつく尻尾", 0.69).map((c, i) => ({ ...c, y1: 0, y2: 16, x1: 20 * i, x2: 20 * i + 16 })), ruby: [] });
  // the letters say how far such a line is turned, though neither reader is sure of their names
  const leaning = async (): Promise<Reading> => ({ chars: (await across()).chars.map((c, i) => ({ ...c, y1: 4 * i, y2: 4 * i + 16 })), ruby: [] });
  expect((await both("巻ぎ付く\n嚙みつく\n尻尾", { weak: true }, leaning)).tilt).toBeCloseTo(Math.atan(0.2), 2);
  expect((await both("巻ぎ付く\n嚙みつく\n尻尾", { weak: true }, across)).tilt).toBeUndefined();
  expect((await both("巻ぎ付く\n力气\n嚙みつく\n尻尾", { weak: true }, down)).text).not.toContain("力气");
  expect((await both("巻ぎ付く\n力气\n嚙みつく\n尻尾", { weak: true }, across)).text).toContain("力气");
  expect(await both("一一711一1", { weak: true }, reads("い燕", 0.69))).toMatchObject({ garbled: true }); // a dashed outline
  expect(await both("Y巴福回", { weak: true }, reads("知型回", 0.54))).toMatchObject({ garbled: true }); // one letter in common is chance
  expect(await both("巻ぎ付く\n嚙みつく", { garbled: true }, reads("巻き付く噛みつく", 0.69))).toMatchObject({ garbled: true }); // PP-OCR read no letter surely
});

test("withCharspot: Latin words PP-OCR is sure of keep its reading where CharSpot is shaky, Latin beside Japanese and strokes misread as letters do not", async () => {
  // comic-fuz p1: a band name set sideways in a Japanese column, which CharSpot reads as kana, four in a row under 0.75
  const sideways = async (): Promise<Reading> => ({ chars: glyph("この日のワズエアは絶好調").map((c, i) => (i >= 4 && i < 8 ? { ...c, p: 0.7 } : c)), ruby: [] });
  expect((await both("この日の\nSICK HACKは", {}, sideways)).text).toBe("この日の\nSICK HACKは");
  expect((await both("SICK HACK", {}, reads("SICKHACK", 0.71))).text).toBe("SICK HACK");
  expect((await both("彼は SICK HACKです", {}, reads("彼はSICKHACKです", 0.71))).text).toBe("彼は SICK HACKです"); // the space between them is PP-OCR's
  expect((await both("ＶＩＰの", {}, reads("VIPの", 0.71))).text).toBe("VIPの");
  expect((await both("ＶＩＰの", {}, reads("VIPERの", 0.71))).text).toBe("ＶＩＰの"); // another word that starts alike
  expect((await both("nig", { weak: true }, reads("母さん", 0.71))).text).toBe("母さん");
  expect((await both("NG", {}, reads("ふう", 0.71))).text).toBe("ふう");
});

test("withCharspot: furigana goes after its kanji, once in the text and not there yet, when it is a compound's or katakana; the boxes of the rest are still given (the erase takes them)", async () => {
  const at = { x1: 1, y1: 1, x2: 2, y2: 2 }, run = async (text: string, ruby: Reading["ruby"], ppText = "", p = 0.9) => (await both(ppText, {}, reads(text, p, ruby))).text;
  expect(await run("東国において", [{ ...at, base: "東国", kana: "オスタニア" }])).toBe("東国(オスタニア)において");
  expect(await run("この男は暮らす", [{ ...at, base: "男", kana: "ヤツ" }, { ...at, base: "暮", kana: "く" }])).toBe("この男(ヤツ)は暮らす");
  expect(await run("将軍のお命を繰り返す", [{ ...at, base: "将軍", kana: "ア" }, { ...at, base: "繰", kana: "ワ" }])).toBe("将軍のお命を繰り返す"); // a stray stroke
  expect(await run("東国と東国の", [{ ...at, base: "東国", kana: "オスタニア" }])).toBe("東国と東国の"); // no telling which it belongs to
  expect(await run("東国に", [{ ...at, base: "東国", kana: "オスタニア" }], "東国(オスタニア)に", 0.69)).toBe("東国(オスタニア)に"); // PP-OCR's reading stands and has it
  expect((await both("", {}, reads("この暮らし", 0.9, [{ ...at, base: "暮", kana: "く" }]))).ruby).toEqual([expect.objectContaining(at)]);
});

// Seitokai 195 p7: a kanji-heavy bubble with one kana is kanaPoor for both readers; PP-OCR read its horizontal 100m… as 100:, and CharSpot dropped a digit and read m…, but both have the same Han and kana
test("withCharspot: a kana-poor reading with the same Han and kana keeps CharSpot's marks and Latin, and restores its dropped digit from PP-OCR", async () => {
  const col = (text: string, x: number, y: number): Char[] => [...text].map((c, i) => ({ c, p: 0.92, x1: x, y1: y + i * 24, x2: x + 22, y2: y + i * 24 + 22 }));
  const chars: Char[] = [
    ...col("発想の", 57, 26), ...col("自由型", 23, 27),
    { c: "1", p: 0.54, x1: 21, y1: 98, x2: 34, y2: 119 }, { c: "0", p: 0.64, x1: 35, y1: 98, x2: 49, y2: 119 },
    { c: "m", p: 0.87, x1: 23, y1: 123, x2: 45, y2: 141 }, { c: "…", p: 0.92, x1: 32, y1: 142, x2: 37, y2: 163 },
  ];
  expect(lined(chars)).toBe("発想の\n自由型10m…");
  expect((await both("発想の\n自由型100:", {}, async () => ({ chars, ruby: [] }))).text).toBe("発想の\n自由型100m…");
});
// Chainsaw Man p5: "1800" set sideways in one cell of a column; PP-OCR read it, CharSpot gave "0円"
test("a digit run CharSpot shortened is PP-OCR's run again, any other difference is CharSpot's", async () => {
  expect(restoreDigits("もう残り\n1800円に\nなっちゃった", "もう残り\n0円に\nなっちゃった")).toBe("もう残り\n1800円に\nなっちゃった");
  expect(restoreDigits("1０００年も", "1000年も")).toBe("1000年も"); // the same digits: not a dropped one
  expect(restoreDigits("1800円", "1900円")).toBe("1900円"); // not a part of it
  expect(restoreDigits("5万Fと3人", "5万Fと30人")).toBe("5万Fと30人"); // longer than PP-OCR's
  expect(restoreDigits("12円", "円")).toBe("円"); // no run to restore into
  expect(restoreDigits("1800円と5人", "100円と5人")).toBe("1800円と5人");
  expect(restoreDigits("1800円", "100円と5人")).toBe("100円と5人"); // another number of runs
  expect((await both("もう残り\n1800円に", {}, reads("もう残り0円に", 0.74))).text).toBe("もう残り1800円に");
});

