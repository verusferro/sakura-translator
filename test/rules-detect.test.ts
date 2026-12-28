// One behaviour test per cut-off of the detect, watermark and read steps of pipeline.ts (the named constants above `detectChunk`,
// `watermarks`, `lineStrips`, `readPage`). Each case stands on both sides of its cut-off by a few percent, so a moved or deleted value
// flips it. Synthetic images and detector replies only.
import { expect, test } from "bun:test";
import { inkBox, analyzeImage, languageVote, lineStrips, watermarks, type Env, type Img } from "../src/pipeline";
import { DEFAULTS } from "../src/settings";
import { gutterRows, planCuts, quietRow } from "../src/strip";
import type { Lang } from "../src/ocr";

const W = 720;
const page = (height: number, paint: [number, number, number, number, number][] = [], width = W): Img => {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const [x1, y1, x2, y2, v] of paint) for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.fill(v, (y * width + x) * 4, (y * width + x) * 4 + 3);
  return { data, width, height };
};
const box = (x1: number, y1: number, x2: number, y2: number) => ({ x1, y1, x2, y2 });
type Det = { labels: number[]; boxes: number[]; scores: number[] };

/** The detector boxes (image px) of one page, tile by tile in the order the pipeline submits them; the OCR reads `text` whatever the crop. */
const detected = async (tiles: Det[], height = 600, text = "そもそも") => {
  let call = 0;
  const env: Env = {
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => tiles[call++] ?? { labels: [], boxes: [], scores: [] },
    ocr: async (_img, l) => ({ text: l === "auto" ? `japanese\n${text}` : text, ruby: [] }),
  };
  return (await analyzeImage(env, page(height))).regions.map((r) => r.box);
};
const one = (label: number, b: number[], score = 0.9): Det => ({ labels: [label], boxes: b, scores: [score] });
const two = (a: [number, number[], number], b: [number, number[], number]): Det => ({ labels: [a[0], b[0]], boxes: [...a[1], ...b[1]], scores: [a[2], b[2]] });

test("a detection below its class floor is dropped: bubbles need 0.5, text 0.4", async () => {
  expect(await detected([one(2, [100, 100, 300, 200], 0.41)])).toHaveLength(1);
  expect(await detected([one(2, [100, 100, 300, 200], 0.39)])).toHaveLength(0);
  expect(await detected([one(1, [100, 100, 300, 200], 0.39)])).toHaveLength(0);
  expect(await detected([one(0, [100, 100, 300, 200], 0.51)])).toHaveLength(1);
  expect(await detected([one(0, [100, 100, 300, 200], 0.49)])).toHaveLength(0);
});

test("a bubble box its text spans by more than 97.5% both ways is loose text, not a balloon", async () => {
  const realFetch = globalThis.fetch;
  const where = async (text: number[], also: [number, number[]][] = []) => {
    let seen = "", tile = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number; where: string }[] };
      seen = items.map((i) => i.where).join();
      return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: items.map((i) => ({ id: i.id, kind: "speech", en: "Yes", same_as: null })) }) } }] } }));
    }) as typeof fetch;
    const env: Env = {
      settings: { ...DEFAULTS, provider: "clinepass", fallback: false, providers: { ...DEFAULTS.providers, clinepass: { key: "test", model: "test" } } }, log() {}, patch: async () => "AA==",
      detect: async () => tile++ ? { labels: [], boxes: [], scores: [] }
        : { labels: [0, 2, ...also.map(([l]) => l)], boxes: [100, 100, 300, 200, ...text, ...also.flatMap(([, b]) => b)], scores: [0.9, 0.9, ...also.map(() => 0.9)] },
      ocr: async (_img, l) => ({ text: l === "auto" ? "japanese\nそもそも" : "そもそも", ruby: [] }),
    };
    await (await analyzeImage(env, page(600))).translate({ previous: [], glossary: {} });
    return seen;
  };
  try {
    expect(await where([101, 100, 299, 200])).toBe("free"); // 99% and 100%
    expect(await where([103, 100, 297, 200])).toBe("bubble"); // 97% of the width
    expect(await where([100, 102, 300, 198])).toBe("bubble"); // 96% of the height
    // two lobes whose boxes overlap: the upper lobe's text has its centre in the lower box too, but is not the lower one's (together they span more than it)
    expect(await where([120, 120, 200, 190], [[0, [220, 30, 420, 150]], [2, [240, 50, 340, 158]]])).toBe("bubble,bubble");
  } finally { globalThis.fetch = realFetch; }
});

