import "fake-indexeddb/auto";
import { expect, jest, test } from "bun:test";
import { cleaner } from "../src/clean";
import { inpaint, type Inpainter } from "../src/inpaint";
import { cachedModel, dropOtherModels, hasModel, idbStore, type ModelFile } from "../src/models";
import { openSurface, type Box, type Mask } from "../src/pixels";
import { ensureModel } from "../src/erase-status";
import { segmenter, type SegFn } from "../src/seg";
import { asFetch } from "./fetch-mock";

// ---- the windows of the glyph net ----
/** A net that calls the dark pixels of the picture it is given lettering, as the real one would for black letters on white. */
const darkNet = (seen: number[] = []) => segmenter(async (planes) => { seen.push(planes.length); return Float32Array.from({ length: 384 * 384 }, (_, i) => 1 - planes[i]! / 255); });
const region = (width: number, height: number, dark: Box[]) => {
  const rgb = new Uint8Array(width * height * 3).fill(255);
  for (const b of dark) for (let y = b.y1; y < b.y2; y++) rgb.fill(0, (y * width + b.x1) * 3, (y * width + b.x2) * 3);
  return { rgb, width, height };
};
const set = (m: Uint8Array, w: number) => { let n = 0, x1 = 1e9, y1 = 1e9, x2 = -1, y2 = -1; m.forEach((v, p) => { if (v) { n++; const x = p % w, y = (p - x) / w; x1 = Math.min(x1, x); x2 = Math.max(x2, x + 1); y1 = Math.min(y1, y); y2 = Math.max(y2, y + 1); } }); return { n, x1, y1, x2, y2 }; };

test("the glyph net reads a region of any shape in square windows and its letters come back where they were", async () => {
  // a small region is one window, scaled up; a long line and a long column are several, and a letter at either end or on a window's edge is found once
  for (const [w, h, windows] of [[90, 60, 1], [900, 100, 6], [100, 900, 6], [500, 400, 1]] as const) {
    const seen: number[] = [], letters: Box[] = [{ x1: 8, y1: 8, x2: 28, y2: 28 }, { x1: w - 28, y1: h - 28, x2: w - 8, y2: h - 8 }], j = region(w, h, letters);
    const m = await darkNet(seen)(j), got = set(m, w);
    expect([w, h, seen.length]).toEqual([w, h, windows]);
    expect(seen.every((n) => n === 3 * 384 * 384)).toBe(true);
    for (const [k, v] of Object.entries({ x1: 8, y1: 8, x2: w - 8, y2: h - 8 })) expect(Math.abs(got[k as "x1"] - v)).toBeLessThanOrEqual(1); // within a pixel of resampling
    expect(Math.abs(got.n - 800)).toBeLessThan(100);
  }
});

test("a region shrunk to the net's size comes back without a shift at its far edge", async () => {
  const w = 2000, h = 1998, got = set(await darkNet()(region(w, h, [{ x1: 400, y1: 1700, x2: 1600, y2: 1900 }])), w); // 1998 px become 384, not 383.6
  expect(Math.abs(got.y1 - 1700)).toBeLessThanOrEqual(1); expect(Math.abs(got.y2 - 1900)).toBeLessThanOrEqual(1);
});

