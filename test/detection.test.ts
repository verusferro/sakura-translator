// Region building in analyzeImage: crop margin, language vote, one balloon boxed twice, nested free boxes. Synthetic images only.
import { expect, test } from "bun:test";
import { analyzeImage, type Env, type Img } from "../src/pipeline";
import { DEFAULTS, PROVIDER_IDS, PROVIDERS, type Settings } from "../src/settings";

const settings: Settings = {
  ...DEFAULTS, provider: "clinepass", fallback: false,
  providers: Object.fromEntries(PROVIDER_IDS.map((id) => [id, { key: id === "clinepass" ? "test" : "", model: PROVIDERS[id].model }])) as Settings["providers"],
};

const page = (paint: [number, number, number, number, number][] = []): Img => {
  const width = 720, height = 600, data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const [x1, y1, x2, y2, v] of paint) for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.fill(v, (y * width + x) * 4, (y * width + x) * 4 + 3);
  return { data, width, height };
};
type Det = { labels: number[]; boxes: number[]; scores: number[] };
const env = (det: Det, text: (img: Img, lang: string) => string, lang?: Env["lang"]): Env => ({
  settings, lang, log() {}, patch: async () => "AA==",
  detect: async () => det,
  ocr: async (img, l) => { const t = text(img, l); return { text: l === "auto" ? `japanese\n${t}` : t, ruby: [] }; },
});

// The detector's box can stop short of the lettering and OCR takes ink touching the crop edge for outline: the margin
// grows with the box (15% of its short side) instead of a fixed 6 px.
test("OCR crops carry a margin proportional to the box's short side", async () => {
  const sizes: [number, number][] = [];
  const e = env({ labels: [2], boxes: [100, 100, 200, 400], scores: [0.9] }, (img, l) => { sizes.push([img.width, img.height]); return "そもそも"; });
  await analyzeImage(e, page());
  expect(sizes.every(([w, h]) => w === 130 && h === 330)).toBe(true); // 100 + 2×15, 300 + 2×15
  expect(sizes.length).toBeGreaterThan(0);
  sizes.length = 0;
  await analyzeImage(env({ labels: [2], boxes: [100, 100, 130, 200], scores: [0.9] }, (img, l) => { sizes.push([img.width, img.height]); return "あ"; }), page());
  expect(sizes.every(([w]) => w === 42)).toBe(true); // a narrow box keeps the 6 px floor
});

// With the series language known, stray glyphs read off artwork must not overrule it; a real reading still does.
test("a one-glyph language probe does not overrule the series language", async () => {
  const det = { labels: [2], boxes: [100, 100, 300, 300], scores: [0.9] };
  const probe = (text: string): Env => ({ ...env(det, () => text, "latin"), ocr: async (_i, l) => ({ text: l === "auto" ? `korean\n${text}` : text, ruby: [] }) });
  expect((await analyzeImage(probe("한"), page())).lang).toBe("latin");
  expect((await analyzeImage(probe("안녕하세요"), page())).lang).toBe("korean");
  expect((await analyzeImage({ ...probe("한"), lang: undefined }, page())).lang).toBe("korean"); // nothing known: any reading counts
});

// One balloon the detector boxed twice (its spike or lobe holds lettering of another size) is one part; a second
// balloon's outline between the lettering keeps them apart.
test("overlapping bubbles are one part only while the paper between their lettering is connected", async () => {
  const det = { labels: [0, 0, 1, 1], boxes: [100, 100, 260, 400, 210, 90, 330, 260, 120, 120, 200, 380, 225, 110, 255, 250], scores: [0.9, 0.9, 0.9, 0.9] };
  const text = (img: Img) => (img.width < 60 ? "うふふふふ" : "そもそも");
  const glyphs: [number, number, number, number, number][] = [[140, 140, 160, 360, 0], [238, 130, 250, 230, 0]];
  expect((await analyzeImage(env(det, text), page(glyphs))).sources).toEqual(["うふふふふ\nそもそも"]);
  const outline: [number, number, number, number, number][] = [...glyphs, [210, 80, 214, 420, 0]];
  expect((await analyzeImage(env(det, text), page(outline))).sources.sort()).toEqual(["そもそも", "うふふふふ"].sort());
});