test("two same-class boxes with an IoU above 0.4 are one detection", async () => {
  // two 200 x 100 boxes shifted by dx: IoU = (200 - dx) / (200 + dx)
  const pair = (dx: number) => detected([two([2, [100, 100, 300, 200], 0.9], [2, [100 + dx, 100, 300 + dx, 200], 0.8])]);
  expect(await pair(80)).toHaveLength(1); // IoU 0.43
  expect(await pair(90)).toHaveLength(2); // IoU 0.38
});

test("a same-class box with 80% of its area inside a larger one is a duplicate, 75% is a second box", async () => {
  // the small box is 200 x 100; the large one covers its rows from y to 200: (200 - y)% of it, and has a low IoU with it
  const pair = (y: number) => detected([two([2, [100, 100, 300, 200], 0.9], [2, [100, y, 500, 400], 0.8])]);
  expect(await pair(115)).toHaveLength(1); // 85%
  expect(await pair(125)).toHaveLength(2); // 75%
});

test("the same line found as both text classes is one box above an IoU of 0.7, two below", async () => {
  const pair = (dx: number) => detected([two([1, [100, 100, 300, 200], 0.9], [2, [100 + dx, 100, 300 + dx, 200], 0.8])]);
  expect(await pair(30)).toHaveLength(1); // IoU 0.74
  expect(await pair(45)).toHaveLength(2); // IoU 0.63
});

// A tall chunk is cut into square tiles 0.75 of the width apart: the tiles of a 720 x 1800 page start at 0, 540 and 1080 and are 720 tall, so
// the seams are 540, 720, 1080, 1260. A box the seam cut in two comes back from the next tile whole; the cut half scores higher, the whole box
// is dropped as its duplicate and the half must grow to the whole box.
test("a duplicate of a box cut by a tile seam extends it, when its edge is within 4 px of the seam and the x extents agree within 25%", async () => {
  const run = async (edge: number, wide: number) => (await detected([one(2, [100, 640, 300, edge], 0.95), one(2, [100, 100, 300 + wide, 260], 0.9)], 1800))[0]!;
  expect((await run(716, 60)).y2).toBe(800); // 4 px short of the seam at 720: cut by it
  expect((await run(715, 60)).y2).toBe(715); // 5 px short: an ordinary duplicate, dropped
  expect((await run(716, 60)).x2).toBe(360); // x extents differ by 60 of 260 wide: 23%
  expect((await run(716, 75)).x2).toBe(300); // 75 of 275: 27%
});