// ---- the glyph net in the cleaner ----
const W = 400, H = 300, TEXT: Box = { x1: 100, y1: 100, x2: 300, y2: 180 };
/** Letters: six black bars in `TEXT`. `art`: short dark strokes on an uneven grey, between the letters too; else a plain white page. */
const LETTERS = Array.from({ length: 6 }, (_, i): Box => ({ x1: 110 + i * 32, y1: 110, x2: 122 + i * 32, y2: 170 }));
const scene = (art: boolean, tint = true) => {
  const data = new Uint8ClampedArray(W * H * 4).fill(255), dot = (x: number, y: number, v: number) => data.fill(v, (y * W + x) * 4, (y * W + x) * 4 + 3);
  if (art) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { dot(x, y, x % 32 < 4 && y % 20 < 12 ? 50 : 175 + ((x * 7 + y * 13) % 21)); if (tint) data[(y * W + x) * 4 + 2]! += (x + y) % 3 ? 6 : -12; } // the tint keeps it from being one surface
  for (const b of LETTERS) for (let y = b.y1; y < b.y2; y++) for (let x = b.x1; x < b.x2; x++) dot(x, y, 0);
  return data;
};
/** A net that calls everything in `letter` (page px) lettering, asked about a unit at `text`: it is given the text box and `by` px round it, as far as the page goes. */
const boxNet = (text: Box, letter: Box, by = 10): SegFn => async (j) => {
  const x0 = Math.max(0, text.x1 - by), y0 = Math.max(0, text.y1 - by);
  return Uint8Array.from({ length: j.width * j.height }, (_, i) => { const x = x0 + (i % j.width), y = y0 + Math.floor(i / j.width); return x >= letter.x1 && x < letter.x2 && y >= letter.y1 && y < letter.y2 ? 1 : 0; });
};
const PADDED: Box = { x1: TEXT.x1 - 12, y1: TEXT.y1 - 12, x2: TEXT.x2 + 12, y2: TEXT.y2 + 12 };
/** The true mask of the letters, as `SegFn`: the net told lettering from art. */
const exact: SegFn = async ({ rgb, width, height }) => Uint8Array.from({ length: width * height }, (_, i) => (rgb[i * 3]! < 30 ? 1 : 0));
const run = async (art: boolean, seg: SegFn | undefined) => {
  const data = scene(art), before = data.slice(), log: string[] = [], asked: [number, number][] = [], trace: Mask[] = [];
  const paint = async (j: { width: number; height: number }) => new Uint8Array(j.width * j.height * 3).fill(99);
  const net: Inpainter = { maxSide: 512, run: paint, lama: { maxSide: 512, run: paint, ...(seg && { seg: (j) => { asked.push([j.width, j.height]); return seg(j); } }) } };
  const c = cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [], net, trace, log: (m) => log.push(m) }), job = { text: TEXT, free: true };
  const traced = c.plan(job), plan = traced.out.rejected ? await c.rescue(job, traced) : traced, wanted = plan.art && plan.art.m.reduce((a, v) => a + v, 0);
  c.paint([plan]);
  const ok = await c.finish([plan]);
  const changed = new Uint8Array(W * H).map((_, p) => (data[p * 4] !== before[p * 4] ? 1 : 0));
  return { plan, ok, wanted, data, asked, log, trace, changed: set(changed, W) };
};
const letters = LETTERS.length * 12 * 60;

test("over art the hole is what the trace or the glyph net calls lettering and one pixel round it", async () => {
  // the net sees what the trace cannot: a pale stroke in the text box; and it misses the first bar, which the trace holds
  const pale = { x1: 120, y1: 173, x2: 280, y2: 178 }, seg: SegFn = async (j) => {
    const m = await exact(j), left = Math.min(...LETTERS.map((b) => b.x1)) - Math.round((TEXT.x1 + TEXT.x2 - j.width) / 2), top = pale.y1 - Math.round((TEXT.y1 + TEXT.y2 - j.height) / 2);
    return m.map((v, i) => { const x = i % j.width, y = (i - x) / j.width; return y >= top && y < top + 5 && x >= left + 10 && x < left + 170 ? 1 : x < left + 12 ? 0 : v; });
  };
  const r = await run(true, seg), at = (x: number, y: number) => r.data[(y * W + x) * 4];
  expect(r.wanted).toBeGreaterThan(0);
  expect(r.ok).toEqual([true]);
  for (const b of LETTERS) for (let y = b.y1; y < b.y2; y++) for (let x = b.x1; x < b.x2; x++) expect(at(x, y)).toBe(99);
  for (let x = pale.x1; x < pale.x2; x++) for (let y = pale.y1; y < pale.y2; y++) expect(at(x, y)).toBe(99);
  const painted = new Set(r.trace.flatMap((m) => [...m.m].flatMap((v, p) => (v ? [(m.y + ((p / m.w) | 0)) * W + m.x + (p % m.w)] : []))));
  r.data.forEach((v, i) => { if (i % 4 === 0 && v === 99) expect(painted.has(i / 4)).toBe(true); }); // the patch is cut to what was painted
  const b = r.plan.out.box; // the patch is no larger than this
  expect(r.changed.x1).toBeGreaterThanOrEqual(b.x1); expect(r.changed.y1).toBeGreaterThanOrEqual(b.y1); expect(r.changed.x2).toBeLessThanOrEqual(b.x2); expect(r.changed.y2).toBeLessThanOrEqual(b.y2);
  const [[w, h]] = r.asked as [[number, number]];
  expect(w).toBeLessThanOrEqual(200 + 24); expect(h).toBeLessThanOrEqual(80 + 24); // the text box and 12 px round it
});

