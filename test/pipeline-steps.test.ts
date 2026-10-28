// The steps of analyzeImage that stand alone: language vote, watermark columns, the paper test of one balloon, the one "same box" rule, the rooms of a balloon's utterances. Synthetic images only.
import { expect, test } from "bun:test";
import { analyzeImage, languageVote, letterRooms, lineStrips, sharePaper, watermarks, type Env, type Img, type Lettering, type Unit } from "../src/pipeline";
import { mergeGlossary } from "../src/glossary";
import { DEFAULTS, PROVIDER_IDS, PROVIDERS, type Settings } from "../src/settings";

const settings: Settings = {
  ...DEFAULTS, provider: "clinepass", fallback: false,
  providers: Object.fromEntries(PROVIDER_IDS.map((id) => [id, { key: id === "clinepass" ? "test" : "", model: PROVIDERS[id].model }])) as Settings["providers"],
};
const page = (width: number, height: number, paint: [number, number, number, number, number][] = []): Img => {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const [x1, y1, x2, y2, v] of paint) for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.fill(v, (y * width + x) * 4, (y * width + x) * 4 + 3);
  return { data, width, height };
};
const box = (x1: number, y1: number, x2: number, y2: number) => ({ x1, y1, x2, y2 });

test("the page language is the area-weighted vote of its probes; a stray glyph does not overrule the series language", () => {
  expect(languageVote([["korean", "안녕하세요"], ["japanese", "そもそも"]], [100, 300])).toBe("japanese");
  expect(languageVote([["korean", "안녕하세요"], ["japanese", "そもそも"]], [300, 100])).toBe("korean");
  expect(languageVote([["korean", "한"]], [100], "latin")).toBe("latin");
  expect(languageVote([["korean", "한"]], [100])).toBe("korean");
  expect(languageVote([[""], ["klingon", "x"]], [100, 100])).toBeUndefined();
  expect(languageVote([[""]], [100], "chinese")).toBe("chinese");
});

test("a tall vertical stamp on the page edge is a watermark and its column is ignored, but only on a strip", () => {
  const stamp = { box: box(5, 1000, 35, 1300), cls: 2, score: 0.9 }, text = { box: box(250, 400, 480, 520), cls: 2, score: 0.9 };
  const strip = watermarks([stamp, text], 720, 4000);
  expect(strip.isWatermark(stamp)).toBe(true);
  expect(strip.isWatermark(text)).toBe(false);
  expect(strip.ignore.some((b) => b.x1 <= 5 && b.x2 >= 35 && b.y2 - b.y1 >= 300)).toBe(true);
  expect(strip.texts).toEqual([text.box]);
  const book = watermarks([stamp, text], 720, 1000); // 1000 px is 1.4 widths: a page, not a strip
  expect(book.isWatermark(stamp)).toBe(false);
  expect(book.ignore).toEqual([]);
});

test("the paper round two lettering boxes is one area until an outline runs between them (wider walls need a thicker one)", () => {
  const open = page(200, 100), line = page(200, 100, [[48, 0, 52, 100, 0]]);
  const a = box(10, 10, 40, 90), b = box(60, 10, 90, 90);
  expect(sharePaper(open, a, b, 3)).toBe(true);
  expect(sharePaper(line, a, b, 3)).toBe(false);
  expect(sharePaper(page(200, 100, [[48, 0, 52, 40, 0], [48, 60, 52, 100, 0]]), a, b, 3)).toBe(true); // a gap of 20 px in the line: paper passes
  expect(sharePaper(page(200, 100, [[48, 0, 52, 40, 0], [48, 60, 52, 100, 0]]), a, b, 12)).toBe(false); // ink grown by 12 px closes it
});

test("two glossary paths are one: the admit test of the caller, then the user's pins", () => {
  const ctx = { glossary: { a: "A" } as Record<string, string>, pinned: { b: "mine", c: null } };
  mergeGlossary(ctx, { a: "A2", b: "B2", c: "C2", d: "D2" }, (term) => term !== "d");
  expect(ctx.glossary).toEqual({ a: "A2" });
});

