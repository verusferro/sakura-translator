// The steps of analyzeImage that stand alone: language vote, watermark columns, the paper test of one balloon, the one "same box" rule, the rooms of a balloon's utterances. Synthetic images only.
import { expect, test } from "bun:test";
import { analyzeImage, itemReader, languageVote, letterRooms, lobesRtl, lineStrips, sharePaper, watermarks, type Env, type Img, type Lettering, type Unit } from "../src/pipeline";
import { mergeGlossary } from "../src/glossary";
import { patchPixels } from "../src/clean";
import { dilate, distance } from "../src/pixels";
import { asFetch } from "./fetch-mock";
import { DEFAULTS, PROVIDER_IDS, PROVIDERS, type Settings } from "../src/settings";

/** A balloon net that walls nothing: the balloons' own outlines bound the flood. */
const WHOLE: Env["shape"] = async ({ crop }) => new Uint8Array(crop.w * crop.h).fill(1);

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

const probe = (lang: string, mass: number, letters = 5) => ({ lang, mass, letters });
test("the page language is the vote of its probes by the mass of their readings; a stray glyph does not overrule the series language", () => {
  expect(languageVote([probe("korean", 1), probe("japanese", 3)])).toBe("japanese");
  expect(languageVote([probe("korean", 3), probe("japanese", 1)])).toBe("korean");
  expect(languageVote([probe("korean", 1, 1)], "latin")).toBe("latin");
  expect(languageVote([probe("korean", 1, 1)])).toBe("korean");
  expect(languageVote([probe("", 1, 0), probe("klingon", 1, 1)])).toBeUndefined();
  expect(languageVote([probe("", 1, 0)], "chinese")).toBe("chinese");
  // a Chinese probe comes back as its bare id: its letter count is what lets it overrule a known series language
  expect(languageVote([probe("chinese", 9, 12)], "korean")).toBe("chinese");
  expect(languageVote([probe("chinese", 9, 2)], "korean")).toBe("korean");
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
    expect(logs.some((m) => /#2/.test(m))).toBe(true); // the unusable box is named in the log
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

// The lobes of a peanut lie side by side. Each text goes to the lobe it sits in, whatever order the page read them in: a page that is not read in vertical bands
// reads by top edge, so the left column of a right-to-left balloon can come first.
test("each text of a peanut balloon is lettered in the lobe it sits in, in whatever order the page read them", () => {
  const lobes = [rows(100, 220), rows(280, 400)]; // left, right
  const u: Unit = { box: cell(0), area: cell(0), bg: [255, 255, 255], fg: [0, 0, 0], en: "", src: "", kind: "speech", chat: false, interior: rows(100, 400) };
  const lettering = (said: string[], seeds: [number, number][]): Lettering => ({ said, seeds, texts: seeds.map(([x]) => cell(x)), srcs: ["あ", "い"], bubble: true, rtl: true });
  const lettered = (said: string[], seeds: [number, number][]) => { const v = { ...u }; letterRooms([v], [lettering(said, seeds)], [{ interior: { ...rows(100, 400), lobes } }]); return v.parts!.map((p) => [p.en, p.room.spans[0]![0]]); };
  expect(lettered(["right", "left"], [[350, 500], [150, 500]])).toEqual([["right", 280], ["left", 100]]); // read right first: as the lobes are taken
  expect(lettered(["left", "right"], [[150, 500], [350, 500]])).toEqual([["right", 280], ["left", 100]]); // read left first
});

// One utterance across the two lobes of a peanut: its English is cut and the first part goes in the right lobe when the lettering reads right to left.
test("the first words of a balloon go in the lobe its reading direction starts in: the site's direction, else right first on a page in columns or with kana", () => {
  const lobes = [rows(100, 220), rows(280, 400)]; // left, right
  const firstLobe = (dir: Parameters<typeof lobesRtl>[0], src: string, columns = false) => {
    const u: Unit = { box: cell(0), area: cell(0), bg: [255, 255, 255], fg: [0, 0, 0], en: "", src, kind: "speech", chat: false, interior: rows(100, 400) };
    letterRooms([u], [{ said: ["one two three four five six"], seeds: [[250, 500]], texts: [cell(250)], srcs: [src], bubble: true, rtl: lobesRtl(dir, src, columns) }], [{ interior: { ...rows(100, 400), lobes } }]);
    expect(u.parts!.map((p) => p.en).join(" ")).toBe("one two three four five six");
    return u.parts![0]!.room.spans[0]![0] === 280 ? "right" : "left";
  };
  expect(firstLobe(undefined, "こんにちは")).toBe("right"); // Auto, kana: unchanged
  expect(firstLobe(undefined, "你好吗", true)).toBe("right"); // Auto, a page lettered in columns, in any language
  expect(firstLobe(undefined, "你好吗")).toBe("left"); // Auto, Chinese in rows: may be a webtoon
  expect(firstLobe("rtl", "你好吗")).toBe("right");
  expect(firstLobe("rtl", "漢字")).toBe("right");
  expect(firstLobe("ltr", "こんにちは", true)).toBe("left");
});

// A label under the detector's floor that is not read surely is dropped before the request: the line above it, right on its box, is erased without it (shangri-1 p60: a lone 毒 vanished).
test("an erase never takes a label that was seen but not read", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: "sign", en: "Hi", same_as: null }], glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  try {
    const bars = (y1: number, y2: number, n: number) => Array.from({ length: n }, (_, i): [number, number, number, number, number] => [100 + i * 10, y1, 104 + i * 10, y2, 0]);
    const img = page(720, 600, [...bars(105, 135, 20), ...bars(143, 170, 5)]), before = img.data.slice();
    const e: Env = { settings, lang: "japanese", log() {}, patch: async () => "AA==", detect: async () => ({ labels: [2, 2], boxes: [98, 100, 304, 141, 98, 138, 148, 172], scores: [0.9, 0.25] }), ocr: async (c, l) => { const t = c.width < 120 ? "毒" : "サンラク"; return { text: l === "auto" ? `japanese\n${t}` : t, ruby: [] }; } };
    const units = await (await analyzeImage(e, img)).translate({ previous: [], glossary: {} });
    expect(units.map((u) => u.en)).toEqual(["Hi"]);
    const at = (y: number) => (y * 720 + 102) * 4;
    expect(img.data[at(120)]).toBeGreaterThan(200); // its own line is gone
    for (let y = 143; y < 170; y++) expect(img.data[at(y)]).toBe(before[at(y)]!);
  } finally { globalThis.fetch = realFetch; }
});

// A text the translator leaves as drawn (a credit) is no neighbouring erase's to take: the erase of a line just below it traced its glyphs, which lie in the 8 px the trace grows past the text box.
test("an erase never takes the glyphs of a kept neighbour, only its own", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number; src: string }[] };
    const reply = items.map((i) => (i.src === "HELLO THERE" ? { id: i.id, kind: "sign", en: "Hi", same_as: null } : { id: i.id, kind: "credit", en: "", same_as: null }));
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: reply, glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    // the credit: bars y 93-98, box y 91-99; the line to erase: bars y 105-135, box y 100-138 (its trace box reaches up to y 92)
    const bars = (y1: number, y2: number) => Array.from({ length: 20 }, (_, i): [number, number, number, number, number] => [100 + i * 10, y1, 104 + i * 10, y2, 0]);
    const img = page(720, 600, [...bars(93, 98), ...bars(105, 135)]), before = img.data.slice();
    const e: Env = { settings, lang: "latin", log() {}, patch: async () => "AA==", detect: async () => ({ labels: [2, 2], boxes: [98, 91, 304, 99, 98, 100, 304, 138], scores: [0.9, 0.9] }), ocr: async (c, l) => { const t = c.height < 45 ? "CREDIT HERE" : "HELLO THERE"; return { text: l === "auto" ? `latin\n${t}` : t, ruby: [] }; } };
    const units = await (await analyzeImage(e, img)).translate({ previous: [], glossary: {} });
    expect(units.map((u) => u.en)).toEqual(["Hi"]);
    const same = (y: number) => img.data[(y * 720 + 101) * 4] === before[(y * 720 + 101) * 4];
    for (let y = 93; y < 98; y++) expect(same(y)).toBe(true); // the credit's glyphs, the rows the trace box reaches included
    expect(same(120)).toBe(false); // the line's own are gone
  } finally { globalThis.fetch = realFetch; }
});