test("art the edge of the glyph net's crop cuts through stays when the net takes it for lettering; lettering that runs past the text box goes", async () => {
  // a head whose top reaches into the text box and touches the letters; and a tail of the lettering, pale, that the trace misses and that reaches the crop's edge
  const head: Box = { x1: 150, y1: 169, x2: 250, y2: 215 }, tail: Box = { x1: 197, y1: 120, x2: 201, y2: 215 }, also = (b: Box): SegFn => async (j) => { const m = await exact(j), h = await boxNet(TEXT, b)(j); return m.map((v, i) => v | h[i]!); };
  const plain = await run(true, exact), art = await run(true, also(head)), long = await run(true, also(tail));
  for (let y = 176; y < 215; y++) for (let x = head.x1; x < head.x2; x++) if (x % 32 > 9 && x % 32 < 27) expect(art.data[(y * W + x) * 4]).toBe(plain.data[(y * W + x) * 4]!); // from 5 px under the letters on, and that far from the strokes of the art the trace takes too
  for (let y = 186; y < 189; y++) for (let x = head.x1; x < head.x2; x++) if (x % 32 > 4 && x % 32 < 31) expect(art.data[(y * W + x) * 4]).toBe(plain.data[(y * W + x) * 4]!); // outside the text box those strokes keep only themselves in the hole
  for (let y = 175; y < 188; y++) for (let x = tail.x1; x < tail.x2; x++) { expect(plain.data[(y * W + x) * 4]).not.toBe(99); expect(long.data[(y * W + x) * 4]).toBe(99); }
});

test("only the part of a hole that nothing can run through is plain surface, whatever art touches it", () => {
  const hole: Mask = { x: 100, y: 100, w: 60, h: 100, m: new Uint8Array(60 * 100).fill(1) }, black = 12;
  const page = (art: (x: number, y: number) => boolean, at = hole) => {
    const data = new Uint8ClampedArray(W * H * 4).fill(black);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (art(x, y)) data.fill(220, (y * W + x) * 4, (y * W + x) * 4 + 3);
    const { open, rgb } = openSurface(data, W, H, at, []), plain = (x: number, y: number) => open.m[(y - at.y) * at.w + x - at.x] === 1;
    open.m.forEach((v, p) => { if (v) expect(rgb[p * 3]).toBe(black); }); // filled with the surface, not with the art
    return { plain, share: open.m.reduce((n, v) => n + v, 0) / open.m.length };
  };
  expect(page(() => false).share).toBe(1);
  // two letters joined at the left, and a head that touches the lower one from below: round the upper one there is only black, at the lower one the net has to look
  const letters: Mask = { ...hole, m: hole.m.map((_, p) => +(p % 60 < 10 || p < 60 * 45 || p >= 60 * 55)) }, head = page((x, y) => y >= 200 && Math.hypot(x - 130, y - 225) < 30, letters);
  expect(head.plain(130, 120)).toBe(true); expect(head.plain(130, 197)).toBe(false);
  // a line that comes in on the left and goes out on the right runs under the hole
  const slant = (x: number) => 120 + (x - 100) / 2, line = page((x, y) => (x < 100 || x >= 160) && Math.abs(y - slant(x)) < 2);
  for (let x = 100; x < 160; x++) expect(line.plain(x, Math.round(slant(x)))).toBe(false);
  // so does a balloon's outline: met along itself only near its ends, but it bends less than a semicircle
  const curve = (x: number) => 175 - Math.sqrt(50 ** 2 - (x - 130) ** 2), outline = page((x, y) => (x < 100 || x >= 160) && Math.abs(Math.hypot(x - 130, y - 175) - 50) < 1.5 && y < 175);
  for (let x = 100; x < 160; x++) expect(outline.plain(x, Math.round(curve(x)))).toBe(false);
  expect(outline.plain(130, 195)).toBe(true);
  // the edge of the page says nothing about what lies beyond it, and does not stop the fill
  expect(page(() => false, { ...hole, x: 0, y: 0 }).share).toBe(1);
});