// Two free parts whose boxes overlap are one block read twice (the longer reading is kept) when the smaller box is mostly covered by the
// other, whatever class the detector gave them; two that only brush each other stay two.
test("free boxes covering 60% or more of the smaller are one part, less is two", async () => {
  const text = (img: Img) => (img.height < 200 ? "あいうえお" : "かきくけこお");
  const run = async (boxes: number[], labels: number[]) => (await analyzeImage({ settings, log() {}, patch: async () => "AA==", detect: async () => ({ labels, boxes, scores: labels.map(() => 0.9) }), ocr: async (img, l) => ({ text: l === "auto" ? `japanese\n${text(img)}` : text(img), ruby: [] }) } as Env, page(720, 600))).sources;
  const wide = [100, 100, 300, 200], covered70 = [100, 130, 300, 330], covered50 = [100, 150, 300, 350]; // y overlap 70 of 100 / 50 of 100 on the smaller box
  expect(await run([...wide, ...covered70], [2, 2])).toEqual(["かきくけこお"]);
  expect(await run([...wide, ...covered70], [2, 1])).toEqual(["かきくけこお"]); // text_free beside text_bubble: still one line
  expect(await run([...wide, ...covered50], [2, 2])).toHaveLength(2);
});

// Two free boxes that touch and read the same words are one block read twice (keep the longer reading); touching boxes with other words are two.
test("touching free boxes are one block when the shorter reading's words are in the longer", async () => {
  const run = async (reading: (tall: boolean) => string) => (await analyzeImage({ settings, log() {}, lang: "latin", patch: async () => "AA==", detect: async () => ({ labels: [2, 2], boxes: [100, 100, 300, 200, 100, 180, 300, 300], scores: [0.9, 0.9] }), ocr: async (img, l) => ({ text: l === "auto" ? `latin\n${reading(img.height > 140)}` : reading(img.height > 140), ruby: [] }) } as Env, page(720, 600))).sources;
  expect(await run((tall) => (tall ? "hello world again" : "hello world"))).toEqual(["hello world again"]);
  expect(await run((tall) => (tall ? "goodbye moon" : "hello world"))).toHaveLength(2);
});

// A degenerate (zero-area) detector box inside a bubble beside another box of the same bubble is a duplicate reading, not a second line:
// "covered at least 60%" holds for an empty box (0 >= 0.6 * 0). The shared same-box rule once added "overlap > 0" and sent the line twice.
test("a zero-area text box in a bubble adds no second copy of its line", async () => {
  const env = { settings, log() {}, lang: "latin", patch: async () => "AA==", detect: async () => ({ labels: [0, 1, 2], boxes: [50, 50, 350, 300, 100, 100, 300, 100, 100, 120, 300, 160], scores: [0.9, 0.9, 0.9] }), ocr: async (_i: Img, l: string) => ({ text: l === "auto" ? "latin\nHELLO" : "HELLO", ruby: [] }) } as unknown as Env;
  expect((await analyzeImage(env, page(720, 600))).sources).toEqual(["HELLO"]);
});

// A single small box wholly inside the outer 15% of a strip is a stamp even when nothing repeats (a stamp cut by a chunk edge has no twin);
// the same box on a book page, or one that starts past the band, is lettering.
test("a lone box inside the outer 15% of a strip is dropped, on a page or past the band it is kept", async () => {
  const sources = async (width: number, height: number, box: number[]) => { let first = 1; return (await analyzeImage({ settings, log() {}, lang: "latin", patch: async () => "AA==", detect: async () => (first-- > 0 ? { labels: [2], boxes: box, scores: [0.9] } : { labels: [], boxes: [], scores: [] }), ocr: async (_i, l) => ({ text: l === "auto" ? "latin\nSITE STAMP" : "SITE STAMP", ruby: [] }) } as Env, page(width, height))).sources; };
  expect(await sources(720, 4000, [10, 1000, 100, 1040])).toEqual([]); // x2 = 100 of 720: inside the 108 px band
  expect(await sources(720, 4000, [620, 1000, 710, 1040])).toEqual([]); // the mirror image
  expect(await sources(720, 4000, [130, 1000, 220, 1040])).toEqual(["SITE STAMP"]); // starts past the band on both sides
  expect(await sources(720, 1000, [10, 600, 100, 640])).toEqual(["SITE STAMP"]); // 1.4 widths tall: a page
});

