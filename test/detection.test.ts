// Region building in analyzeImage: crop margin, language vote, one balloon boxed twice, nested free boxes. Synthetic images only.
import { expect, test } from "bun:test";
import { analyzeImage, stylised, type Env, type Img } from "../src/pipeline";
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

// A big box's 15% margin reaches into a text box beside it (a logo's 34 px took in the banner above and the tagline below, which were read with it): a box the margin takes in whole is painted over with the crop's border colour.
test("an OCR crop's margin shows paper where a text box lies in it, and keeps the box's own ink", async () => {
  const dark = async (paint: [number, number, number, number, number][], boxes: number[]) => {
    let rows: number[] = []; // dark pixels per row of the 130 x 330 crop of the 100 x 300 box
    await analyzeImage(env({ labels: boxes.map(() => 2), boxes, scores: boxes.map(() => 0.9) }, (img) => {
      if (img.width === 130 && img.height === 330) rows = Array.from({ length: 330 }, (_, y) => { let n = 0; for (let x = 0; x < 130; x++) if (img.data[(y * 130 + x) * 4]! < 100) n++; return n; });
      return "そもそも";
    }), page(paint));
    return rows;
  };
  const own: [number, number, number, number, number] = [110, 200, 190, 220, 0]; // the box's own ink (crop rows 115-135)
  const near = [100, 100, 200, 400, 100, 402, 200, 412] as number[]; // a 10 px box 2 px below: all of it inside the 15 px margin
  const rows = await dark([own, [100, 402, 200, 412, 0]], near);
  expect(rows.slice(115, 135).every((n) => n === 80)).toBe(true); // the box's ink is kept
  expect(rows.slice(315).reduce((a, b) => a + b, 0)).toBe(0); // the neighbour's ink in the margin is gone
  const apart = await dark([own, [100, 402, 200, 440, 0]], [100, 100, 200, 400, 100, 402, 200, 440]); // 38 px tall: 13 of its 38 rows in the margin, it is not taken in
  expect(apart.slice(315).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
  const inside = await dark([own, [100, 392, 200, 416, 0]], [100, 100, 200, 400, 100, 392, 200, 416]); // 8 of its 24 rows lie in the box itself: that ink stays
  expect(inside.slice(307, 315).every((n) => n === 100)).toBe(true);
  expect(inside.slice(315).reduce((a, b) => a + b, 0)).toBe(0); // …and the rows in the margin go
});

// A title logo (pink and blue lettering in a swash) is boxed as text and as a bubble and read as a few of its words; lettering in one pen colour is text. Two saturated hues in the ink is a logo.
test("a box whose ink holds two saturated hues is a logo, dropped before any reading; one pen colour is text", async () => {
  const PINK: [number, number, number] = [240, 100, 130], BLUE: [number, number, number] = [20, 90, 170];
  const painted = (colours: [number, number, number][]) => {
    const img = page();
    colours.forEach((c, i) => { for (let y = 110; y < 190; y++) for (let x = 110 + i * 40; x < 140 + i * 40; x++) img.data.set([...c, 255], (y * img.width + x) * 4); });
    return img;
  };
  const box = { x1: 100, y1: 100, x2: 300, y2: 200 };
  expect(stylised(painted([PINK, BLUE]), box)).toBe(true);
  expect(stylised(painted([PINK, PINK]), box)).toBe(false);
  expect(stylised(painted([[0, 0, 0], [0, 0, 0]]), box)).toBe(false);
  expect(stylised(painted([[0, 0, 0], PINK]), box)).toBe(false); // black beside one colour: one hue
  expect(stylised(page(), box)).toBe(false); // no ink
  // a gradient (a rainbow-glow title) has two hues far apart too, but as many other hues between them: not a logo
  const rainbow = page();
  [[240, 60, 60], [240, 220, 40], [60, 220, 60], [40, 220, 220], [60, 60, 240], [220, 60, 220]].forEach((c, i) => { for (let y = 110; y < 190; y++) for (let x = 110 + i * 25; x < 135 + i * 25; x++) rainbow.data.set([...c, 255], (y * rainbow.width + x) * 4); });
  expect(stylised(rainbow, box)).toBe(false);
  // white or black lettering with one coloured line over coloured art (eleceed-es-8 p10): two hues, but most of the ink has none
  const art = painted([PINK, BLUE]);
  for (let y = 110; y < 190; y++) for (let x = 190; x < 265; x++) if (x < 215 || x >= 240) art.data.set([0, 0, 0, 255], (y * art.width + x) * 4);
  expect(stylised(art, box)).toBe(false);
  const seen: string[] = [];
  const det = { labels: [2, 0], boxes: [100, 100, 300, 200, 98, 98, 302, 202], scores: [0.9, 0.9] };
  await analyzeImage(env(det, () => { seen.push("read"); return "면"; }), painted([PINK, BLUE]));
  expect(seen).toEqual([]); // neither the text box nor the bubble is read
  await analyzeImage(env(det, () => { seen.push("read"); return "면"; }), painted([[0, 0, 0], [0, 0, 0]]));
  expect(seen.length).toBeGreaterThan(0);
  // a bubble that holds a text box of its own stays (a balloon drawn over coloured art is no logo): only the logo's box goes
  seen.length = 0;
  const own = painted([PINK, BLUE]);
  for (let y = 215; y < 245; y += 6) for (let x = 150; x < 250; x++) own.data.set([0, 0, 0, 255], (y * own.width + x) * 4);
  await analyzeImage(env({ labels: [2, 0, 2], boxes: [100, 100, 300, 200, 90, 90, 310, 260, 150, 210, 250, 250], scores: [0.9, 0.9, 0.9] }, (img) => { seen.push(`${img.width}x${img.height}`); return "そもそも"; }), own);
  expect([...new Set(seen)]).toEqual(["112x52"]); // only the bubble's own text box (100 x 40 and 6 px each side) is read: neither the logo's box nor the bubble round it
});

// A logo dropped before reading stays as drawn: a neighbouring line's erase, whose trace reaches 8 px past its own box, must not take the logo's ink.
test("a dropped logo is no neighbouring erase's to take", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: items.map((i) => ({ id: i.id, kind: "narration", en: "Hi", same_as: null })), glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const img = page(), PINK = [240, 100, 130], BLUE = [20, 90, 170];
    // the logo: pink and blue strokes, box y 100-150; the line: pink strokes below, box y 154-190 (its trace box reaches up to y 146, where the logo's pink strokes are its ink's colour)
    for (let y = 104; y < 148; y++) for (let x = 110; x < 290; x += 10) for (let dx = 0; dx < 4; dx++) img.data.set([...(x < 200 ? PINK : BLUE), 255], (y * img.width + x + dx) * 4);
    for (let y = 156; y < 186; y++) for (let x = 110; x < 290; x += 10) for (let dx = 0; dx < 4; dx++) img.data.set([...PINK, 255], (y * img.width + x + dx) * 4);
    const before = img.data.slice();
    const det = { labels: [2, 2], boxes: [100, 100, 300, 150, 100, 154, 300, 190], scores: [0.9, 0.9] };
    const units = await (await analyzeImage(env(det, () => "そもそも", "japanese"), img)).translate({ previous: [], glossary: {} });
    expect(units.map((u) => u.en)).toEqual(["Hi"]); // the line is translated, the logo not
    const same = (y: number) => [110, 111, 112, 113].every((x) => img.data[(y * img.width + x) * 4] === before[(y * img.width + x) * 4]);
    for (let y = 140; y < 148; y++) expect(same(y)).toBe(true); // the logo's pink stroke in the rows the trace box reaches
  } finally { globalThis.fetch = realFetch; }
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
    const content = JSON.stringify({ items: items.map((i) => ({ id: i.id, kind: "speech", en: `line of ${i.src === "うふふ♥" ? "ufufu" : "somosomo"}`, same_as: null })), glossary_add: {} });
    return new Response(JSON.stringify({ data: { choices: [{ message: { content } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const units = await analysis.translate({ previous: [], glossary: {} });
    expect(units).toHaveLength(1);
    expect(units[0]!.en).toBe("line of ufufu line of somosomo"); // reading order: the right column first
    expect(units[0]!.src).toBe("うふふ♥\nそもそも");
    expect(units[0]!.text!.x2 - units[0]!.text!.x1).toBeGreaterThan(100); // one erase over both columns
  } finally { globalThis.fetch = realFetch; }
});

// A publisher's margin strip (a Jump page's logo, issue number, blurb and release date are one detector box along the page edge) is no lettering of the story: never read, translated or erased.
test("a free box that fills half a book page's height and is 12 times as tall as wide is a margin strip, kept as drawn", async () => {
  const seen = async (det: Det, img: Img) => { const sizes: string[] = []; await analyzeImage(env(det, (c) => { sizes.push(`${c.width}x${c.height}`); return "そもそも"; }), img); return [...new Set(sizes)].sort(); };
  // 720 x 600 book page: the strip (40 x 500) and a box inside it go; a tall box under half the page height (24 x 240), a wide one (300 x 480) and one 11.8 times as tall as wide (50 x 590) are read
  const det = { labels: [2, 2, 2, 2, 2], boxes: [10, 20, 50, 520, 12, 100, 48, 150, 100, 20, 124, 260, 200, 20, 500, 500, 600, 5, 650, 595], scores: [0.9, 0.9, 0.9, 0.9, 0.9] };
  expect(await seen(det, page())).toEqual(["36x252", "390x545", "66x600"]);
  // the same strip inside a bubble's box is dialogue
  expect(await seen({ labels: [0, 2], boxes: [0, 10, 100, 540, 10, 20, 50, 520], scores: [0.9, 0.9] }, page())).toEqual(["52x512"]);
  // a webtoon strip (taller than 3 widths) has none: 100 x 1100 of 720 x 2200 is read
  const tall: Img = { data: new Uint8ClampedArray(720 * 2200 * 4).fill(255), width: 720, height: 2200 };
  expect(await seen({ labels: [2], boxes: [100, 100, 200, 1200], scores: [0.9] }, tall)).toContain("130x1130"); // (the page is cut in two windows, each gets the stub's box)
});

// A crop read in windows (a tall strip: logo, blurb, date) takes its text from the windows manga-ocr was sure of: the erase takes that lettering, not the logo the reading never saw.
test("an erase takes the lettering of the windows that were read, not the rest of the detector box", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: items.map((i) => ({ id: i.id, kind: "narration", en: "Hi", same_as: null })), glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const img = page();
    const ticks = (y1: number, y2: number) => { for (let y = y1; y < y2; y += 10) for (let x = 104; x < 126; x++) for (let dy = 0; dy < 4; dy++) img.data.set([0, 0, 0, 255], ((y + dy) * img.width + x) * 4); };
    ticks(110, 170); // the logo: in the box, outside the windows that were read
    ticks(210, 280); // the blurb: in the windows that were read
    const before = img.data.slice(), at = (y: number) => (y * img.width + 110) * 4;
    // box 100,100 to 129,390 (29 x 290: 0.48 of the page, so no margin strip); its crop starts at y 94: windows 100-200 of the crop are rows 194-294
    const det = { labels: [2], boxes: [100, 100, 129, 390], scores: [0.9] };
    const e: Env = { ...env(det, () => "そもそも", "japanese"), ocr: async (_i, l) => ({ text: l === "auto" ? "japanese\nそもそも" : "そもそも", ruby: [], span: [100, 200] }) };
    const units = await (await analyzeImage(e, img)).translate({ previous: [], glossary: {} });
    expect(units).toHaveLength(1);
    expect(units[0]!.text!.y1).toBeGreaterThanOrEqual(194);
    expect(units[0]!.text!.y2).toBeLessThanOrEqual(294);
    for (let y = 110; y < 170; y += 10) expect(img.data[at(y + 1)]).toBe(before[at(y + 1)]); // the logo's ticks stay
    expect(img.data[at(211)]).toBe(255); // the blurb's tick is gone
  } finally { globalThis.fetch = realFetch; }
});

// A region whose probe read another language than the page's keeps that reading when the page-language read finds less; its windows (`span`) come back with it.
test("a probe reading restored over the page-language read keeps the windows it was read in", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: items.map((i) => ({ id: i.id, kind: "narration", en: "Hi", same_as: null })), glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const img = page([[320, 120, 580, 140, 0], [320, 220, 580, 240, 0]]);
    for (let y = 210; y < 280; y += 10) for (let x = 104; x < 126; x++) for (let dy = 0; dy < 4; dy++) img.data.set([0, 0, 0, 255], ((y + dy) * img.width + x) * 4);
    // two Latin lines vote the page Latin; the tall column (crop rows 100-200 = page rows 194-294 read) is Japanese, and read as Latin it is one stray letter
    const det = { labels: [2, 2, 2], boxes: [300, 100, 600, 160, 300, 200, 600, 260, 100, 100, 129, 390], scores: [0.9, 0.9, 0.9] };
    const e: Env = {
      ...env(det, () => ""),
      ocr: async (i, l) => i.height > 3 * i.width ? (l === "auto" ? { text: "japanese\nそもそもそも", ruby: [], span: [100, 200] } : { text: "i", ruby: [] }) : { text: l === "auto" ? "latin\nHELLO THERE" : "HELLO THERE", ruby: [] },
    };
    const units = await (await analyzeImage(e, img)).translate({ previous: [], glossary: {} });
    const column = units.find((u) => u.box.x1 < 200)!;
    expect(column.text!.y1).toBeGreaterThanOrEqual(194);
    expect(column.text!.y2).toBeLessThanOrEqual(294);
  } finally { globalThis.fetch = realFetch; }
});

