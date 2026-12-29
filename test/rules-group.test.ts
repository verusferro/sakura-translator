// One behaviour test per grouping and unit rule of pipeline.ts that no other test file pins: which text boxes are one part, one balloon, one
// block, which read first, which are captions, how a unit is lettered. Synthetic images only (no fixture pages), no calls.
import { expect, test } from "bun:test";
import { analyzeImage, centreOn, sharePaper, type Env, type Img, type Unit } from "../src/pipeline";
import { DEFAULTS, PROVIDER_IDS, PROVIDERS, type Settings } from "../src/settings";

const settings: Settings = {
  ...DEFAULTS, provider: "clinepass", fallback: false,
  providers: Object.fromEntries(PROVIDER_IDS.map((id) => [id, { key: id === "clinepass" ? "test" : "", model: PROVIDERS[id].model }])) as Settings["providers"],
};
type Paint = [number, number, number, number, number][];
const page = (paint: Paint = [], width = 720, height = 600): Img => {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const [x1, y1, x2, y2, v] of paint) for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.fill(v, (y * width + x) * 4, (y * width + x) * 4 + 3);
  return { data, width, height };
};
type Det = { labels: number[]; boxes: number[]; scores: number[] };
const det = (...rows: [number, number, number, number, number][]): Det => ({ labels: rows.map((r) => r[4]), boxes: rows.flatMap((r) => r.slice(0, 4)), scores: rows.map(() => 0.9) });
/** An env whose OCR answers `text(crop)`; `lang` is the series language (absent: the page's own probe decides). */
const env = (d: Det, text: (img: Img, lang: string) => string, lang?: Env["lang"]): Env => ({
  settings, lang, log() {}, patch: async () => "AA==",
  shape: async (j) => new Uint8Array(j.crop.w * j.crop.h).fill(1), detect: async () => d,
  ocr: async (img, l) => { const t = text(img, l); return { text: l === "auto" ? `${lang ?? "japanese"}\n${t}` : t, ruby: [] }; },
});
/** Runs `fn` with the translator answering every item with `say(src)` (kind `kind`; English with CJK letters is no English, so the default spells each glyph's code point); returns what the requests carried. */
const replying = async (fn: () => Promise<void>, kind = "speech", say = (src: string) => `line of ${[...src].map((c) => c.codePointAt(0)).join(".")}`) => {
  const realFetch = globalThis.fetch, seen: { items: { id: number; src: string; run?: number; continues?: boolean }[] }[] = [];
  globalThis.fetch = (async (_i: unknown, init?: RequestInit) => {
    const body = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as (typeof seen)[number];
    seen.push(body);
    const content = JSON.stringify({ items: body.items.map((i) => ({ id: i.id, kind, en: say(i.src), same_as: null })), glossary_add: {} });
    return new Response(JSON.stringify({ data: { choices: [{ message: { content } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try { await fn(); } finally { globalThis.fetch = realFetch; }
  return seen;
};
const units = async (e: Env, img: Img): Promise<Unit[]> => (await analyzeImage(e, img)).translate({ previous: [], glossary: {} });

// Two bubbles of one balloon, the detector boxes overlapping, a vertical outline between their lettering with a neck of `neck` px in it.
const twoBubbles = (second: [number, number, number, number]) => det([100, 100, 260, 400, 0], [second[0] - 15, second[1] - 20, second[0] + 105, second[3] + 10, 0], [120, 120, 200, 380, 1], [...second, 1] as never);
const text = (img: Img) => (img.width < 60 ? "うふふふふ" : "そもそも");
// grey, not black: a mid-grey line is an outline to the paper test but not a frame side (see `FRAME_INK`)
const divider = (neck: number, at: number): Paint => [[210, 80, 214, at, 150], [210, at + neck, 214, 520, 150]];

// Columns of one sentence cut in two are one part while the paper round their lettering is one area when the outline between them is grown by
// SENTENCE_WALL: a neck 7 px wide in the outline joins them (7 > 2 * 3), one 6 px wide does not.
test("two aligned columns are one sentence through a neck of 7 px in the outline, two utterances through one of 6", async () => {
  const d = twoBubbles([225, 110, 255, 250]);
  expect((await analyzeImage(env(d, text), page(divider(7, 200)))).sources).toEqual(["うふふふふ\nそもそも"]);
  expect((await analyzeImage(env(d, text), page(divider(6, 200)))).sources.sort()).toEqual(["そもそも", "うふふふふ"].sort());
});

// Two utterances of one balloon whose columns are not alike (so no sentence) are still one balloon, one erase and one unit, when the paper round
// their lettering is one area with the outline grown by BALLOON_WALL: a neck 9 px wide in the divider joins them (9 > 2 * 4), one 8 px wide does not.
test("two bubbles are one balloon through a neck of 9 px in the divider, two balloons through one of 8", async () => {
  const d = twoBubbles([225, 300, 255, 440]);
  const frame: Paint = [[96, 96, 334, 99, 0], [96, 451, 334, 454, 0], [96, 96, 99, 454, 0], [331, 96, 334, 454, 0]], glyphs: Paint = [[150, 140, 160, 360, 0], [238, 310, 250, 420, 0]];
  const count = async (neck: number) => { let n = 0; await replying(async () => { n = (await units(env(d, text), page([...frame, ...glyphs, ...divider(neck, 330)]))).length; }); return n; };
  expect(await count(9)).toBe(1);
  expect(await count(8)).toBe(2);
});

// A column pair is one sentence only when the columns span alike (ALIGN_SPAN: the shorter's height is covered at least 80% by the other) and
// stand side by side (ALIGN_GAP: the space between them is under the narrower one's width). Staggered or distant columns are separate utterances.
test("columns that span alike and stand close are one part; staggered or distant ones are two", async () => {
  const run = async (second: [number, number, number, number]) => (await analyzeImage(env(det([100, 100, 330, 400, 0], [210, second[1] - 20, 390, second[3] + 10, 0], [120, 120, 200, 380, 1], [...second, 1] as never), text), page())).sources.length;
  expect(await run([225, 110, 255, 250])).toBe(1); // spans 120-250 against 110-250 of the shorter: aligned
  expect(await run([225, 280, 255, 420])).toBe(2); // 100 of 140 px shared: staggered
  expect(await run([280, 110, 310, 250])).toBe(2); // 80 px of space against a column 30 wide
});

// A text box of two columns or more is an utterance of its own, in each lobe of a peanut balloon, in each of two bubbles of one balloon or stacked in one bubble: one request item
// each, even where the two boxes stand side by side and span alike (it once joined them as one sentence, and a bubble's boxes whatever they were). Two single columns beside each
// other are one shout cut in two; a box another covers (the same lines found twice) joins it.
test("each text of two or more columns is a request item of its own, aligned or stacked, in one bubble or two; single columns beside each other and a box another covers join", async () => {
  const items = async (d: Det, read: (img: Img) => string) => (await replying(async () => { await units(env(d, read), page()); }))[0]!.items.map((i) => i.src).sort();
  const one = (img: Img) => (img.width < 60 ? "うふふふふ" : "そもそも"), two = (img: Img) => (img.width < 60 ? "うふ\nふふ" : "そも\nそも"), mixed = (img: Img) => (img.width < 60 ? "うふふふふ" : "そも\nそも");
  const lobes = (second: [number, number, number, number]) => det([100, 100, 330, 400, 0], [210, second[1] - 20, 390, second[3] + 10, 0], [120, 120, 200, 380, 1], [...second, 1] as never);
  expect(await items(lobes([225, 110, 255, 250]), one)).toHaveLength(1); // single columns, aligned
  expect(await items(lobes([225, 110, 255, 250]), two)).toHaveLength(2); // two columns each
  expect(await items(lobes([225, 110, 255, 250]), mixed)).toHaveLength(2); // one of them two
  const stacked = det([100, 100, 300, 520, 0], [120, 120, 280, 250, 1], [130, 290, 270, 440, 1]);
  expect(await items(stacked, (img) => (img.width > 150 ? "そもそも" : "うふふふふ"))).toHaveLength(2); // two boxes of one bubble, one above the other
  expect(await items(det([100, 100, 300, 520, 0], [120, 120, 280, 250, 1], [125, 125, 275, 245, 1]), two)).toHaveLength(1); // the same lines found twice
});

// Two texts of one balloon (the lobes) are two request items, never offered as a "continues" the translator may link away: a link puts the whole translation on the first item, which
// once translated only its own text and lost the second lobe's (Chainsaw Man p19). A reply that links one is defective: retried with the defect named, then each text has its own English.
test("a balloon's second text is no continuation: a reply linking it away is retried and both texts keep their English", async () => {
  const realFetch = globalThis.fetch, two = (img: Img) => (img.width < 60 ? "うふ\nふふ" : "そも\nそも");
  const d = det([100, 100, 260, 400, 0], [210, 90, 330, 260, 0], [120, 120, 200, 380, 1], [225, 110, 255, 250, 1]);
  const seen: { items: { id: number; continues?: boolean }[]; redo?: string[] }[] = [];
  globalThis.fetch = (async (_i: unknown, init?: RequestInit) => {
    const body = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as (typeof seen)[number];
    seen.push(body);
    const link = !body.redo; // first reply: the join that drops the second text
    const items = body.items.map((i, k) => ({ id: i.id, kind: "speech", en: k && link ? "" : `line ${i.id}`, same_as: k && link ? body.items[0]!.id : null }));
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items, glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const out = await units(env(d, two), page([[140, 140, 160, 360, 0], [238, 130, 250, 230, 0], [96, 86, 334, 89, 0], [96, 401, 334, 404, 0], [96, 86, 99, 404, 0], [331, 86, 334, 404, 0]]));
    expect(seen).toHaveLength(2);
    expect(seen[0]!.items).toHaveLength(2);
    expect(seen[0]!.items.some((i) => i.continues)).toBe(false);
    expect(seen[1]!.redo?.join()).toContain("same_as");
    expect(out).toHaveLength(1);
    expect(out[0]!.en).toContain("line 1"); expect(out[0]!.en).toContain("line 2");
  } finally { globalThis.fetch = realFetch; }
});

// Ink is a pixel whose three channels sum under PAPER_INK (mean 200): a light-grey fuzz line (190) stands for an outline, a pale one (230) is paper.
test("the paper test counts mid-grey lines as outlines and pale ones as paper", () => {
  const a = { x1: 10, y1: 10, x2: 40, y2: 90 }, b = { x1: 60, y1: 10, x2: 90, y2: 90 };
  expect(sharePaper(page([[48, 0, 52, 100, 190]], 200, 100), a, b, 3)).toBe(false);
  expect(sharePaper(page([[48, 0, 52, 100, 230]], 200, 100), a, b, 3)).toBe(true);
});

// Two rectangular caption boxes side by side overlap their frames; a straight dark line down the gap (the side of a frame, FRAME_INK: the three
// channels sum under 330, mean 110) at least FRAME_RUN px long (and a quarter of the shorter lettering) keeps them two parts. A shorter stroke or a
// lighter line is lettering or art, and the paper still joins them.
const sides = async (a: [number, number, number, number], b: [number, number, number, number], line: Paint) =>
  (await analyzeImage(env(det([a[0] - 20, a[1] - 20, 330, a[3] + 20, 0], [b[0] - 15, b[1] - 20, 390, b[3] + 10, 0], a.concat(1) as never, b.concat(1) as never), text), page(line))).sources.length;
test("a dark straight line down the gap keeps two caption boxes apart; a short stroke or a pale line does not", async () => {
  const tall: [[number, number, number, number], [number, number, number, number]] = [[120, 120, 200, 380], [225, 110, 255, 250]];
  expect(await sides(...tall, [[212, 90, 215, 240, 100]])).toBe(2); // 150 px, dark
  expect(await sides(...tall, [[212, 90, 215, 240, 130]])).toBe(1); // as long, but mean 130: not a frame line
  expect(await sides(...tall, [[212, 100, 215, 134, 100]])).toBe(1); // 34 px: under a quarter of the 140 px lettering
  expect(await sides(...tall, [[212, 100, 215, 136, 100]])).toBe(2); // 36 px
  const small: [[number, number, number, number], [number, number, number, number]] = [[120, 120, 200, 200], [225, 110, 255, 190]];
  expect(await sides(...small, [[212, 100, 215, 128, 100]])).toBe(1); // 28 px: over a quarter of 80 px lettering but under the 30 px floor
  expect(await sides(...small, [[212, 100, 215, 132, 100]])).toBe(2); // 32 px
});

// Manga order: boxes whose heights overlap (BAND_OVERLAP: by more than a quarter of the lower one's height) form a band read right to left, bands top
// to bottom. A Japanese page always reads so; a Chinese one only when more than half the boxes are tall (TALL_BOX: at least 1.6 times as high as wide),
// else in the detector's order (by top edge). The OCR answers a letter by the crop's width, so each box is known by its width.
const letter = (img: Img) => (img.width < 100 ? "あ" : img.width < 160 ? "い" : img.width < 200 ? "う" : "え");
const readsIn = (lang: Env["lang"]) => async (...boxes: [number, number, number, number][]) => (await analyzeImage(env(det(...boxes.map((b) => [...b, 2] as [number, number, number, number, number])), letter, lang), page([], 720, 720))).sources.join("");
const reads = readsIn("japanese"), readsZh = readsIn("chinese");
test("on a page of tall boxes the bands read right to left, each band below the last", async () => {
  // (x1, y1, x2, y2) widths 60 あ, 100 い, 140 う, 180 え
  const band1: [number, number, number, number][] = [[540, 20, 600, 300], [350, 40, 450, 320]], band2: [number, number, number, number][] = [[460, 380, 600, 680], [220, 400, 400, 700]];
  expect(await reads(...band1, ...band2)).toBe("あいうえ"); // by x alone the lower row's right box would come before the upper row's left one
});
test("a Chinese page of which exactly half the boxes are tall keeps the detector's order; more than half is read in bands", async () => {
  const left = [350, 20, 450, 340] as [number, number, number, number], right = [540, 40, 600, 360] as [number, number, number, number];
  const wide = [[100, 420, 400, 480], [420, 440, 570, 500]] as [number, number, number, number][];
  expect(await readsZh(left, right, ...wide)).toBe("いあえう"); // two of four: not more than half; left first by its top edge
  expect(await readsZh(left, right, wide[0]!)).toBe("あいえ"); // two of three
  expect(await reads(left, right, ...wide)).toBe("あいうえ"); // a Japanese page reads right to left whatever its boxes' shape
});
test("boxes that are neither tall nor wide (a title line of single characters) do not outvote the tall ones", async () => {
  const left = [350, 20, 450, 340] as [number, number, number, number], right = [540, 40, 600, 360] as [number, number, number, number];
  const squares = [[20, 420, 200, 600], [250, 420, 430, 600], [470, 420, 650, 600]] as [number, number, number, number][];
  expect(await readsZh(left, right, ...squares)).toBe("あいえええ"); // two tall of five boxes, but no box is wide: read in bands
  expect(await readsZh(left, right, ...squares, [100, 640, 400, 700], [420, 650, 640, 710])).toBe("いあえええええ"); // two tall, two wide: a tie, the detector's order
});
test("a Japanese page of squarish balloons is read panel by panel, right to left", async () => {
  // no box is tall or wide; the left panel's balloon (い) sits higher than the right panel's (あ)
  const right = [600, 200, 660, 270] as const, left = [100, 100, 200, 200] as const, d = det([...right, 2], [...left, 2]);
  const panels: Env["panels"] = async () => [{ x1: 380, y1: 20, x2: 700, y2: 700 }, { x1: 20, y1: 20, x2: 340, y2: 700 }];
  expect((await analyzeImage({ ...env(d, letter, "japanese"), panels }, page([], 720, 720))).sources.join("")).toBe("あい");
  expect((await analyzeImage({ ...env(d, letter, "chinese"), panels }, page([], 720, 720))).sources.join("")).toBe("いあ"); // a manhua of this shape may read left to right: by top edge
});
test("a Latin-script manga page uses its panels in the site's direction", async () => {
  const right = [500, 150, 640, 190] as const, left = [100, 40, 200, 80] as const;
  const d = det([...right, 2], [...left, 2]), panels: Env["panels"] = async () => [{ x1: 380, y1: 20, x2: 700, y2: 700 }, { x1: 20, y1: 20, x2: 340, y2: 700 }];
  const read = async (dir?: Env["dir"]) => (await analyzeImage({ ...env(d, (img) => img.width < 120 ? "HOLA" : "ADIOS", "latin"), panels, dir }, page([], 720, 720))).sources.join("");
  expect(await read()).toBe("ADIOSHOLA"); // right panel first by default
  expect(await read("ltr")).toBe("HOLAADIOS"); // a site set left to right reads the left panel first
});
test("a row of balloons with wide lines is no menu in Latin script: it reads from the right too", async () => {
  // the boxes of the Japanese menu row above: two wide ones level with each other, two squarish ones
  const d = det([280, 20, 360, 80, 2], [100, 96, 230, 146, 2], [340, 104, 510, 154, 2], [300, 250, 380, 310, 2]), panels: Env["panels"] = async () => [{ x1: 20, y1: 10, x2: 700, y2: 700 }];
  const said = (img: { width: number }) => (img.width < 110 ? "HOLA" : img.width < 160 ? "IZQUIERDA" : "DERECHA");
  expect((await analyzeImage({ ...env(d, said as never, "latin"), panels }, page([], 720, 720))).sources).toEqual(["HOLA", "DERECHA", "IZQUIERDA", "HOLA"]);
});
test("two boxes stacked in one band are read top to bottom, however a few px of their left edges compare", async () => {
  // a tall balloon on the right chains a title (う, 140 wide) and its description below (い, 100 wide, starting further right) into one band
  expect(await reads([600, 100, 660, 500], [200, 120, 340, 220], [230, 260, 330, 340])).toBe("あうい");
});
test("a tall balloon beside three rows keeps its place in the band; only a free box is a margin strip", async () => {
  const rows = [[600, 100, 660, 180], [600, 250, 660, 330], [600, 400, 660, 480]] as const, tall = [300, 90, 400, 620] as const;
  const d = det([280, 70, 420, 640, 0], [...tall, 1], ...rows.map((b) => [...b, 2] as [number, number, number, number, number]));
  expect((await analyzeImage(env(d, letter, "japanese"), page([], 720, 720))).sources.join("")).toBe("あああい"); // the right column, then the balloon
});
// A margin strip (a free ad or credit column down the page edge) overlaps the rows of panels it runs along: SPAN_ROWS (3) rows. It stands alone at its
// top edge and does not chain those rows into one band (which would read all of them right to left across the rows).
test("a margin strip down the page does not chain the rows of panels into one band", async () => {
  const strip = [20, 105, 80, 705] as [number, number, number, number]; // 60 x 600, 10 to 1: under MARGIN_STRIP's 12 (a 12 to 1 column is dropped before any reading, detection.test.ts)
  const row1 = [[540, 100, 600, 230], [350, 110, 450, 240]] as [number, number, number, number][], row2 = [[500, 330, 640, 460], [250, 340, 430, 470]] as [number, number, number, number][];
  const last = [300, 560, 380, 690] as [number, number, number, number];
  expect(await reads(...row1, strip, ...row2, last)).toBe("あいあうえい"); // row 1, the strip, row 2, the last box
  expect(await reads(...row1, strip, ...row2)).toBe("あういえあ"); // the strip overlaps only two stacked boxes: it chains both rows, read right to left
});
// Panels (Env.panels: the panel net's boxes) are read one after another, right to left in a row, rows top to bottom, each in bands
// of its own. Two panels side by side: by bands alone the right panel's lower balloon (い) would wait for the left panel's upper one (う), which is higher.
const panelBoxes = [{ x1: 380, y1: 20, x2: 700, y2: 700 }, { x1: 20, y1: 20, x2: 340, y2: 700 }];
test("two panels side by side are read one panel after the other, not band by band across both", async () => {
  const right = [[600, 40, 660, 200], [450, 330, 550, 500]] as [number, number, number, number][], left = [[180, 100, 320, 330], [60, 380, 240, 680]] as [number, number, number, number][];
  const readsOn = async (panels?: Env["panels"]) => { const e = env(det(...[...right, ...left].map((b) => [...b, 2] as [number, number, number, number, number])), letter, "japanese"); if (panels) e.panels = panels; return (await analyzeImage(e, page([], 720, 720))).sources.join(""); };
  expect(await readsOn(async () => panelBoxes)).toBe("あいうえ"); // right panel, then left panel
  expect(await readsOn()).toBe("あういえ"); // no panels: the bands, right panel's い after the left panel's う
});
test("a balloon in a small panel laid over a big one is read with the small one", async () => {
  // the big panel's balloons: あ on top, う at the bottom; the inset's い between them in height, and in both panels
  const d = det([500, 60, 640, 200, 2], [180, 300, 300, 420, 2], [480, 520, 640, 680, 2]), panels: Env["panels"] = async () => [{ x1: 20, y1: 20, x2: 700, y2: 700 }, { x1: 140, y1: 260, x2: 340, y2: 460 }];
  const said = (img: { width: number; height: number }) => (img.width < 170 ? "い" : img.width > 190 ? "う" : "あ");
  expect((await analyzeImage({ ...env(d, said as never, "japanese"), panels }, page([], 720, 720))).sources.join("")).toBe("あうい");
});
test("the short last window of a strip is read as the strip is, without panels; a page with no text asks for none", async () => {
  let calls = 0;
  const panels: Env["panels"] = async () => { calls++; return [{ x1: 380, y1: 20, x2: 700, y2: 700 }, { x1: 20, y1: 20, x2: 340, y2: 700 }]; };
  const d = det([500, 150, 640, 190, 2], [100, 40, 200, 80, 2]), said = (img: { width: number }) => (img.width < 120 ? "HOLA" : "ADIOS"), e = { ...env(d, said as never, "latin"), panels };
  const rows = { own: [0, 720] as [number, number], page: [0, 720] as [number, number] };
  expect((await analyzeImage(e, page([], 720, 720), { ...rows, strip: true })).sources.join("")).toBe("HOLAADIOS");
  expect(calls).toBe(0);
  expect((await analyzeImage(e, page([], 720, 720), { ...rows, strip: false })).sources.join("")).toBe("ADIOSHOLA");
  calls = 0;
  await analyzeImage({ ...env(det(), letter, "japanese"), lang: "japanese", panels }, page([], 720, 720));
  expect(calls).toBe(0);
});
// A failing panel net leaves the page in bands and logs once.
test("a failing panel net leaves the page in bands and logs once", async () => {
  const right = [[600, 40, 660, 200], [450, 330, 550, 500]] as [number, number, number, number][], left = [[180, 100, 320, 330], [60, 380, 240, 680]] as [number, number, number, number][], logs: string[] = [];
  const e = { ...env(det(...[...right, ...left].map((b) => [...b, 2] as [number, number, number, number, number])), letter, "japanese"), panels: async () => { throw new Error("net down"); }, log: (m: string) => logs.push(m) };
  expect((await analyzeImage(e, page([], 720, 720))).sources.join("")).toBe("あういえ");
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("panel net failed: net down");
});
// The panel net runs once per page and only on pages that read as manga, not strips or a horizontal Chinese page.
test("the panel net runs once per page and only on pages that use panels", async () => {
  let calls = 0;
  const panels: Env["panels"] = async () => { calls++; return []; }, d = det([600, 200, 660, 270, 2], [100, 100, 200, 200, 2]);
  await analyzeImage({ ...env(d, letter, "japanese"), panels }, page([], 720, 720));
  expect(calls).toBe(1);
  calls = 0;
  await analyzeImage({ ...env(d, letter, "japanese"), panels }, page([], 400, 1300));
  expect(calls).toBe(0); // a strip
  calls = 0;
  await analyzeImage({ ...env(d, letter, "chinese"), panels }, page([], 720, 720));
  expect(calls).toBe(0); // squarish boxes: a horizontal Chinese page
});
// The site's reading direction (`Env.dir`) decides the left/right order of vertical pages: bands and the panels of a row. "rtl" is what an unset direction already does here.
test("a site read left to right reads the bands and the panels of a vertical page left to right; right to left changes nothing", async () => {
  const band1: [number, number, number, number][] = [[540, 20, 600, 300], [350, 40, 450, 320]], band2: [number, number, number, number][] = [[460, 380, 600, 680], [220, 400, 400, 700]];
  const on = async (dir: Env["dir"], boxes: [number, number, number, number][], panels?: Env["panels"]) => { const e: Env = { ...env(det(...boxes.map((b) => [...b, 2] as [number, number, number, number, number])), letter, "japanese"), dir }; if (panels) e.panels = panels; return (await analyzeImage(e, page([], 720, 720))).sources.join(""); };
  expect(await on(undefined, [...band1, ...band2])).toBe("あいうえ");
  expect(await on("rtl", [...band1, ...band2])).toBe("あいうえ");
  expect(await on("ltr", [...band1, ...band2])).toBe("いあえう"); // each band left to right, bands still top to bottom
  const right = [[600, 40, 660, 200], [450, 330, 550, 500]] as [number, number, number, number][], left = [[180, 100, 320, 330], [60, 380, 240, 680]] as [number, number, number, number][];
  const panels: Env["panels"] = async () => panelBoxes;
  expect(await on(undefined, [...right, ...left], panels)).toBe("あいうえ");
  expect(await on("ltr", [...right, ...left], panels)).toBe("うえあい"); // the left panel first
});
test("a box joins a band only when it overlaps the band by more than a quarter of its own height", async () => {
  const left = [350, 20, 450, 340] as [number, number, number, number];
  expect(await reads(left, [540, 260, 600, 660])).toBe("いあ"); // 80 of 400 px: a new band, read after the first
  expect(await reads(left, [540, 220, 600, 620])).toBe("あい"); // 120 of 400 px: the same band, right to left
});

test("a box starting above the middle of the box that began the band is in that band, however tall it is", async () => {
  const short = [350, 100, 450, 140] as [number, number, number, number]; // 40 px high
  expect(await reads(short, [540, 115, 600, 400])).toBe("あい"); // starts 15 of 40 px down, overlapping less than a quarter of its own height
  expect(await reads(short, [540, 125, 600, 400])).toBe("いあ"); // 25 of 40 px down: a new band
});
test("two speech bubbles in one band overlap by a quarter of the shorter box, not only of the taller one", async () => {
  // The left bubble is 60 high and the right 180: their lettering overlaps 20 px (a third of the shorter box, an eighth of the taller).
  const d = det([330, 80, 480, 180, 0], [530, 125, 610, 335, 0], [340, 100, 460, 160, 1], [540, 140, 600, 320, 1]);
  expect((await analyzeImage(env(d, letter, "japanese"), page([], 720, 420))).sources.join("")).toBe("あい");
});
test("a wide horizontal page keeps its boxes' top-edge order", async () => {
  // Two wide captions (う) above and below two squarish boxes (い left, あ right): reading bands right to left puts あ before い.
  expect(await reads([200, 20, 360, 60], [100, 120, 220, 280], [300, 180, 360, 260], [200, 580, 360, 620])).toBe("ういあう");
});
test("a horizontal row reads left to right regardless of which box is a few px higher", async () => {
  // Two wide boxes (い left, う right) jittered around the same row; two squarish boxes make the frame horizontal.
  expect(await reads([280, 20, 360, 80], [100, 96, 230, 146], [340, 104, 510, 154], [300, 250, 380, 310])).toBe("あいうあ");
  expect(await reads([280, 20, 360, 80], [100, 104, 230, 154], [340, 96, 510, 146], [300, 250, 380, 310])).toBe("あいうあ");
});

// Free text grows over the rest of its block (growBlock), but past GROW_MAX (4) times its own area it was a list under a title line: the box stays.
test("a free line grows over the second line of its block, not over a block of five", async () => {
  const bars = (ys: number[]): Paint => ys.flatMap((y) => Array.from({ length: 50 }, (_, i): [number, number, number, number, number] => [100 + i * 10, y, 104 + i * 10, y + 30, 0]));
  const grown = async (ys: number[]) => { let h = 0; await replying(async () => { h = (await units(env(det([100, 100, 600, 130, 2]), () => "あいうえお", "japanese"), page(bars(ys))))[0]!.text!.y2 - 100; }); return h; };
  expect(await grown([100, 150])).toBeGreaterThan(60); // 80 px: 2.7 times the area
  expect(await grown([100, 150, 200])).toBe(30); // 130 px: 4.3 times
});

// Free lines on one flat surface that follow each other closely (a gap under the shorter line's height, columns overlapping by more than 30%) are
// "continues" items: the translator may link them. A line far below, or beside, is not.
const flags = async (second: [number, number, number, number]) => {
  const seen = await replying(async () => { await units(env(det([100, 100, 400, 130, 2], [...second, 2]), () => "SOME WORDS HERE", "latin"), page()); });
  return seen[0]!.items[1]!.continues === true;
};
test("a free line directly below another continues it; one far below or beside it does not", async () => {
  expect(await flags([100, 140, 400, 170])).toBe(true);
  expect(await flags([100, 200, 400, 230])).toBe(false); // 70 px below a 30 px line
  expect(await flags([380, 140, 680, 170])).toBe(false); // columns share 20 of 300 px
});

// Free text on a flat surface is a caption and may open a run; over busy art it is not.
test("free text on a flat surface is a caption (it takes part in a run), over busy art it is not", async () => {
  const busy = page();
  for (let y = 0; y < 600; y++) for (let x = 0; x < 720; x++) { const i = (y * 720 + x) * 4; busy.data[i] = busy.data[i + 1] = busy.data[i + 2] = (x * 17 + y * 31) % 256; }
  const runs = async (img: Img) => (await replying(async () => { await units(env(det([100, 100, 400, 130, 2], [100, 300, 400, 330, 2]), () => "SOME WORDS HERE", "latin"), img); }))[0]!.items.map((i) => i.run);
  expect(await runs(page())).toEqual([1, 1]);
  expect(await runs(busy)).toEqual([undefined, undefined]);
});

// A bubble's lettering area is the detector box shrunk by LAYOUT_INSET on every side: the room the lettering may use when no interior is known.
test("a bubble's lettering area lies inside its box by about an eighth on every side", async () => {
  let area: Unit["area"] | undefined;
  await replying(async () => { area = (await units(env(det([60, 60, 300, 200, 0], [100, 100, 240, 160, 1]), () => "あいうえお", "japanese"), page([[110, 110, 230, 150, 0]])))[0]!.area; });
  for (const share of [(area!.x1 - 60) / 240, (300 - area!.x2) / 240, (area!.y1 - 60) / 140, (200 - area!.y2) / 140]) { expect(share).toBeGreaterThan(0.1); expect(share).toBeLessThan(0.14); }
});

// Erased free text without a validated container may be lettered a little beyond its box: 8% of its width each side, 35% of its height up and down.
test("free text on a flat page is lettered in an area wider and taller than its box", async () => {
  let area: Unit["area"] | undefined;
  await replying(async () => { area = (await units(env(det([100, 100, 340, 160, 2]), () => "あいうえお", "japanese"), page([[110, 110, 330, 150, 0]])))[0]!.area; });
  expect((100 - area!.x1) / 240).toBeGreaterThan(0.05); expect((100 - area!.x1) / 240).toBeLessThan(0.11);
  expect((100 - area!.y1) / 60).toBeGreaterThan(0.25); expect((100 - area!.y1) / 60).toBeLessThan(0.45);
});

// The grown area is the room the paper leaves: a row beyond the lettering of which half or more is drawing (a band of art, a panel line, another text) ends it. The English was set up to the edge of such a band
// (ja-689426 p26: lettering touching the art above it). A row with less drawing (a neighbour's line, a speck of screentone) is passed. A band that does not reach the sides is no case: the block growth takes it for more lettering.
// The lettering keeps the air of a bubble's outline (`airFor`) off the art; the side the art does not reach keeps its growth.
test("free text is lettered only on the paper above it: a row of art over half its width ends the grown area", async () => {
  const area = async (to: number) => {
    let a: Unit["area"] | undefined;
    await replying(async () => { a = (await units(env(det([100, 100, 340, 160, 2]), () => "あいうえお", "japanese"), page([[110, 110, 330, 150, 0], [0, 0, to, 85, 0]])))[0]!.area; });
    return [a!.y1, a!.y2];
  };
  expect(await area(720)).toEqual([91, 181]); // the area stops 6 px (`airFor`) short of the band's edge at 85, the open side keeps its growth: 79 to 181 without the band
  expect(await area(250)).toEqual([91, 181]); // 64% of the lettering's width
  expect(await area(225)).toEqual([91, 181]); // 52%
  expect(await area(215)).toEqual([79, 181]); // 48%: not art, the area grows past it
  expect(await area(200)).toEqual([79, 181]); // 41%
});

// The growth is for text on flat paper: where the ring round the text is not flat (a white caption box beside black ground, Spy x Family p11 unit 8: the English grew 35% past the paper onto the ground) the area is the erase box.
test("free text whose surround is not flat is not lettered in a grown area", async () => {
  let area: Unit["area"] | undefined;
  const net = { maxSide: 512, run: async (j: { rgb: Uint8Array }) => new Uint8Array(j.rgb.length).fill(128) }; // the ring is not flat: only a net can rebuild it
  await replying(async () => { area = (await units({ ...env(det([100, 100, 340, 160, 2]), () => "あいうえお", "japanese"), inpaint: net }, page([[110, 110, 330, 150, 0], [0, 160, 720, 600, 13]])))[0]!.area; });
  expect((100 - area!.y1) / 60).toBeLessThan(0.2); // 35% would be 21 px
  expect((100 - area!.x1) / 240).toBeLessThan(0.05); // 8% would be 19 px
});

// A glow's tail made the detector box and the block growth taller than the lettering, whose English was centred low (es-112 p8 '삐약': box 1185-1329 over a face at 1201-1245).
test("the lettering area of a glow is moved to the middle row of the face, not resized or sideways, and stays on the page and off the art that ended it", () => {
  expect(centreOn({ x1: 539, y1: 1135, x2: 682, y2: 1379 }, { x1: 565, y1: 1201, x2: 645, y2: 1245 }, 0, 4000)).toEqual({ x1: 539, y1: 1101, x2: 682, y2: 1345 });
  expect(centreOn({ x1: 0, y1: 5, x2: 100, y2: 105 }, { x1: 10, y1: 0, x2: 50, y2: 40 }, 0, 4000)).toEqual({ x1: 0, y1: 0, x2: 100, y2: 100 }); // the top of the page stops the move
  // a band of art ended the grown area at 100 (`paperRoom`): the face's middle (130) would move it up to 90, into the art
  expect(centreOn({ x1: 0, y1: 100, x2: 100, y2: 181 }, { x1: 10, y1: 110, x2: 50, y2: 150 }, 100, 4000)).toEqual({ x1: 0, y1: 100, x2: 100, y2: 181 });
});

// A unit is a chat (left-aligned "name: message" lines) when the translator calls it chat and gives two lines, or calls it anything else and gives
// three, and at least half the lines start with a name of at most 24 characters and a colon.
const chat = async (kind: string, en: string) => {
  let out: Unit | undefined;
  await replying(async () => { out = (await units(env(det([60, 60, 300, 200, 0], [100, 100, 240, 160, 1]), () => "あいうえお", "japanese"), page([[110, 110, 230, 150, 0]])))[0]; }, kind, () => en);
  return { chat: out!.chat, en: out!.en };
};
test("a chat needs the lines to be named messages: how many lines, how many of them named, how long a name", async () => {
  const names = (length: number) => [1, 2, 3].map((k) => `${"N".repeat(length - 1)}${k}: hi`).join("\n");
  expect(await chat("chat", "A: hi\nB: yo")).toEqual({ chat: true, en: "A: hi\nB: yo" });
  expect((await chat("chat", "A: hi")).chat).toBe(false); // one line
  expect((await chat("speech", "A: hi\nB: yo")).chat).toBe(false); // an ordinary bubble needs three
  expect((await chat("speech", "A: hi\nB: yo\nC: sup")).chat).toBe(true);
  expect((await chat("speech", "A: hi\nlater\nB: yo\nbye")).chat).toBe(true); // 2 of 4 lines: half
  expect((await chat("speech", "hi\nA: b\nc")).chat).toBe(false); // 1 of 3
  expect((await chat("speech", names(24))).chat).toBe(true); // names of 24 characters
  expect((await chat("speech", names(25))).chat).toBe(false); // of 25
});

// A bulleted or numbered list stays one item per row (lettered like a chat): two lines or more start with a bullet or a number, and at least half of all its lines do.
test("a list keeps one item per row: how many items, how many of the lines marked", async () => {
  const list = "·Pads ×4\n·Clip (small)\n·Electrode";
  expect(await chat("speech", list)).toEqual({ chat: true, en: "• Pads ×4\n• Clip (small)\n• Electrode" }); // rows, not prose; the mark is a • and a space
  expect((await chat("speech", "· Pads\n・Clip\n●Electrode\n•  Plug")).en).toBe("• Pads\n• Clip\n• Electrode\n• Plug"); // whatever mark the translator used
  expect((await chat("speech", "1. Pads\n2) Clip")).en).toBe("1. Pads\n2) Clip"); // a number or a dash stays
  expect((await chat("speech", "- Pads\n- Clip")).en).toBe("- Pads\n- Clip");
  expect((await chat("speech", "·Pads ×4\nClip")).chat).toBe(false); // one item
  expect((await chat("speech", "·Pads ×4\n·Clip")).chat).toBe(true); // two
  expect((await chat("speech", "Needs:\n·Pads\n·Clip")).chat).toBe(true); // a title above (2 of 3)
  expect((await chat("speech", "·Pads\n·Clip\nthen\nthe\nrest")).chat).toBe(false); // 2 of 5
  expect((await chat("speech", "·Pads\n·Clip\nthen\nthe")).chat).toBe(true); // 2 of 4
  expect((await chat("speech", "1. Pads\n2) Clip")).chat).toBe(true); // numbered
  expect((await chat("speech", "Wait\n1000 times\nfor real")).chat).toBe(false); // a number is not an item mark
  expect((await chat("speech", "-W-wait!\n-No, don't!")).chat).toBe(false); // interrupted dialogue: a dash marks an item only with a space after it
  expect((await chat("speech", "1.5 times\n2.5 times")).chat).toBe(false); // a decimal is no number mark
});

// The translator sometimes writes an HTML line break inside a string or follows its object with more text: the longest valid JSON prefix is the answer.
test("a reply with <br/> inside a string and chatter after the object is still read", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_i: unknown, _init?: RequestInit) => {
    const content = 'Sure! {"items":[{"id":1,"kind":"speech","en":"time to <br/>be brave!","same_as":null}],"glossary_add":{}} hope that helps } {';
    return new Response(JSON.stringify({ data: { choices: [{ message: { content } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try { expect((await units(env(det([60, 60, 300, 200, 0], [100, 100, 240, 160, 1]), () => "あいうえお", "japanese"), page([[110, 110, 230, 150, 0]]))).map((u) => u.en)).toEqual(["time to be brave!"]); } finally { globalThis.fetch = realFetch; }
});