// A chunk is cut at a gutter, else at its quietest row: where neither exists (here every row is striped) the cut can slice a balloon, and a chunk shorter than the page is wide is squashed
// into the detector's square tile. The model finds a big balloon in one view or the other (ja-b2 p18 only in the square tile, p19 only in the squashed one), a text box the cut slices
// as two halves. A chunk shorter than a square tile is therefore detected a second time on a square tile reaching past it: what only that view finds is added, a box the cut slices is replaced by the whole.
const tallPage = () => {
  const w = 3000, h = 3400, data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 0; y < h; y++) {
    for (let x = 1; x < w; x++) if (x % 40 < 20) data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3);
    data[y * w * 4] = y >> 4; data[y * w * 4 + 1] = (y & 15) * 16; data[y * w * 4 + 2] = 0; // column 0 says which row it is: the stub detector finds the tile it is given
  }
  return { data, w, h, cut: planCuts(gutterRows(data, w, h), h, undefined, undefined, (a, b, c) => quietRow(data, w, a, b, c))[1]! };
};
/** The regions of the tall page when the detector shows `world` boxes (label, box, the share of it a tile must hold to find it, and the tile shapes that find it): a squashed tile is shorter than 3000. */
const seenIn = async (page: ReturnType<typeof tallPage>, world: { label: number; box: number[]; seen: number; view?: "square" | "squashed" }[]) => {
  const env: Env = {
    settings: DEFAULTS, log() {}, patch: async () => "AA==", ocr: async (_img, l) => ({ text: l === "auto" ? "japanese\nそもそも" : "そもそも", ruby: [] }),
    detect: async (chw, _w, th) => {
      const top = (Math.round(chw[0]! * 255) << 4) + Math.round((chw[640 * 640]! * 255) / 16), out = { labels: [] as number[], boxes: [] as number[], scores: [] as number[] };
      for (const b of world) {
        const y1 = Math.max(b.box[1]!, top), y2 = Math.min(b.box[3]!, top + th);
        if (y2 - y1 >= b.seen * (b.box[3]! - b.box[1]!) && (!b.view || (b.view === "square") === (th === 3000))) { out.labels.push(b.label); out.boxes.push(b.box[0]!, y1 - top, b.box[2]!, y2 - top); out.scores.push(0.9); }
      }
      return out;
    },
  };
  return (await analyzeImage(env, { data: page.data, width: page.w, height: page.h })).regions.map((r) => r.box);
};

test("a text box a chunk cut slices is replaced by the whole box, held by the chunk its centre is in", async () => {
  const page = tallPage(), at = (y: number) => [{ label: 1, box: [1000, y - 150, 2000, y + 150], seen: 0.4 }];
  expect(await seenIn(page, at(page.cut))).toEqual([box(1000, page.cut - 150, 2000, page.cut + 150)]); // one box across the cut, not two halves
  expect(await seenIn(page, at(page.cut - 1000))).toEqual([box(1000, page.cut - 1150, 2000, page.cut - 850)]); // both views see it whole: one box
});

test("a bubble only the square view finds, or only the squashed one, is kept, and one both find is one bubble", async () => {
  const page = tallPage(), bubble = (view?: "square" | "squashed") => [{ label: 0, box: [500, page.cut - 1300, 2500, page.cut - 700], seen: 0.99, view }];
  for (const view of ["square", "squashed", undefined] as const) expect(await seenIn(page, bubble(view))).toHaveLength(1); // a bubble with no text box is read whole: its region
});

const stampedAt = (at: number[], w: number, count: number, h = 100, y = 500) => Array.from({ length: count }, (_, i) => ({ box: box(at[0]!, y + i * 400, at[0]! + w, y + i * 400 + h), cls: 2, score: 0.9 }));
const wm = (dets: ReturnType<typeof stampedAt>, height = 4000) => { const w = watermarks(dets, W, height); return dets.map((d) => w.isWatermark(d)); };

test("on a strip a narrow edge stamp needs three repeats, a mid-page one four", () => {
  expect(wm(stampedAt([10], 40, 3)).every(Boolean)).toBe(true);
  expect(wm(stampedAt([10], 40, 2)).some(Boolean)).toBe(false);
  expect(wm(stampedAt([300], 80, 4)).every(Boolean)).toBe(true);
  expect(wm(stampedAt([300], 80, 3)).some(Boolean)).toBe(false);
});

test("an edge stamp may be 0.4 of the width, a mid-page one 0.25", () => {
  expect(wm(stampedAt([10], 0.39 * W, 3)).every(Boolean)).toBe(true);
  expect(wm(stampedAt([10], 0.41 * W, 3)).some(Boolean)).toBe(false);
  expect(wm(stampedAt([200], 0.24 * W, 4)).every(Boolean)).toBe(true);
  expect(wm(stampedAt([200], 0.26 * W, 4)).some(Boolean)).toBe(false);
});

test("a box starting within 12% of the left edge (ending within 12% of the right edge) is an edge stamp, outside it a mid-page one", () => {
  expect(wm(stampedAt([0.11 * W], 80, 3)).every(Boolean)).toBe(true);
  expect(wm(stampedAt([0.13 * W], 80, 3)).some(Boolean)).toBe(false);
  expect(wm(stampedAt([0.89 * W - 80], 80, 3)).every(Boolean)).toBe(true);
  expect(wm(stampedAt([0.87 * W - 80], 80, 3)).some(Boolean)).toBe(false);
});