// A paragraph page: the detector boxes each line; growing a line to "the rest of its block" swallowed the next line's
// box, and the two nested as separate units.
test("a free line does not grow over another detected text box", async () => {
  // two lines of glyph-like ticks, 20 px apart (under the 1.2× line height growBlock bridges)
  const bars = [100, 150].flatMap((y) => Array.from({ length: 50 }, (_, i): [number, number, number, number, number] => [100 + i * 10, y, 104 + i * 10, y + 30, 0]));
  const e = env({ labels: [2, 2], boxes: [100, 100, 600, 130, 100, 150, 600, 180], scores: [0.9, 0.9] }, (img) => (img.height < 70 ? "あいうえお" : "かきくけこ"));
  const analysis = await analyzeImage(e, page(bars));
  expect(analysis.sources).toHaveLength(2);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_i: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    const content = JSON.stringify({ items: items.map((i) => ({ id: i.id, kind: "narration", en: `line ${i.id}`, same_as: null })), glossary_add: {} });
    return new Response(JSON.stringify({ data: { choices: [{ message: { content } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const units = await analysis.translate({ previous: [], glossary: {} });
    expect(units).toHaveLength(2);
    expect(units.every((u) => u.box.y2 - u.box.y1 < 60)).toBe(true); // each keeps its own line (grown, a box spanned both: ~80 px)
  } finally { globalThis.fetch = realFetch; }
});

// A wide box of Japanese is horizontal lines; the recognizer reads a block of tight lines as vertical columns (garbage).
// The lines are cut at the blank rows and read one by one; a lone line, or a box with art behind it, is read whole.
test("a wide CJK paragraph is read line by line", async () => {
  const ticks = (y: number) => Array.from({ length: 50 }, (_, i): [number, number, number, number, number] => [100 + i * 10, y, 104 + i * 10, y + 25, 0]);
  const lines = [100, 135, 170].flatMap(ticks);
  const text = (img: Img, l: string) => (l === "auto" ? "あいうえお" : img.height > 60 ? "縦縦\n縦縦" : `行${Math.round(img.height)}`);
  const e = env({ labels: [2], boxes: [100, 100, 600, 195], scores: [0.9] }, text, "japanese");
  const sources = (await analyzeImage(e, page(lines))).sources;
  expect(sources).toHaveLength(1);
  expect(sources[0]!.split("\n")).toHaveLength(3);
  expect(sources[0]).not.toContain("縦");
  const one = await analyzeImage(env({ labels: [2], boxes: [100, 100, 600, 125], scores: [0.9] }, text, "japanese"), page(ticks(100)));
  expect(one.sources).toEqual(["あいうえお"]); // one line: no split, its language probe's reading stands
});

// Two rectangular caption boxes side by side overlap their frames, so the paper between their lettering is connected,
// but the side of a frame (a straight dark line far longer than a glyph stroke) runs down the gap: two boxes, two parts.
test("a frame side between two overlapping bubbles keeps them separate", async () => {
  const det = { labels: [0, 0, 1, 1], boxes: [100, 100, 260, 400, 210, 90, 330, 260, 120, 120, 200, 380, 225, 110, 255, 250], scores: [0.9, 0.9, 0.9, 0.9] };
  const text = (img: Img) => (img.width < 60 ? "うふふふふ" : "そもそも");
  const glyphs: [number, number, number, number, number][] = [[140, 140, 160, 360, 0], [238, 130, 250, 230, 0]];
  const framed: [number, number, number, number, number][] = [...glyphs, [212, 90, 215, 240, 0]]; // a 150 px frame side, paper still connected round its ends
  expect((await analyzeImage(env(det, text), page(glyphs))).sources).toEqual(["うふふふふ\nそもそも"]);
  expect((await analyzeImage(env(det, text), page(framed))).sources.sort()).toEqual(["そもそも", "うふふふふ"].sort());
});

// The join is for one sentence cut in two. A part read first that already ends an utterance (♥, 。, ？) is a separate
// utterance in the same balloon: it keeps its own part.
test("a first column ending in ♥ is a separate utterance, not joined", async () => {
  const det = { labels: [0, 0, 1, 1], boxes: [100, 100, 260, 400, 210, 90, 330, 260, 120, 120, 200, 380, 225, 110, 255, 250], scores: [0.9, 0.9, 0.9, 0.9] };
  const glyphs: [number, number, number, number, number][] = [[140, 140, 160, 360, 0], [238, 130, 250, 230, 0]];
  const texts = (first: string) => (img: Img) => (img.width < 60 ? first : "そもそも");
  expect((await analyzeImage(env(det, texts("うふふ…")), page(glyphs))).sources).toEqual(["うふふ…\nそもそも"]);
  expect((await analyzeImage(env(det, texts("うふふ♥")), page(glyphs))).sources.sort()).toEqual(["そもそも", "うふふ♥"].sort());
});

// The balloon is decided once: the two utterances stay two items for the translator but are erased and lettered as one unit.
test("two utterances in one balloon are translated apart and come back as one unit", async () => {
  const det = { labels: [0, 0, 1, 1], boxes: [100, 100, 260, 400, 210, 90, 330, 260, 120, 120, 200, 380, 225, 110, 255, 250], scores: [0.9, 0.9, 0.9, 0.9] };
  const glyphs: [number, number, number, number, number][] = [[140, 140, 160, 360, 0], [238, 130, 250, 230, 0]];
  const outline: [number, number, number, number, number][] = [[96, 86, 334, 89, 0], [96, 401, 334, 404, 0], [96, 86, 99, 404, 0], [331, 86, 334, 404, 0]]; // the balloon's outline round both
  const analysis = await analyzeImage(env(det, (img) => (img.width < 60 ? "うふふ♥" : "そもそも")), page([...glyphs, ...outline]));
  expect(analysis.sources).toHaveLength(2);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_i: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number; src: string }[] };
    const content = JSON.stringify({ items: items.map((i) => ({ id: i.id, kind: "speech", en: `line of ${i.src}`, same_as: null })), glossary_add: {} });
    return new Response(JSON.stringify({ data: { choices: [{ message: { content } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const units = await analysis.translate({ previous: [], glossary: {} });
    expect(units).toHaveLength(1);
    expect(units[0]!.en).toBe("line of うふふ♥ line of そもそも"); // reading order: the right column first
    expect(units[0]!.src).toBe("うふふ♥\nそもそも");
    expect(units[0]!.text!.x2 - units[0]!.text!.x1).toBeGreaterThan(100); // one erase over both columns
  } finally { globalThis.fetch = realFetch; }
});