test("the net repaints only the lettering that stands on art; the rest of the unit is filled with its paper", async () => {
  const data = scene(false), art = LETTERS[3]!.x2 + 6, asked: string[] = []; // hatching under the last two bars and past them
  for (let y = 90; y < 190; y++) for (let x = art; x < 340; x++) if (data[(y * W + x) * 4]) data.fill((x * 5 + y * 3) % 23 < 9 ? 90 : 200, (y * W + x) * 4, (y * W + x) * 4 + 3);
  const as = (name: string, v: number) => async (j: { width: number; height: number }) => { asked.push(name); return new Uint8Array(j.width * j.height * 3).fill(v); };
  const c = cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [], net: { maxSide: 512, run: as("aot", 98), lama: { maxSide: 512, run: as("lama", 99), seg: exact } }, log() {} }), plan = c.plan({ text: TEXT, free: true });
  expect(plan.art).toBeTruthy();
  c.paint([plan]);
  expect(await c.finish([plan])).toEqual([true]);
  for (let y = 111; y < 169; y++) {
    for (const b of LETTERS.slice(0, 3)) for (let x = b.x1; x < b.x2; x++) expect(data[(y * W + x) * 4]).toBe(255);
    for (const b of LETTERS.slice(4)) for (let x = b.x1; x < b.x2; x++) expect(data[(y * W + x) * 4]).toBe(99);
  }
  expect(asked).toEqual(["lama"]); // chosen by the lettering's size (over 3000 px), not by what is left of it
});

test("a unit the net fails on is as it was drawn, the part already filled included", async () => {
  const data = scene(false), art = LETTERS[3]!.x2 + 6;
  for (let y = 90; y < 190; y++) for (let x = art; x < 340; x++) if (data[(y * W + x) * 4]) data.fill((x * 5 + y * 3) % 23 < 9 ? 90 : 200, (y * W + x) * 4, (y * W + x) * 4 + 3);
  const before = data.slice(), down = async () => { throw new Error("out of memory"); };
  const c = cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [], net: { maxSide: 512, run: down, lama: { maxSide: 512, run: down, seg: exact } }, log() {} }), plan = c.plan({ text: TEXT, free: true });
  c.paint([plan]);
  expect(await c.finish([plan])).toEqual([false]);
  expect(data).toEqual(before);
});

test("a stamp in the text box does not make the art behind it lettering", async () => {
  // the net marks one strip from inside the stamp to the crop's right edge: most of what is not the stamp's lies outside the text box
  const stamp: Box = { x1: 240, y1: 100, x2: 297, y2: 180 }, strip: Box = { x1: 250, y1: 172, x2: 330, y2: 180 }, page = async (seg: SegFn) => {
    const data = scene(true), paint = async (j: { width: number; height: number }) => new Uint8Array(j.width * j.height * 3).fill(99);
    const c = cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [stamp], net: { maxSide: 512, run: paint, lama: { maxSide: 512, run: paint, seg } }, log() {} }), plan = c.plan({ text: TEXT, free: true });
    c.paint([plan]); await c.finish([plan]);
    return data;
  };
  const strips: SegFn = async (j) => { const m = await exact(j), h = await boxNet(TEXT, strip)(j); return m.map((v, i) => v | h[i]!); };
  expect(await page(strips)).toEqual(await page(exact));
});

test("furigana the OCR found beside the lettering stays in the hole when the glyph net does not see it", async () => {
  const data = scene(true), ruby: Box = { x1: 336, y1: 112, x2: 342, y2: 118 }; // further from the text than the trace looks
  for (let y = ruby.y1; y < ruby.y2; y++) data.fill(120, (y * W + ruby.x1) * 4, (y * W + ruby.x2) * 4);
  const paint = async (j: { width: number; height: number }) => new Uint8Array(j.width * j.height * 3).fill(99);
  const c = cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [], net: { maxSide: 512, run: paint, lama: { maxSide: 512, run: paint, seg: exact } }, log() {} });
  const plan = c.plan({ text: TEXT, free: true, ruby: [ruby] });
  c.paint([plan]);
  await c.finish([plan]);
  for (let y = ruby.y1; y < ruby.y2; y++) for (let x = ruby.x1; x < ruby.x2; x++) expect(data[(y * W + x) * 4]).toBe(99);
});

test("without the glyph net's answer (absent, failing, or seeing nothing) the traced mask is repainted", async () => {
  const absent = await run(true, undefined);
  const failing = await run(true, async () => { throw new Error("ctm model is not downloaded yet"); });
  const blind = await run(true, async (j) => new Uint8Array(j.width * j.height));
  for (const r of [absent, failing, blind]) { expect(r.ok).toEqual([true]); expect(r.changed.n).toBe(absent.changed.n); expect(r.changed.n).toBeGreaterThan(letters); }
  expect(failing.log).toContain("inpaint: seg failed, traced mask kept: ctm model is not downloaded yet"); // the harness calls such a render invalid
  expect(blind.log.some((l) => l.includes("failed"))).toBe(false);
});