test("a single edge box taller than three widths is a stamp, 2.75 widths is not", () => {
  expect(wm(stampedAt([10], 40, 1, 130)).every(Boolean)).toBe(true);
  expect(wm(stampedAt([10], 40, 1, 110)).some(Boolean)).toBe(false);
});

test("only a page taller than three widths is a strip", () => {
  const tall = stampedAt([10], 40, 1, 130);
  expect(wm(tall, 3.1 * W)[0]).toBe(true);
  expect(wm(tall, 2.9 * W)[0]).toBe(false);
});

test("a text row is carved out of the stamp column when its box is more than 20 px wider than the column", () => {
  // the stamps' column is x 6 to 54 (their box 10 to 50, 4 px each side); the text starts inside it
  const pieces = (w: number) => {
    const dets = [...stampedAt([10], 40, 3), { box: box(20, 2000, 20 + w, 2060), cls: 2, score: 0.9 }];
    return watermarks(dets, W, 4000).ignore.filter((b) => b.x1 === 6 && b.x2 === 54).length;
  };
  expect(pieces(69)).toBe(2); // 21 px wider than the column: the rows above and below it are ignored, its own rows are not
  expect(pieces(67)).toBe(1); // 19 px: the column stays ignored from top to bottom
});

test("a wide edge stamp is ignored by its own box, not by a full-height column that would cover the balloons beside it", () => {
  const column = (w: number) => watermarks(stampedAt([10], w, 3), W, 4000).ignore.some((b) => b.y2 - b.y1 > 3000);
  expect(column(40)).toBe(true); // a narrow stamp: its column runs the page
  expect(column(0.24 * W)).toBe(true);
  expect(column(0.35 * W)).toBe(false); // a credit line 0.35 of the width, repeated: only its own three boxes
});

test("a bubble the detector found with no lettering box in it is read over its middle 80%", async () => {
  expect(await detected([one(0, [100, 100, 500, 300])])).toEqual([box(140, 120, 460, 280)]);
});

// --- lineStrips: a wide box of CJK lines is cut at its blank rows
const lines = (h: number[], v = 0, width = 4, gap = 25) => {
  let y = 100;
  const paint: [number, number, number, number, number][] = [];
  for (const each of h) { for (let i = 0; i < 40; i++) paint.push([100 + i * 10, y, 100 + i * 10 + width, y + each, v]); y += each + gap; }
  return { img: page(700, paint), det: { box: box(100, 100, 500, y - gap), cls: 2, score: 0.9 } };
};
const cut = (l: ReturnType<typeof lines>) => lineStrips(l.img, l.det).length;

test("lines are cut from a box at least twice as wide as tall, not from a squarer one", () => {
  const l = lines([25, 25]); // ink over x 100 to 494, rows 100 to 175: 394 wide
  expect(lineStrips(l.img, { ...l.det, box: box(100, 100, 100 + 2.07 * 75, 175) })).toHaveLength(2);
  expect(lineStrips(l.img, { ...l.det, box: box(100, 100, 100 + 1.93 * 75, 175) })).toHaveLength(0);
});

test("ink is a pixel more than 100 grey levels from the page, a row of 3 ink pixels is a line row, a line is 8 rows tall", () => {
  expect(cut(lines([25, 25], 150))).toBe(2); // 105 levels dark
  expect(cut(lines([25, 25], 160))).toBe(0); // 95
  expect(cut({ ...lines([25, 25], 0, 1), img: page(700, [[100, 100, 103, 125, 0], [100, 150, 103, 175, 0]]) })).toBe(2); // one 3 px mark per row
  expect(cut({ ...lines([25, 25], 0, 1), img: page(700, [[100, 100, 102, 125, 0], [100, 150, 102, 175, 0]]) })).toBe(0); // 2 px
  expect(cut(lines([8, 8]))).toBe(2);
  expect(cut(lines([7, 7]))).toBe(0);
});