// A tall balloon the detector boxed only in its lower part (the glyphs it cuts are what the lettering box grew over): the balloon is wherever its lettering is, so
// the room is flooded over the whole lettering box, not clipped to the detector's box.
test("the room of a balloon reaches the whole of its lettering, even where the detector's box stops short", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: items.map((i) => ({ id: i.id, kind: "speech", en: "Nngh", same_as: null })), glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const strokes = Array.from({ length: 6 }, (_, i): [number, number, number, number, number] => [300 + (i % 3) * 40, 130 + i * 70, 306 + (i % 3) * 40, 180 + i * 70, 0]);
    const img = page(720, 700, [[250, 80, 450, 660, 0], [254, 84, 446, 656, 255], ...strokes]); // an outlined balloon 200 wide and 580 tall, six strokes down it
    const e: Env = { settings, lang: "latin", log() {}, patch: async () => "AA==", shape: WHOLE, detect: async () => ({ labels: [0, 1], boxes: [250, 300, 450, 660, 290, 120, 410, 560], scores: [0.9, 0.9] }), ocr: async () => ({ text: "UGH", ruby: [] }) };
    const units = await (await analyzeImage(e, img)).translate({ previous: [], glossary: {} });
    const [unit] = units;
    expect(unit!.interior!.y0).toBeLessThan(140); // the detector's box starts at 300
    expect(unit!.interior!.spans.length * unit!.interior!.step).toBeGreaterThan(500);
  } finally { globalThis.fetch = realFetch; }
});