test("where the trace misses the pale half of the lettering, the glyph net completes it and plain paper is painted, not inpainted", async () => {
  const data = scene(false), shade = LETTERS.map((b) => ({ ...b, x1: b.x2, x2: b.x2 + 9 })); // each bar throws a shadow too pale for the trace, uneven like a print
  for (const b of shade) for (let y = b.y1; y < b.y2; y++) for (let x = b.x1; x < b.x2; x++) data.fill(y % 12 < 6 ? 238 : 246, (y * W + x) * 4, (y * W + x) * 4 + 3);
  const inked: SegFn = async ({ rgb, width, height }) => Uint8Array.from({ length: width * height }, (_, i) => (rgb[i * 3]! < 250 ? 1 : 0));
  const same = async (j: { rgb: Uint8Array }) => { throw new Error(`not for the inpainter: ${j.rgb.length}`); };
  const c = cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [], net: { maxSide: 512, run: same, lama: { maxSide: 512, run: same, seg: inked } }, log() {} }), plan = c.plan({ text: TEXT, free: true });
  expect(plan.art).toBeTruthy(); // the trace alone leaves the shadow in the ring round it: no plain surface
  c.paint([plan]);
  expect(await c.finish([plan])).toEqual([true]);
  expect(data.every((v, i) => i % 4 === 3 || v === 255)).toBe(true);
});

test("a plain fill takes the haze round the lettering up to the unit's box, never past it", async () => {
  const scenery = (haze?: Box) => {
    const data = scene(false);
    for (const b of LETTERS) for (let y = b.y1; y < b.y2; y++) for (let x = b.x2; x < b.x2 + 9; x++) data.fill(y % 12 < 6 ? 238 : 246, (y * W + x) * 4, (y * W + x) * 4 + 3); // shadows the trace misses: it is no plain fill by itself
    if (haze) for (let y = haze.y1; y < haze.y2; y++) for (let x = haze.x2 + 5; x < haze.x2 + 8; x++) data.fill(236, (y * W + x) * 4, (y * W + x) * 4 + 3);
    return data;
  };
  const run = async (j: { width: number; height: number }) => new Uint8Array(j.width * j.height * 3).fill(99), seg = boxNet(TEXT, PADDED); // letters up to the edge of the box
  const over = (data: Uint8ClampedArray) => cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [], net: { maxSide: 512, run, lama: { maxSide: 512, run, seg } }, log() {} }), job = { text: TEXT, free: true };
  const box = over(scenery()).plan(job).out.box, data = scenery(box), before = data.slice(), c = over(data), plan = c.plan(job);
  expect(plan.art).toBeTruthy(); expect(plan.out.box).toEqual(box);
  c.paint([plan]);
  await c.finish([plan]);
  expect(plan.art).toBeUndefined(); // it took the plain fill
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const inside = x >= box.x1 && x < box.x2 && y >= box.y1 && y < box.y2, i = (y * W + x) * 4; expect(data[i]).toBe(inside ? 255 : before[i]!); }
});

test("a stamp's ink that touches the edge of its box is no lettering: nothing is erased round it", async () => {
  const stamp: Box = { x1: 30, y1: 222, x2: 50, y2: 238 }, data = new Uint8ClampedArray(W * H * 4).fill(255), blank = async (j: { width: number; height: number }) => new Uint8Array(j.width * j.height * 3).fill(99);
  const seg = boxNet({ x1: 20, y1: 220, x2: 60, y2: 240 }, stamp, 12);
  const c = cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [stamp], net: { maxSide: 512, run: blank, lama: { maxSide: 512, run: blank, seg } }, log() {} }), job = { text: { x1: 20, y1: 220, x2: 60, y2: 240 }, free: true };
  expect((await c.rescue(job, c.plan(job))).out.rejected).toBeTruthy();
});