test("the lines of one box are alike when none is under half or over twice the median height", () => {
  expect(cut(lines([20, 20, 10]))).toBe(3);
  expect(cut(lines([20, 20, 9]))).toBe(0);
  expect(cut(lines([20, 20, 40]))).toBe(3);
  expect(cut(lines([20, 20, 41]))).toBe(0);
});

// --- reading: language probes, the Latin fall-back and the bubble re-read
test("only the three largest regions probe the page language", async () => {
  const calls: string[] = [];
  const env: Env = { settings: DEFAULTS, log() {}, patch: async () => "AA==", lang: "latin", detect: async () => ({ labels: [2, 2, 2, 2], boxes: [20, 20, 220, 120, 20, 200, 220, 300, 20, 380, 220, 480, 400, 20, 460, 60], scores: [0.9, 0.9, 0.9, 0.9] }), ocr: async (_i, l) => { calls.push(l); return { text: l === "auto" ? "latin\nHOLA" : "HOLA", ruby: [] }; } };
  await analyzeImage(env, page(600));
  expect(calls.filter((l) => l === "auto")).toHaveLength(3);
});

test("with the series language known a probe votes only with three letters of its own", () => {
  expect(languageVote([{ lang: "korean", mass: 100, letters: 2 }], "latin")).toBe("latin");
  expect(languageVote([{ lang: "korean", mass: 100, letters: 3 }], "latin")).toBe("korean");
});

/** One text box in a bubble: its own crop reads `first`; the re-read of the whole bubble (a crop wider than 300 px) reads `again`. */
const bubbled = async (lang: Env["lang"], first: string, again: string) => {
  const env: Env = {
    settings: DEFAULTS, log() {}, patch: async () => "AA==", lang,
    detect: async () => ({ labels: [0, 1], boxes: [100, 100, 500, 300, 250, 150, 350, 200], scores: [0.9, 0.9] }),
    ocr: async (img, l) => { const text = img.width > 300 ? again : first; return { text: l === "auto" ? `${lang}\n${text}` : text, ruby: [] }; },
  };
  return (await analyzeImage(env, page(600))).regions.map((r) => r.src);
};

test("on a Latin page a reading whose words of 3+ letters hold 60% of its letters or less is read again over the bubble", async () => {
  expect(await bubbled("latin", "ABC DEF GH IJ", "ABCDEFGHIJKLMN")).toEqual(["ABCDEFGHIJKLMN"]); // 6 of 10 letters
  expect(await bubbled("latin", "ABC DEFG HI J", "ABCDEFGHIJKLMN")).toEqual(["ABC DEFG HI J"]); // 7 of 10
  expect(await bubbled("latin", "ABCDEFGHIJKLMNOP AB CD EF GH I", "ABCDEFGHIJKLMNOPQRSTUVWXYZABC")).toEqual(["ABCDEFGHIJKLMNOP AB CD EF GH I"]); // 16 of 25: 64%
});

test("on a Korean page a reading of one or two letters in a bubble is read again, three are kept", async () => {
  expect(await bubbled("korean", "아니", "아니 뭐야")).toEqual(["아니 뭐야"]);
  expect(await bubbled("korean", "아니요", "아니요 뭐야")).toEqual(["아니요"]);
});

test("the re-read replaces the reading only when it has more letters", async () => {
  expect(await bubbled("korean", "아", "니")).toEqual(["아"]);
  expect(await bubbled("korean", "아", "아니")).toEqual(["아니"]);
});

test("with no language voted a reading whose letters are under 30% Hangul is read as Latin", async () => {
  const final = async (text: string) => {
    const env: Env = { settings: DEFAULTS, log() {}, patch: async () => "AA==", detect: async () => ({ labels: [2], boxes: [100, 100, 300, 200], scores: [0.9] }), ocr: async (_i, l) => ({ text: l === "auto" ? "" : text, ruby: [] }) };
    return (await analyzeImage(env, page(600))).lang;
  };
  expect(await final("한".repeat(7) + "A".repeat(17))).toBe("latin"); // 7 of 24 letters: 29%
  expect(await final("한".repeat(8) + "A".repeat(18))).toBe("korean"); // 8 of 26: 31%
});