// The detector's box can stop a whole stroke short of a big glyph (ja-b3 p1: a 110 px て ends 37 px above its box, past the OCR crop's margin and the erase's glyph margin).
// Ink that reaches the edge of a crop or of the trace is taken for outline, and thick ink running on out of the lettering boxes is taken for art, so the recognizers never saw
// the glyph's top and the erase left it whole.
test("a text box in a bubble is grown over a big glyph it cuts: the crop holds the glyph whole and the erase takes it", async () => {
  const img = page(), width = img.width;
  const rect = (x1: number, y1: number, x2: number, y2: number, c: [number, number, number]) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) img.data.set([...c, 255], (y * width + x) * 4); };
  const dark = (x1: number, y1: number, x2: number, y2: number) => { let n = 0; for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) if (img.data[(y * width + x) * 4]! < 100) n++; return n; };
  rect(60, 20, 340, 580, [0, 0, 0]); rect(63, 23, 337, 577, [255, 175, 186]); // the balloon: a black outline round pink paper
  rect(100, 100, 335, 200, [0, 0, 0]); // the big glyph, 100 rows, its tip 2 px from the outline; the box starts 40 rows below its top
  for (const y of [240, 300, 360]) rect(180, y, 220, y + 30, [0, 0, 0]); // the small glyphs under it
  const topRow: number[] = [], sizes = new Set<string>();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind: "speech", en: "Eeh!", same_as: null }], glossary_add: {} }) } }] } }))) as typeof fetch;
  try {
    const e = env({ labels: [0, 1], boxes: [60, 20, 340, 580, 70, 140, 330, 420], scores: [0.9, 0.9] }, (crop) => { sizes.add(`${crop.width}x${crop.height}`); topRow.push([...Array(crop.width).keys()].filter((x) => crop.data[x * 4]! < 100).length); return "えええ"; });
    const units = await (await analyzeImage(e, img)).translate({ previous: [], glossary: {} });
    expect(units).toHaveLength(1);
    expect(topRow.length).toBeGreaterThan(0);
    expect([...sizes]).toEqual(["310x365"]); // the margin (15% of the detector's 260 px: 39) stays where the box did not grow; on the sides it grew on (top, right) it is the 6 px floor
    expect(Math.max(...topRow)).toBeLessThan(20); // only the balloon's outline lies in the top row of a crop: none is cut through the glyph
    expect(units[0]!.text!.y1).toBeLessThanOrEqual(100);
    expect(dark(100, 100, 335, 200)).toBe(0); // …and the erase took all of it
  } finally { globalThis.fetch = realFetch; }
});