test("a glyph net that is busy too long leaves the unit as drawn instead of holding the page", async () => {
  jest.useFakeTimers();
  try {
    const never = () => new Promise<never>(() => {}), log: string[] = [], c = cleaner({ data: new Uint8ClampedArray(W * H * 4).fill(255), width: W, height: H }, { bubbles: [], ignore: [], net: { maxSide: 512, run: never, lama: { maxSide: 512, run: never, seg: never } }, log: (m) => log.push(m) });
    const job = { text: { x1: 20, y1: 220, x2: 60, y2: 240 }, free: true }, refused = c.plan(job), waiting = c.rescue(job, refused);
    jest.advanceTimersByTime(20_000);
    expect(await waiting).toEqual({ ...refused, late: true });
    expect(log).toEqual(["inpaint: the glyph net is busy, unit kept as drawn"]);
  } finally { jest.useRealTimers(); }
});

test("the hole over art reaches to the end of the lettering's glow, not only round the faces the net sees", async () => {
  const data = scene(true), near = (x: number, y: number) => Math.min(...LETTERS.map((b) => Math.hypot(Math.max(0, b.x1 - x, x - b.x2 + 1), Math.max(0, b.y1 - y, y - b.y2 + 1))));
  for (let y = 85; y < 195; y++) for (let x = 85; x < 315; x++) { const d = near(x, y), i = (y * W + x) * 4; if (d > 0 && d < 9) data.fill(Math.round(data[i]! * (d / 9)), i, i + 3); } // a dark blur, 9 px wide
  const faces: SegFn = async (j) => { const x0 = Math.max(0, TEXT.x1 - 12), y0 = Math.max(0, TEXT.y1 - 12); return Uint8Array.from({ length: j.width * j.height }, (_, i) => (near(x0 + (i % j.width), y0 + Math.floor(i / j.width)) === 0 ? 1 : 0)); };
  const run = async (j: { width: number; height: number }) => new Uint8Array(j.width * j.height * 3).fill(99);
  const c = cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [], net: { maxSide: 512, run, lama: { maxSide: 512, run, seg: faces } }, log() {} }), job = { text: TEXT, free: true }, traced = c.plan(job), plan = traced.out.rejected ? await c.rescue(job, traced) : traced; // as the pipeline does
  expect(plan.art).toBeTruthy();
  c.paint([plan]);
  await c.finish([plan]);
  for (let y = 95; y < 185; y++) for (let x = 95; x < 300; x++) if (near(x, y) < 8) expect(data[(y * W + x) * 4]).toBe(99);
});

test("in a bubble the hole does not grow into the outline, but takes the lettering that reaches it", async () => {
  // the bubble's box ends 3 px past the last bar: the pixel beside the bar is the outline's
  const data = scene(true, false), before = data.slice(), bubble: Box = { x1: 60, y1: 60, x2: 285, y2: 220 }, run = async (j: { width: number; height: number }) => new Uint8Array(j.width * j.height * 3).fill(99);
  const c = cleaner({ data, width: W, height: H }, { bubbles: [bubble], ignore: [], net: { maxSide: 512, run, lama: { maxSide: 512, run, seg: exact } }, log() {} }), plan = c.plan({ text: { ...TEXT, x2: 285 }, free: false, bubble, detected: bubble });
  expect(plan.art).toBeTruthy(); expect(plan.route!.interior).toBe(false);
  c.paint([plan]);
  await c.finish([plan]);
  let grown = 0;
  for (let y = 111; y < 169; y++) { expect(data[(y * W + 281) * 4]).toBeGreaterThan(50); expect(data[(y * W + 282) * 4]).toBe(before[(y * W + 282) * 4]!); grown += +(data[(y * W + 109) * 4] !== before[(y * W + 109) * 4]); }
  expect(grown).toBeGreaterThan(40); // the last bar is gone and the outline's pixel beside it stays; beside the first bar the hole did grow
});