// A lone Hangul glyph read off lettering the recognizers cannot read (a jagged balloon of huge kana read as "렇") is no evidence of a language: the page keeps none, and so
// the background does not store Korean as the series language of a Japanese work.
test("with no language voted a reading under VOTE_LETTERS Hangul letters leaves the page without a language", async () => {
  const final = async (text: string) => {
    const env: Env = { settings: DEFAULTS, log() {}, patch: async () => "AA==", detect: async () => ({ labels: [2], boxes: [100, 100, 300, 200], scores: [0.9] }), ocr: async (_i, l) => ({ text: l === "auto" ? "" : text, ruby: [] }) };
    return (await analyzeImage(env, page(600))).lang;
  };
  expect(await final("렇")).toBeUndefined();
  expect(await final("L 국")).toBeUndefined();
  expect(await final("이거 너")).toBe("korean");
});

test("a page that reads no letter at all has no language, and keeps the series language when there is one", async () => {
  const lang = async (boxes: number[], series?: Lang) => {
    const env: Env = { settings: DEFAULTS, log() {}, lang: series, patch: async () => "AA==", detect: async () => ({ labels: boxes.map(() => 2), boxes, scores: boxes.map(() => 0.9) }), ocr: async () => ({ text: "", ruby: [] }) };
    return (await analyzeImage(env, page(600))).lang;
  };
  expect(await lang([])).toBeUndefined(); // nothing detected
  expect(await lang([100, 100, 300, 200])).toBeUndefined(); // nothing read
  expect(await lang([], "chinese")).toBe("chinese");
});

// A lone small box wholly inside the outer 15% of a strip is a stamp even when nothing repeats (a stamp cut by a chunk edge has no twin); the same box on a book page is lettering.
test("on a strip a lone box ending within 15% of the left edge, or starting within 15% of the right edge, is dropped", async () => {
  const sources = async (box: number[], height = 4000) => {
    let first = 1;
    const env: Env = { settings: DEFAULTS, log() {}, lang: "latin", patch: async () => "AA==", detect: async () => (first-- > 0 ? { labels: [2], boxes: box, scores: [0.9] } : { labels: [], boxes: [], scores: [] }), ocr: async (_i, l) => ({ text: l === "auto" ? "latin\nHELLO" : "HELLO", ruby: [] }) };
    return (await analyzeImage(env, page(height))).sources;
  };
  expect(await sources([10, 1000, 105, 1040])).toEqual([]); // right edge at 0.146 W
  expect(await sources([10, 1000, 111, 1040])).toEqual(["HELLO"]); // 0.154 W
  expect(await sources([616, 1000, 710, 1040])).toEqual([]); // left edge at 0.856 W
  expect(await sources([608, 1000, 710, 1040])).toEqual(["HELLO"]); // 0.844 W
  expect(await sources([10, 600, 100, 640], 1000)).toEqual(["HELLO"]); // 1.4 widths tall: a page
});

// --- lists, tables and labels of a window
type Box4 = [number, number, number, number];
/** A page of black lines of lettering, one per box (bars with blank columns between them). */
const inked = (lines: Box4[]) => page(600, lines.flatMap(([x1, y1, x2, y2]) => Array.from({ length: Math.ceil((x2 - x1) / 20) }, (_, i): [number, number, number, number, number] => [x1 + i * 20, y1, x1 + i * 20 + 4, y2, 0])));
/** What is read off `img` when the detector finds `found` (class 2) and a crop of it reads as `read` says. */
const readOf = async (img: Img, found: [Box4, number][], read: (crop: Img) => { text: string; weak?: true }) => {
  const env: Env = {
    settings: DEFAULTS, log() {}, patch: async () => "AA==",
    detect: async () => ({ labels: found.map(() => 2), boxes: found.flatMap(([b]) => b), scores: found.map(([, s]) => s) }),
    ocr: async (crop, l) => { const r = read(crop); return { ...r, text: l === "auto" ? `japanese\n${r.text}` : r.text, ruby: [] }; },
  };
  return await analyzeImage(env, img);
};