test("the items of a reply are read as they become whole, once each, whatever their text holds and wherever the pieces are cut", () => {
  const items = [{ id: 1, en: 'a "quoted" } brace', same_as: null }, { id: 2, en: "back\\slash]", same_as: null }, { id: 3, en: "last", same_as: 2 }];
  const text = JSON.stringify({ glossary_add: { a: "{" }, items, note: { id: 9, en: "not an item" } }), read = itemReader(), got: object[] = [];
  let first = 0;
  for (let n = 1; n <= text.length; n++) { got.push(...read(text.slice(0, n))); if (got.length === 1 && !first) first = n; }
  expect(got).toEqual(items);
  expect(first).toBe(text.indexOf('{"id":2') - 1); // as soon as its brace closes
  // the list the whole reply is judged by, whatever stands before it, and its line breaks as they are read there
  expect(itemReader()('{"it\\u0065ms":' + " ".repeat(60) + '[{"id":1,"en":"a"}')).toEqual([{ id: 1, en: "a" }]);
  expect(itemReader()('Here: {"note":{"items":[{"id":1,"en":"an example"}]},"items":[{"id":1,"en":"one<br/>two"}')).toEqual([{ id: 1, en: "one\ntwo" }]);
});

// Two balloons apart from each other, one with free lettering over art hard against its outline (that repaint takes the balloon's edge along), one that stays as drawn.
test("a balloon is handed out as soon as its own item is whole, as the page will hold it; one that the rest of the reply may change waits", async () => {
  const at = [[40, 40], [500, 40], [40, 400], [186, 400], [500, 400]] as const, paint: [number, number, number, number, number][] = [[0, 0, 800, 700, 150]];
  for (let k = 0; k < 600; k++) { const x = 240 + (k * 37) % 180, y = 440 + (k * 53) % 110; paint.push([x, y, x + 9, y + 3 + k % 9, (k * 97) % 256]); } // the art
  for (const [i, [x, y]] of at.entries()) { if (i !== 3) paint.push([x, y, x + 200, y + 200, 0], [x + 3, y + 3, x + 197, y + 197, 255]); for (let k = 0; k < 5; k++) paint.push([x + 60 + k * 16, y + 80, x + 68 + k * 16, y + 110, 0]); }
  const img = () => page(800, 700, paint), texts = at.map(([x, y]) => [x + 56, y + 76, x + 136, y + 114]);
   const items = at.map((_, i) => ({ id: i + 1, kind: i === 4 ? "credit" : "speech", en: `Line ${i + 1}`, same_as: null })), real = globalThis.fetch, gate = Promise.withResolvers<void>();
  let open = Promise.withResolvers<void>();
  const env: Env = { shape: WHOLE, settings, log() {}, inpaint: { maxSide: 384, run: async ({ rgb }) => new Uint8Array(rgb.length).fill(120) }, detect: async () => ({ labels: [0, 0, 0, 0, 1, 1, 1, 2, 1], boxes: [...at.flatMap(([x, y], i) => i === 3 ? [] : [x, y, x + 200, y + 200]), ...texts.flat()], scores: Array(9).fill(0.9) }),
    ocr: async () => ({ text: "안녕하세요.", ruby: [] }), patch: async (i, b, masks) => Bun.hash(patchPixels(i, b, masks).data).toString(36) };
  const sse = (content: string, last = false) => new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content }, ...(last ? { finish_reason: "stop" } : {}) }] })}\n\n`);
  try {
    globalThis.fetch = asFetch(async () => new Response(new ReadableStream({ async start(c) {
      const text = JSON.stringify({ items, glossary_add: {} }), cut = text.indexOf('{"id":5') + 20;
      c.enqueue(sse(text.slice(0, cut))); open.resolve();
      await gate.promise;
      c.enqueue(sse(text.slice(cut), true)); c.close();
    } }), { headers: { "content-type": "text/event-stream" } }));
    const early: Unit[] = [], whole = (await analyzeImage(env, img())).translate({ previous: [], glossary: {} }, (u) => { if (u) early.push(u); });
    await open.promise;
    for (let i = 0; i < 100 && early.length < 2; i++) await Bun.sleep(5);
    await Bun.sleep(20);
    expect(early.map((u) => u.en)).toEqual(["Line 1", "Line 2"]);
    gate.resolve();
    const units = await whole;
    expect(units.map((u) => u.en)).toEqual(["Line 1", "Line 2", "Line 3", "Line 4"]);
    expect(early).toEqual(units.slice(0, 2)); // the same erase, room and lettering
    await Bun.sleep(20);
    expect(early).toHaveLength(2);
    // the page asked for without previews is the same page
    globalThis.fetch = asFetch(async () => Response.json({ choices: [{ message: { content: JSON.stringify({ items, glossary_add: {} }) } }] }));
    expect(await (await analyzeImage(env, img())).translate({ previous: [], glossary: {} })).toEqual(units);
  } finally { globalThis.fetch = real; }
});

// The balloon net runs beside the translation: a balloon is planned with its own mask, and one still being looked at holds up no other.
test("an early balloon waits for its own balloon mask and is the page's; a slow mask holds up no other balloon", async () => {
  const at = [[40, 40], [500, 40]] as const, paint: [number, number, number, number, number][] = [[0, 0, 800, 300, 150], [20, 20, 24, 24, 77]]; // the speck marks the first balloon's crop for the stub
  for (const [x, y] of at) { paint.push([x, y, x + 200, y + 200, 0], [x + 3, y + 3, x + 197, y + 197, 255]); for (let k = 0; k < 5; k++) paint.push([x + 60 + k * 16, y + 80, x + 68 + k * 16, y + 110, 0]); }
  const items = at.map((_, i) => ({ id: i + 1, kind: "speech", en: `Line ${i + 1}`, same_as: null })), real = globalThis.fetch, mask = Promise.withResolvers<void>(), rest = Promise.withResolvers<void>();
  const env: Env = { settings, log() {}, detect: async () => ({ labels: [0, 0, 1, 1], boxes: [...at.flatMap(([x, y]) => [x, y, x + 200, y + 200]), ...at.flatMap(([x, y]) => [x + 56, y + 76, x + 136, y + 114])], scores: Array(4).fill(0.9) }),
    ocr: async () => ({ text: "안녕하세요.", ruby: [] }), patch: async (i, b, masks) => Bun.hash(patchPixels(i, b, masks).data).toString(36),
    shape: async ({ crop }) => { if (crop.d.includes(77)) await mask.promise; return new Uint8Array(crop.w * crop.h).fill(1); } };
  const sse = (content: string, last = false) => new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content }, ...(last ? { finish_reason: "stop" } : {}) }] })}\n\n`);
  try {
    globalThis.fetch = asFetch(async () => new Response(new ReadableStream({ async start(c) {
      const text = JSON.stringify({ items, glossary_add: {} }), cut = text.indexOf('"glossary_add"');
      c.enqueue(sse(text.slice(0, cut)));
      await rest.promise;
      c.enqueue(sse(text.slice(cut), true)); c.close();
    } }), { headers: { "content-type": "text/event-stream" } }));
    const early: Unit[] = [], whole = (await analyzeImage(env, page(800, 300, paint))).translate({ previous: [], glossary: {} }, (u) => { if (u) early.push(u); });
    for (let i = 0; i < 100 && !early.length; i++) await Bun.sleep(5);
    await Bun.sleep(20);
    expect(early.map((u) => u.en)).toEqual(["Line 2"]); // the first balloon's mask is not there yet
    mask.resolve();
    for (let i = 0; i < 100 && early.length < 2; i++) await Bun.sleep(5);
    rest.resolve();
    const units = await whole;
    expect(early).toEqual([units.find((u) => u.en === "Line 2")!, units.find((u) => u.en === "Line 1")!]);
  } finally { globalThis.fetch = real; }
});