test("the paper of a small balloon that shades into grey art is no glow: the art beyond it stays", async () => {
  // white between the letters, and round them the brightness of a real one by distance: the grown trace covers what stands out, but from the letters themselves it falls off like a glow
  const shades = [255, 255, 249, 214, 184, 163, 156, 152], block: Box = { x1: 110, y1: 110, x2: 232, y2: 140 }, ink = (x: number, y: number) => x >= block.x1 && x < block.x2 && y >= block.y1 && y < block.y2 && (x - block.x1) % 22 < 12;
  const data = scene(false), away = (x: number, y: number) => Math.hypot(Math.max(0, block.x1 - x, x - block.x2 + 1), Math.max(0, block.y1 - y, y - block.y2 + 1));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data.fill(ink(x, y) ? 0 : shades[Math.ceil(away(x, y))] ?? 120 + ((x * 7 + y * 13) % 61), (y * W + x) * 4, (y * W + x) * 4 + 3);
  const before = data.slice(), run = async (j: { width: number; height: number }) => new Uint8Array(j.width * j.height * 3).fill(99);
  const c = cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [], net: { maxSide: 512, run, lama: { maxSide: 512, run, seg: exact } }, log() {} }), plan = c.plan({ text: { x1: 109, y1: 109, x2: 233, y2: 141 }, free: true });
  expect(plan.art).toBeTruthy();
  c.paint([plan]);
  expect(await c.finish([plan])).toEqual([true]);
  let far = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; if (ink(x, y)) expect(data[i]).toBe(99); if (data[i] !== before[i]) far = Math.max(far, away(x, y)); }
  expect(far).toBeLessThan(4);
});

test("lettering on a flat surface needs no glyph net", async () => {
  const r = await run(false, exact);
  expect(r.asked).toEqual([]);
  expect(r.ok).toEqual([true]);
  expect(set(new Uint8Array(W * H).map((_, p) => (r.data[p * 4]! < 255 ? 1 : 0)), W).n).toBe(0);
});

test("lettering no trace finds is erased when the glyph net sees it, and stays as drawn when it does not", async () => {
  // a text box on art alone, where the traces find nothing: pale letters one level off the art, seen only by the net
  const bare = { x1: 20, y1: 220, x2: 60, y2: 240 };
  const flat = (seg: SegFn) => {
    const data = new Uint8ClampedArray(W * H * 4).fill(255), net: Inpainter = { maxSide: 512, run: async (j) => new Uint8Array(j.width * j.height * 3).fill(99), lama: { maxSide: 512, run: async (j) => new Uint8Array(j.width * j.height * 3).fill(99), seg } };
    return cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [], net, log() {} });
  };
  const job = { text: bare, free: true }, blind = flat(async (j) => new Uint8Array(j.width * j.height)), refused = blind.plan(job);
  expect(refused.out.rejected).toBeTruthy();
  expect((await blind.rescue(job, refused)).out.rejected).toBeTruthy();
  const sees = flat(boxNet(bare, { x1: 28, y1: 222, x2: 38, y2: 236 }, 12));
  const found = await sees.rescue(job, sees.plan(job));
  expect(found.out.rejected).toBeUndefined();
  expect(found.out.erased).toBe(true);
  expect(found.out.glyphH).toBe(16); // 14 rows seen, one more each side
  // through to the repaint, the net is asked once
  let asked = 0;
  const data = scene(false), blank = async (j: { width: number; height: number }) => new Uint8Array(j.width * j.height * 3).fill(99);
  const over = cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [], net: { maxSide: 512, run: blank, lama: { maxSide: 512, run: blank, seg: async (j) => { asked++; return exact(j); } } }, log() {} });
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (data[(y * W + x) * 4]! > 0) data.fill((x * 5 + y * 3) % 23 < 6 ? 60 : 150 + ((x * 7 + y * 13) % 40), (y * W + x) * 4, (y * W + x) * 4 + 3); // hatching as dark as the letters: the traces give up
  const hidden = { text: TEXT, free: true }, first = over.plan(hidden), again = first.out.rejected ? await over.rescue(hidden, first) : first;
  expect(first.out.rejected).toBeTruthy();
  over.paint([again]);
  expect(await over.finish([again])).toEqual([true]);
  expect(asked).toBe(1);
});

test("a pixel that both a LaMa and an AOT mask hold is LaMa's, whichever answers last", async () => {
  const square = (x: number, y: number, n: number): Mask => ({ x, y, w: n, h: n, m: new Uint8Array(n * n).fill(1) }), slow = (v: number, ms: number) => async (j: { width: number; height: number }) => { await Bun.sleep(ms); return new Uint8Array(j.width * j.height * 3).fill(v); };
  for (const [aot, lama] of [[0, 15], [15, 0]] as const) {
    const data = scene(false), r = await inpaint(data, W, H, [square(50, 50, 100), square(140, 140, 20)], { maxSide: 512, run: slow(10, aot), lama: { maxSide: 512, run: slow(99, lama) } }, [{ interior: false }, { interior: false }]);
    expect(r.failed.size).toBe(0);
    expect(data[(145 * W + 145) * 4]).toBe(99);
    expect(data[(155 * W + 155) * 4]).toBe(10);
  }
});