test("a box whose 3 or more widely spaced lines the detector also boxed one by one is a list of rows", async () => {
  const rows = async (gap: number, boxed = 3) => {
    const lines: Box4[] = [0, 1, 2].map((i) => [100, 100 + i * (30 + gap), 400, 130 + i * (30 + gap)]), whole: Box4 = [100, 100, 400, lines[2]![3]];
    const found: [Box4, number][] = [[whole, 0.45], ...lines.slice(0, boxed).map((l): [Box4, number] => [l, 0.2])];
    return (await readOf(inked(lines), found, () => ({ text: "そもそも" }))).regions.length;
  };
  expect(await rows(24)).toBe(3); // 0.8 of a line apart
  expect(await rows(21)).toBe(1); // 0.7: a paragraph's leading
  expect(await rows(30, 2)).toBe(1); // a line the detector did not box on its own
});

test("a free box whose every line reads as a label with its value is a table, read line by line", async () => {
  const img = inked([[100, 100, 240, 130], [100, 145, 240, 175]]); // under twice as wide as tall: not read line by line otherwise
  const sources = async (...lines: string[]) => (await readOf(img, [[[100, 100, 240, 175], 0.9]], (crop) => ({ text: crop.height < 60 ? lines.shift()! : "0 5\n1 0" }))).sources;
  expect(await sources("敏捷 10", "技量 15\nBE")).toEqual(["敏捷 10", "技量 15"]); // the whole box read as columns of digits; a sliver beside a line is left out
  expect(await sources("敏捷 10", "技量")).toEqual(["0 5\n1 0"]); // one line ends in no value
  expect(await sources("10", "15")).toEqual(["0 5\n1 0"]); // numbers without labels
});

test("splitting adjacent table columns keeps readings with their rows in top-edge order", async () => {
  const img = inked([[100, 100, 240, 130], [100, 145, 240, 175], [360, 105, 500, 135], [360, 150, 500, 180]]);
  const { regions } = await readOf(img, [[[100, 100, 240, 175], 0.9], [[360, 105, 500, 180], 0.9]],
    (crop) => ({ text: crop.height < 60 ? "敏捷 10" : "0 5\n1 0" }));
  expect(regions.map((r) => r.box.y1)).toEqual([100, 105, 145, 150]);
});

test("a row's edge is its lettering's, not that of a gauge running past the row", () => {
  const img = page(600, [[100, 90, 104, 185, 0], ...Array.from({ length: 6 }, (_, i): [number, number, number, number, number] => [120 + i * 20, 102, 124 + i * 20, 128, 0])]);
  expect(inkBox(img, { x1: 95, y1: 100, x2: 260, y2: 130 })).toEqual({ x1: 120, y1: 100, x2: 224, y2: 130 });
});

test("a label under the text floor is taken only beside a kept text of its size, on its row or column, and on a sure reading", async () => {
  const peer: Box4 = [300, 200, 364, 232];
  const sources = async (label: Box4, score = 0.25, reading: { text: string; weak?: true } = { text: "確認" }) =>
    // the ink stands clear of the boxes' edges, so the paper round both is one
    (await readOf(inked([peer, label].map(([x1, y1, x2, y2]): Box4 => [x1, y1 + 5, x2, y2 - 5])), [[peer, 0.45], [label, score]], (crop) => (crop.width > 88 ? reading : { text: "終了" }))).sources;
  const label: Box4 = [180, 200, 260, 232];
  expect((await sources(label)).sort()).toEqual(["確認", "終了"]);
  expect(await sources(label, 0.14)).toEqual(["終了"]); // under the weakest score counted
  expect(await sources([150, 200, 230, 232])).toEqual(["終了"]); // 70 px off: more than 2 of its heights
  expect(await sources([180, 218, 260, 250])).toEqual(["終了"]); // off the row, in no column
  expect(await sources([300, 260, 380, 292])).toEqual(["終了", "確認"]); // under it, left sides in line
  expect(await sources(label, 0.25, { text: "確認", weak: true })).toEqual(["終了"]); // unsure reading
  expect(await sources(label, 0.25, { text: "認" })).toEqual(["終了"]); // one letter
});