// A wide box of alike text lines is cut at the blank rows between them; a lone line, or lines of unlike height, is read whole.
test("a wide box of two alike lines is cut into one strip per line", () => {
  const ticks = (y: number, h: number) => Array.from({ length: 40 }, (_, i): [number, number, number, number, number] => [100 + i * 10, y, 104 + i * 10, y + h, 0]);
  const det = (y2: number) => ({ box: box(100, 100, 500, y2), cls: 2, score: 0.9 });
  const two = page(720, 600, [...ticks(100, 25), ...ticks(150, 25)]);
  expect(lineStrips(two, det(175)).map((d) => [d.box.y1, d.box.y2])).toEqual([[100, 125], [150, 175]]);
  expect(lineStrips(page(720, 600, ticks(100, 25)), det(125))).toEqual([]); // one line
  expect(lineStrips(page(720, 600, [...ticks(100, 25), ...ticks(150, 60)]), det(210))).toEqual([]); // 25 px against 60 px: not alike
  expect(lineStrips(two, { box: box(100, 100, 160, 300), cls: 2, score: 0.9 })).toEqual([]); // a tall narrow box is a column, not lines
});

// A reply item whose English is not a string is unusable: the reply is asked for again with the defect named, and when it is still unusable the
// other items are kept and that box stays as drawn (no unit).
test("a reply item with no usable English is retried once, then left untranslated while the others are kept", async () => {
  const realFetch = globalThis.fetch, logs: string[] = [];
  let calls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls++;
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    const reply = items.map((i, k) => ({ id: i.id, kind: "speech", en: k === 0 ? "Hello" : 5, same_as: null }));
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: reply, glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const e: Env = { settings, lang: "latin", log: (m) => logs.push(m), patch: async () => "AA==", detect: async () => ({ labels: [2, 2], boxes: [100, 100, 300, 140, 100, 300, 300, 340], scores: [0.9, 0.9] }), ocr: async (img, l) => ({ text: l === "auto" ? "latin\nSOME WORDS" : "SOME WORDS", ruby: [] }) };
    const units = await (await analyzeImage(e, page(720, 600, [100, 300].flatMap((y) => Array.from({ length: 20 }, (_, i): [number, number, number, number, number] => [100 + i * 10, y, 104 + i * 10, y + 30, 0]))))).translate({ previous: [], glossary: {} });
    expect(units.map((u) => u.en)).toEqual(["Hello"]);
    expect(calls).toBe(2);
    expect(logs.find((m) => m.startsWith("translation reply still defective"))).toContain("unusable #2");
  } finally { globalThis.fetch = realFetch; }
});

// A balloon of three utterances (its room x 100-400) beside a neighbour whose room reaches into it (x 380-600). Each utterance flooded its own
// room, overlapping its siblings'.
const rows = (x1: number, x2: number) => ({ y0: 200, step: 4, spans: Array.from({ length: 150 }, (): [number, number] => [x1, x2]) });
const cell = (x: number) => ({ x1: x - 20, y1: 300, x2: x + 20, y2: 700 });
const roomed = (floods: Lettering["floods"]) => {
  const u = (interior: ReturnType<typeof rows>): Unit => ({ box: cell(0), area: cell(0), bg: [255, 255, 255], fg: [0, 0, 0], en: "", src: "", kind: "speech", chat: false, interior });
  const units = [u(rows(100, 400)), u(rows(380, 600))];
  const lettering: Lettering[] = [
    { said: ["A", "B", "C"], seeds: [[150, 500], [250, 500], [350, 500]], texts: [cell(150), cell(250), cell(350)], srcs: ["あ", "い", "う"], floods, bubble: true, rtl: false },
    { said: ["D"], seeds: [[500, 500]], texts: [cell(500)], srcs: ["え"], bubble: true, rtl: false },
  ];
  letterRooms(units, lettering, units.map((x) => ({ interior: x.interior })));
  return units;
};

test("each utterance of a balloon gets its own flooded room, cut from its siblings' and from the neighbour's, or none when one flood failed", () => {
  const [u, neighbour] = roomed([rows(100, 220), rows(180, 320), rows(280, 420)]);
  expect(u!.rooms!.map((r) => r.en)).toEqual(["A", "B", "C"]);
  const spans = u!.rooms!.map((r) => r.room.spans);
  for (let i = 0; i < 150; i++) {
    for (const [a, b] of [[0, 1], [0, 2], [1, 2]] as const) expect(Math.min(spans[a]![i]![1], spans[b]![i]![1]) - Math.max(spans[a]![i]![0], spans[b]![i]![0])).toBeLessThanOrEqual(0); // no shared pixel
    expect(spans[2]![i]![1]).toBeLessThanOrEqual(neighbour!.interior!.spans[i]![0]); // never into the neighbour's room
  }
  expect(spans[0]![0]![0]).toBe(100); // the first keeps the left edge of its own flood
  expect(roomed([rows(100, 220), undefined, rows(280, 420)])[0]!.rooms).toBeUndefined(); // one block where an utterance has no room of its own
});