// Two balloons whose boxes overlap: the left one is painted flat, the right one stands on a gradient, so only its letters are repainted, far from the left one. Their rooms share a strip all the same.
test("a balloon whose room a neighbour shares is not shown early: the finished page cuts the two rooms apart", async () => {
  const img = page(700, 300, [[0, 0, 700, 300, 150], [40, 40, 240, 240, 0], [43, 43, 240, 237, 255]]), real = globalThis.fetch, items = [1, 2].map((id) => ({ id, kind: "speech", en: `Line ${id}`, same_as: null }));
  for (let y = 40; y < 240; y++) for (let x = 240; x < 460; x++) img.data.fill(x < 243 ? 0 : 90 + ((x - 240) >> 1), (y * 700 + x) * 4, (y * 700 + x) * 4 + 3);
  for (const x0 of [100, 370]) for (let k = 0; k < 5; k++) for (let y = 120; y < 150; y++) img.data.fill(0, (y * 700 + x0 + k * 12) * 4, (y * 700 + x0 + k * 12 + 6) * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  const env: Env = { shape: WHOLE, settings, log() {}, inpaint: { maxSide: 384, run: async ({ rgb }) => rgb }, detect: async () => ({ labels: [0, 0, 1, 1], boxes: [40, 40, 242, 240, 236, 40, 460, 240, 96, 116, 158, 154, 366, 116, 428, 154], scores: Array(4).fill(0.9) }), ocr: async () => ({ text: "안녕하세요.", ruby: [] }), patch: async (i, b, masks) => Bun.hash(patchPixels(i, b, masks).data).toString(36) };
  try {
    const text = JSON.stringify({ items, glossary_add: {} }), cut = text.indexOf('"glossary_add"'), sse = (content: string, last = false) => new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content }, ...(last ? { finish_reason: "stop" } : {}) }] })}\n\n`);
    globalThis.fetch = asFetch(async () => new Response(new ReadableStream({ async start(c) { c.enqueue(sse(text.slice(0, cut))); await Bun.sleep(300); c.enqueue(sse(text.slice(cut), true)); c.close(); } }), { headers: { "content-type": "text/event-stream" } }));
    const early: Unit[] = [], units = await (await analyzeImage(env, img)).translate({ previous: [], glossary: {} }, (u) => { if (u) early.push(u); });
    await Bun.sleep(20);
    for (const e of early) expect(units).toContainEqual(e);
    expect(units).toHaveLength(2);
    expect(early).toHaveLength(0);
  } finally { globalThis.fetch = real; }
});

test("a reply that breaks off takes its early balloons back, and only the next attempt's are shown", async () => {
  const [x, y] = [40, 40], img = page(400, 400, [[0, 0, 400, 400, 150], [x, y, x + 200, y + 200, 0], [x + 3, y + 3, x + 197, y + 197, 255], ...[0, 1, 2, 3, 4].map((k): [number, number, number, number, number] => [x + 60 + k * 16, y + 80, x + 68 + k * 16, y + 110, 0])]), real = globalThis.fetch;
  const env: Env = { shape: WHOLE, settings, log() {}, detect: async () => ({ labels: [0, 1], boxes: [x, y, x + 200, y + 200, x + 56, y + 76, x + 136, y + 114], scores: [0.9, 0.9] }), ocr: async () => ({ text: "안녕하세요.", ruby: [] }), patch: async () => "AA==" };
  const chunk = (content: string, end = false) => new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content }, ...(end ? { finish_reason: "stop" } : {}) }] })}\n\n`), told: (string | undefined)[] = [];
  let calls = 0;
  try {
    globalThis.fetch = asFetch(async () => { const first = !calls++; return new Response(new ReadableStream({ async start(c) {
      c.enqueue(chunk(`{"items":[{"id":1,"kind":"speech","en":"${first ? "Broken" : "Whole"}","same_as":null}`));
      await Bun.sleep(30);
      if (!first) c.enqueue(chunk('],"glossary_add":{}}', true));
      c.close(); // the first ends without its finish
    } }), { headers: { "content-type": "text/event-stream" } }); });
    const units = await (await analyzeImage(env, img)).translate({ previous: [], glossary: {} }, (u) => { told.push(u?.en); });
    expect(units.map((u) => u.en)).toEqual(["Whole"]);
    expect(told).toEqual(["Broken", undefined, "Whole"]);
  } finally { globalThis.fetch = real; }
});