test("a neighbour's caption frame planned after the glyph net looked stays out of a rescued unit's hole", async () => {
  // the net calls the text box and 12 px round it lettering; the neighbour's frame crosses it
  const data = scene(true), frame: Box = { x1: 100, y1: 184, x2: 300, y2: 187 }, run = async (j: { width: number; height: number }) => new Uint8Array(j.width * j.height * 3).fill(99);
  const c = cleaner({ data, width: W, height: H }, { bubbles: [], ignore: [], net: { maxSide: 512, run, lama: { maxSide: 512, run, seg: boxNet(TEXT, PADDED, 12) } }, log() {} }), job = { text: TEXT, free: true }, before = data.slice();
  const plan = await c.rescue(job, c.plan(job)), other = { ...c.plan({ text: { x1: 10, y1: 250, x2: 30, y2: 270 }, free: true }), fills: [], planes: [], art: undefined, frame: [frame] };
  expect(plan.art).toBeTruthy();
  c.paint([plan, other]);
  await c.finish([plan]);
  expect(data[(150 * W + 150) * 4]).toBe(99);
  for (let y = frame.y1; y < frame.y2; y++) for (let x = frame.x1; x < frame.x2; x++) expect(data[(y * W + x) * 4]).toBe(before[(y * W + x) * 4]!);
});

test("inpaint sends a bubble's outline specks to AOT whatever their size", async () => {
  const calls: string[] = [], as = (name: string) => async (j: { rgb: Uint8Array }) => { calls.push(name); return j.rgb; };
  const m: Mask = { x: 50, y: 50, w: 100, h: 100, m: new Uint8Array(100 * 100).fill(1) };
  await inpaint(scene(false), W, H, [m], { maxSide: 512, run: as("aot"), lama: { maxSide: 512, run: as("lama") } }, [{ interior: true }]);
  expect(calls).toEqual(["aot"]);
});

// ---- the stored models ----
test("a model whose download stalls does not keep the next one from being stored", async () => {
  const bytes = Uint8Array.from([4, 5, 6]), sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), file = (name: string): ModelFile => ({ name, url: `https://models.test/${name}`, size: 3, sha256 }), shown: unknown[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = asFetch(async (url: string) => (url.endsWith("stalled") ? new Promise<Response>(() => {}) : new Response(bytes)));
  try {
    void ensureModel([file("stalled"), file("next")], (s) => shown.push(s));
    for (let i = 0; i < 100 && !(await hasModel(file("next"))); i++) await Bun.sleep(5);
  } finally { globalThis.fetch = real; }
  expect(await hasModel(file("next"))).toBe(true);
  expect(shown.at(-1)).toEqual({ state: "downloading", done: 3, total: 6 }); // only the bytes that came
});

test("a model that cannot be downloaded does not keep the next one from it", async () => {
  const bytes = Uint8Array.from([1, 2, 3]), sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), file = (name: string): ModelFile => ({ name, url: `https://models.test/${name}`, size: 3, sha256 }), seen: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = asFetch(async (url: string) => (url.endsWith("gone") ? new Response(null, { status: 404 }) : new Response(bytes)));
  try { await expect(ensureModel([file("gone"), file("there")], (s) => seen.push(s.state))).rejects.toThrow(/gone: HTTP 404/); } finally { globalThis.fetch = real; }
  expect([await hasModel(file("gone")), await hasModel(file("there"))]).toEqual([false, true]);
  expect([seen[0], seen.at(-1)]).toEqual(["downloading", "error"]); // told at once, not with the first bytes
});

test("models an update no longer uses are deleted from the disk, the ones in use stay", async () => {
  const bytes = Uint8Array.from([1, 2, 3]), sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), file = (name: string): ModelFile => ({ name, url: `https://models.test/${name}`, size: 3, sha256 });
  const real = globalThis.fetch;
  globalThis.fetch = asFetch(async () => new Response(bytes));
  try { for (const n of ["lama", "ctd"]) await cachedModel(file(n)); } finally { globalThis.fetch = real; }
  await idbStore.put("lama@an-older-pin", bytes);
  await dropOtherModels([file("lama"), file("ctm")]);
  expect(await Promise.all([hasModel(file("lama")), hasModel(file("ctd")), idbStore.has("lama@an-older-pin")])).toEqual([true, false, false]);
});
