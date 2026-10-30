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
  detect: async () => d,
  ocr: async (img, l) => { const t = text(img, l); return { text: l === "auto" ? `${lang ?? "japanese"}\n${t}` : t, ruby: [] }; },
});
/** Runs `fn` with the translator answering every item with `say(src)` (kind `kind`); returns what the requests carried. */
const replying = async (fn: () => Promise<void>, kind = "speech", say = (src: string) => `line of ${src}`) => {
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

// Vertical lettering is manga: on a page where more than half the boxes are tall (TALL_BOX: at least 1.6 times as high as wide), boxes whose heights
// overlap (BAND_OVERLAP: by more than a quarter of the lower one's height) form a band read right to left, bands top to bottom. Otherwise the
// detector's order (by top edge) stands. The OCR answers a letter by the crop's width, so each box is known by its width.
const letter = (img: Img) => (img.width < 100 ? "あ" : img.width < 160 ? "い" : img.width < 200 ? "う" : "え");
const reads = async (...boxes: [number, number, number, number][]) => (await analyzeImage(env(det(...boxes.map((b) => [...b, 2] as [number, number, number, number, number])), letter, "japanese"), page([], 720, 720))).sources.join("");
test("on a page of tall boxes the bands read right to left, each band below the last", async () => {
  // (x1, y1, x2, y2) widths 60 あ, 100 い, 140 う, 180 え
  const band1: [number, number, number, number][] = [[540, 20, 600, 300], [350, 40, 450, 320]], band2: [number, number, number, number][] = [[460, 380, 600, 680], [220, 400, 400, 700]];
  expect(await reads(...band1, ...band2)).toBe("あいうえ"); // by x alone the lower row's right box would come before the upper row's left one
});
test("a page of which exactly half the boxes are tall keeps the detector's order; more than half is read in bands", async () => {
  const left = [350, 20, 450, 340] as [number, number, number, number], right = [540, 40, 600, 360] as [number, number, number, number];
  const wide = [[100, 420, 400, 480], [420, 440, 570, 500]] as [number, number, number, number][];
  expect(await reads(left, right, ...wide)).toBe("いあえう"); // two of four: not more than half; left first by its top edge
  expect(await reads(left, right, wide[0]!)).toBe("あいえ"); // two of three
});
test("a box joins a band only when it overlaps the band by more than a quarter of its own height", async () => {
  const left = [350, 20, 450, 340] as [number, number, number, number];
  expect(await reads(left, [540, 260, 600, 660])).toBe("いあ"); // 80 of 400 px: a new band, read after the first
  expect(await reads(left, [540, 220, 600, 620])).toBe("あい"); // 120 of 400 px: the same band, right to left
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

// A glow's tail made the detector box and the block growth taller than the lettering, whose English was centred low (es-112 p8 '삐약': box 1185-1329 over a face at 1201-1245).
test("the lettering area of a glow is moved to the middle row of the face, not resized or sideways, and stays on the page", () => {
  expect(centreOn({ x1: 539, y1: 1135, x2: 682, y2: 1379 }, { x1: 565, y1: 1201, x2: 645, y2: 1245 }, 4000)).toEqual({ x1: 539, y1: 1101, x2: 682, y2: 1345 });
  expect(centreOn({ x1: 0, y1: 5, x2: 100, y2: 105 }, { x1: 10, y1: 0, x2: 50, y2: 40 }, 4000)).toEqual({ x1: 0, y1: 0, x2: 100, y2: 100 }); // the top of the page stops the move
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