// A stroke with a glow that fades over 80 px; 66 px from its box stands text the translator leaves as drawn (a credit). The erase is planned before that is known.
test("text that stays as drawn is not repainted with a wide glow that reaches it", async () => {
  const width = 340, height = 340, glyph = new Uint8Array(width * height), real = globalThis.fetch;
  for (let y = 95; y < 245; y++) glyph.fill(1, y * width + 144, y * width + 158);
  const shells = distance(dilate({ x: 0, y: 0, w: width, h: height, m: glyph }, 4).m, width, height, 1), data = new Uint8ClampedArray(width * height * 4).fill(255);
  glyph.forEach((g, q) => { const x = q % width, y = (q / width) | 0; data.fill(g ? 0 : 82 + 2 * Math.ceil(shells[q]!) - (x % 17 === 0 && y % 7 < 3 ? 18 : 0), q * 4, q * 4 + 3); });
  const ink = Array.from({ length: 22 }, (_, r) => [231, 234].map((x) => ((r + 160) * width + x) * 4)).flat();
  for (const i of ink) data.fill(20, i, i + 3);
  const reply = (kind: string) => asFetch(async () => Response.json({ choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: "narration", en: "Glow", same_as: null }, { id: 2, kind, en: "Kept", same_as: null }], glossary_add: {} }) } }] }));
  const run = async (kind: string) => {
    const img = { data: data.slice(), width, height }, env: Env = { settings, log() {}, detect: async () => ({ labels: [2, 2], boxes: [139, 91, 163, 249, 229, 160, 235, 182], scores: [0.9, 0.9] }), ocr: async () => ({ text: "안녕하세요.", ruby: [] }), patch: async () => "AA==",
      inpaint: { maxSide: 384, run: async ({ rgb }) => new Uint8Array(rgb.length).fill(175) } };
    globalThis.fetch = reply(kind);
    const a = await analyzeImage(env, img);
    await a.translate({ previous: [], glossary: {} }); await a.patches();
    return ink.filter((i) => img.data[i] !== data[i]).length;
  };
  try { expect(await run("credit")).toBe(0); expect(await run("narration")).toBeGreaterThan(0); } finally { globalThis.fetch = real; }
});

test("a balloon of the rows beside this image's own is not handed out early, and one of its own is, before the reply is whole and where it stands", async () => {
  // 300 rows of the image above, then this image's 600: two balloons, of which the rows from 600 on are its own. Nothing ends at the join, so the rows above go unread and every unit moves down by them.
  const at = [[40, 40], [40, 340]] as const, paint: [number, number, number, number, number][] = [[0, 0, 600, 900, 150]], real = globalThis.fetch;
  for (const [x, y] of at.map(([x, y]) => [x, y + 300])) { paint.push([x!, y!, x! + 200, y! + 200, 0], [x! + 3, y! + 3, x! + 197, y! + 197, 255]); for (let k = 0; k < 5; k++) paint.push([x! + 60 + k * 16, y! + 80, x! + 68 + k * 16, y! + 110, 0]); }
  const env: Env = { shape: WHOLE, settings, log() {}, detect: async () => ({ labels: [0, 0, 1, 1], boxes: [...at.flatMap(([x, y]) => [x, y, x + 200, y + 200]), ...at.flatMap(([x, y]) => [x + 56, y + 76, x + 136, y + 114])], scores: [0.9, 0.9, 0.9, 0.9] }), ocr: async () => ({ text: "안녕하세요.", ruby: [] }), patch: async () => "AA==" };
  const asked: number[] = [], early: Unit[] = [], rest = Promise.withResolvers<void>();
  globalThis.fetch = asFetch(async (_u: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    asked.push(items.length);
    const event = (delta: string, finish_reason: string | null) => new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: delta }, finish_reason }] })}\n\n`);
    const reply = JSON.stringify({ items: items.map(({ id }) => ({ id, kind: "speech", en: `Line ${id}`, same_as: null })), glossary_add: {} }), cut = reply.indexOf('],"glossary_add"');
    return new Response(new ReadableStream({ async start(c) {
      c.enqueue(event(reply.slice(0, cut), null));
      await rest.promise;
      c.enqueue(event(reply.slice(cut), "stop"));
      c.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  });
  try {
    let done = false;
    const units = (await analyzeImage(env, page(600, 900, paint), { own: [600, 900], page: [300, 900] })).translate({ previous: [], glossary: {} }, (u) => { if (u) early.push(u); }).finally(() => { done = true; });
    for (let i = 0; i < 200 && !early.length; i++) await Bun.sleep(10);
    expect(done).toBe(false);
    expect(early.map((u) => u.text!.y1)).toEqual([716]);
    rest.resolve();
    expect((await units).map((u) => u.text!.y1)).toEqual([716]);
    expect(asked).toEqual([1]);
  } finally { rest.resolve(); globalThis.fetch = real; }
});
