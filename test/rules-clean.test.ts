import { expect, test } from "bun:test";
import { cleaner, haloMask, snapToSurface, traceLettering } from "../src/clean";
import { artMask, count, glyphMask, outlinedLetters } from "../src/pixels";
import { inpaint, segMask, seeThrough, type Inpainter, type Route } from "../src/inpaint";
import type { Box, Mask } from "../src/pixels";

// One behaviour test per cut-off of clean.ts and inpaint.ts that no other test pins. Each builds the smallest scene where the cut-off decides the result on both sides of it;
// neutralising or moving the constant (+-10%, off) makes its test fail (checked by mutating the constant in a copy, see cutoffs-P7Erase-E.md).
const WHITE: [number, number, number] = [255, 255, 255];
const rect = (x: number, y: number, w: number, h: number): Mask => ({ x, y, w, h, m: new Uint8Array(w * h).fill(1) });
const box = (x: number, y: number, w: number, h: number): Box => ({ x1: x, y1: y, x2: x + w, y2: y + h });
const page = (w: number, h: number) => new Uint8ClampedArray(w * h * 4).fill(200);
const route = (over: Partial<Route> = {}): Route => ({ text: box(10, 10, 60, 60), free: true, interior: false, flat: false, ...over });

// ---- haloMask ----
// A 6x6 lettering at (10,10) on a white 80x60 page, a faint ringing line below it; `away` pixels (beyond 8 px of the lettering) are set by `surface`.
const HW = 80, HH = 60, LETTERS = { x: 10, y: 10, w: 60, h: 40, m: (() => { const m = new Uint8Array(60 * 40); for (let y = 0; y < 6; y++) for (let x = 0; x < 6; x++) m[y * 60 + x] = 1; return m; })() };
const haloScene = (ring: { y: number; off: number; x1?: number; x2?: number }, surface: (x: number, y: number) => number = () => 0) => {
  const px = new Uint8ClampedArray(HW * HH * 4).fill(255), set = (x: number, y: number, off: number) => { for (let c = 0; c < 3; c++) px[(y * HW + x) * 4 + c] = 255 - off; };
  for (let y = 0; y < HH; y++) for (let x = 0; x < HW; x++) if (x < 2 || x >= 25 || y < 2 || y >= 25) set(x, y, surface(x, y)); // beyond 8 px of the lettering (10..15 grown by 8: 2..24)
  for (let x = ring.x1 ?? 12; x <= (ring.x2 ?? 40); x++) set(x, ring.y, ring.off);
  return px;
};
const grown = (px: Uint8ClampedArray) => haloMask(px, HW, LETTERS, WHITE, box(0, 0, HW, HH));
const taken = (g: Mask, x: number, y: number) => g.m[(y - g.y) * g.w + x - g.x] === 1;

test("the faint halo is taken only when 90% of the pixels away from the lettering are within 12 levels of the surface", () => {
  const away = (() => { let n = 0; for (let y = 0; y < HH; y++) for (let x = 0; x < HW; x++) if ((x < 2 || x >= 25 || y < 2 || y >= 25) && x >= 0 && y >= 0) n++; return n; })();
  // the share: a fixed share of the away pixels is 40 levels off (not flat), the rest exactly the surface
  const share = (offShare: number) => { const limit = Math.round(offShare * 100); return haloScene({ y: 18, off: 1 }, (x, y) => ((x * 7 + y * 13) % 100 < limit ? 40 : 0)); };
  const flatShare = (px: Uint8ClampedArray) => { let flat = 0; for (let y = 0; y < HH; y++) for (let x = 0; x < HW; x++) if ((x < 2 || x >= 25 || y < 2 || y >= 25) && 255 - px[(y * HW + x) * 4]! <= 12) flat++; return flat / away; };
  const mostly = share(0.07), partly = share(0.13);
  expect(flatShare(mostly)).toBeGreaterThan(0.9 + 0.01);
  expect(flatShare(partly)).toBeLessThan(0.9 - 0.01);
  expect(taken(grown(mostly), 40, 18)).toBe(true); // flat enough: the ringing line is the lettering's halo
  expect(grown(partly)).toBe(LETTERS); // not flat enough: nothing is added
  // the level: the whole surface 11 levels off is flat, 13 levels off is not
  expect(taken(grown(haloScene({ y: 18, off: 1 }, () => 11)), 40, 18)).toBe(true);
  expect(grown(haloScene({ y: 18, off: 1 }, () => 13))).toBe(LETTERS);
});

test("the halo takes pixels 1 to 30 levels off the surface chained to the lettering through gaps of up to 3 px, never the surface itself or a dark stroke", () => {
  // off 30 joins, off 31 does not; the exact surface (off 0) never joins whatever its reach; a line 3 px away (2 empty rows) joins, 4 px away does not
  expect(taken(grown(haloScene({ y: 18, off: 30 })), 40, 18)).toBe(true);
  expect(taken(grown(haloScene({ y: 18, off: 31 })), 40, 18)).toBe(false);
  const plain = grown(haloScene({ y: 18, off: 1 }));
  expect(taken(plain, 20, 22)).toBe(false); // surface, 7 px from the lettering
  expect(plain.m.reduce((a, v) => a + v, 0)).toBe(36 + 29); // the lettering and the ringing line x 12..40, y 18, nothing else
  expect(plain.m[(18 - 10) * 60 + 40 - 10]).toBe(1); // the line at row 18: 3 px from the lettering's last row 15
  expect(taken(grown(haloScene({ y: 19, off: 1 })), 40, 19)).toBe(false); // 4 px away: not chained
});

// ---- the erase mask's growth: DILATE_SHARE, DILATE_MIN, DILATE_MAX ----
// A 5 px wide bar `lh` tall on lightly textured art (the surround is neither flat nor smooth, so the unit goes to the net): the planned mask is the bar grown by `r` on each side.
const grownBy = (lh: number) => {
  const w = 200, h = lh + 100, art = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) art[(y * w + x) * 4 + c] = 180 + ((x * 7 + y * 13) % 21) - 10;
  for (let y = 30; y < 30 + lh; y++) for (let x = 90; x < 95; x++) for (let c = 0; c < 3; c++) art[(y * w + x) * 4 + c] = 20;
  const net = { maxSide: 512, run: async (j: { rgb: Uint8Array }) => new Uint8Array(j.rgb.length) };
  const c = cleaner({ data: art, width: w, height: h }, { bubbles: [], ignore: [], log() {}, net });
  const p = c.plan({ text: { x1: 78, y1: 26, x2: 107, y2: 34 + lh }, free: true }), m = p.art!;
  let x1 = 1e9, x2 = -1;
  for (let q = 0; q < m.m.length; q++) if (m.m[q]) { const x = m.x + (q % m.w); x1 = Math.min(x1, x); x2 = Math.max(x2, x); }
  return { left: 90 - x1, right: x2 - 94, glyphH: p.out.glyphH };
};

test("the erase mask grows by a tenth of the lettering's height, rounded, at least 1 and at most 4 px", () => {
  expect(grownBy(4)).toEqual({ left: 1, right: 1, glyphH: 4 }); // 0.4 rounds to 0: the floor of 1 px
  expect(grownBy(20).left).toBe(2);
  expect(grownBy(24).left).toBe(2); // 2.4 -> 2 (a share of 0.11 would give 3)
  expect(grownBy(25).left).toBe(3); // 2.5 -> 3 (a share of 0.09 would give 2)
  expect(grownBy(30).left).toBe(3);
  expect(grownBy(50).left).toBe(4); // 5 px wanted: capped at 4
  expect(grownBy(100).left).toBe(4);
});

// ---- inpaint.ts ----
test("an AOT crop keeps 32 px of real context and is at least 128 px, a multiple of 8; a LaMa crop 48 px and 192 px, a multiple of 16", async () => {
  const w = 700, h = 700, sizes: string[] = [], mk = (tag: string) => async (j: { width: number; height: number; rgb: Uint8Array }) => { sizes.push(`${tag} ${j.width}x${j.height}`); return j.rgb; };
  const net: Inpainter = { maxSide: 512, run: mk("aot"), lama: { maxSide: 512, run: mk("lama") } };
  await inpaint(page(w, h), w, h, [rect(300, 300, 20, 20)], net, [route({ interior: true })]); // 20 + 2 x 32 = 84: the 128 floor
  await inpaint(page(w, h), w, h, [rect(300, 300, 100, 100)], net, [route({ interior: true })]); // 100 + 64 = 164 -> 168
  await inpaint(page(w, h), w, h, [rect(300, 300, 60, 60)], net, [route()]); // 60 + 96 = 156: the 192 floor
  await inpaint(page(w, h), w, h, [rect(300, 300, 105, 105)], net, [route()]); // 105 + 96 = 201 -> 208
  expect(sizes).toEqual(["aot 128x128", "aot 168x168", "lama 192x192", "lama 208x208"]);
});

test("a page narrower than 72 px cannot be inpainted, one 72 px wide can", async () => {
  const net: Inpainter = { maxSide: 512, run: async (j) => j.rgb };
  const tight = await inpaint(page(71, 200), 71, 200, [rect(10, 10, 20, 20)], net); // the crop is the page, floored to a multiple of 8: 64
  expect([...tight.failed]).toEqual([0]);
  expect(tight.errors[0]).toMatch(/page too small/);
  const ok = await inpaint(page(72, 200), 72, 200, [rect(10, 10, 20, 20)], net);
  expect(ok.failed.size).toBe(0);
});

test("a see-through caption is a pixel mask covering 40% up to, not including, 90% of its text box", () => {
  const text = box(0, 0, 100, 100), at = (n: number) => seeThrough({ text, free: false, interior: false, flat: false }, n);
  expect([3900, 4000, 8900, 9000].map(at)).toEqual([false, true, true, false]);
});

test("the glyph net's probability counts from 128 of 255 (above the midpoint)", async () => {
  const w = 400, h = 400, text = box(100, 100, 100, 100), keep = rect(100, 100, 100, 80);
  const at = (level: number) => async (j: { width: number; height: number }) => new Uint8Array(j.width * j.height).fill(level);
  expect((await segMask(page(w, h), w, h, text, keep, at(127)))!.m.reduce((a, v) => a + v, 0)).toBe(0);
  expect((await segMask(page(w, h), w, h, text, keep, at(128)))!.m.reduce((a, v) => a + v, 0)).toBe(100 * 80);
});

// ---- cleaner decisions ----
test("a detected bubble takes the local-contrast mask as lettering only under 45% of its text box, free text at any share", () => {
  // a comb of dark teeth on a spine across lightly textured art: no glyph trace takes it, the local-contrast mask does; `th` x `tw` set the share of the text box it covers
  const w = 200, h = 120, text = { x1: 60, y1: 40, x2: 140, y2: 80 }, bubble = { x1: 40, y1: 30, x2: 160, y2: 90 };
  const comb = (th: number, tw: number) => {
    const art = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) art[(y * w + x) * 4 + c] = 180 + ((x * 7 + y * 13) % 21) - 10;
    const dark = (x: number, y: number) => { for (let c = 0; c < 3; c++) art[(y * w + x) * 4 + c] = 20; };
    for (let x = 40; x < 160; x++) for (let y = 44; y < 47; y++) dark(x, y);
    for (let x = 58; x < 142; x++) if ((x - 58) % 12 < tw) for (let y = 44; y < 44 + th; y++) dark(x, y);
    return art;
  };
  const net = { maxSide: 512, run: async (j: { rgb: Uint8Array }) => j.rgb };
  const shareOf = (art: Uint8ClampedArray) => count(artMask(art, w, h, text, [180, 180, 180], [])!.mask.m) / ((text.x2 - text.x1) * (text.y2 - text.y1));
  const under = comb(24, 4), over = comb(28, 4); // 0.426 and 0.478
  expect(shareOf(under)).toBeLessThan(0.45 * 0.97);
  expect(shareOf(over)).toBeGreaterThan(0.45 * 1.05);
  const plan = (art: Uint8ClampedArray, free: boolean) => cleaner({ data: art.slice(), width: w, height: h }, { bubbles: free ? [] : [bubble], ignore: [], log() {}, net }).plan(free ? { text, free } : { text, free, bubble }).out;
  expect(plan(under, false).rejected).toBeUndefined();
  expect(plan(over, false).rejected).toBeDefined();
  expect(plan(over, true).rejected).toBeUndefined();
});

test("an untraced lettering is lettered in black on a surface lighter than 128 and white on a darker one", () => {
  // a flat bubble with nothing written in the text box: no trace, no ink, so the pen is a guess from the surface
  const penOn = (paper: number) => {
    const w = 192, h = 160, data = new Uint8ClampedArray(w * h * 4).fill(255);
    for (let y = 23; y < 137; y++) for (let x = 23; x < 169; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = paper;
    return cleaner({ data, width: w, height: h }, { bubbles: [], ignore: [], log() {} }).plan({ text: { x1: 50, y1: 50, x2: 140, y2: 90 }, free: false, bubble: { x1: 20, y1: 20, x2: 172, y2: 140 } }).out.fg;
  };
  expect([100, 127, 129, 160].map(penOn)).toEqual([[255, 255, 255], [255, 255, 255], [0, 0, 0], [0, 0, 0]]);
});

test("the faces-and-outline trace replaces the plain trace only when it finds more than twice its pixels, and only on a surround that is not flat", () => {
  // white faces in a black outline: the plain trace takes the outline ring alone, the retry takes faces and outline; sw = face width, ol = outline width set the ratio of the two counts
  const w = 220, h = 320, text = { x1: 80, y1: 30, x2: 136, y2: 272 }, padded = { x1: 72, y1: 22, x2: 144, y2: 280 };
  const lettering = (sw: number, ol: number) => {
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    const fill = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v; };
    const faces: [number, number, number, number][] = [[100, 40, 100 + sw, 90], [100, 100, 100 + sw, 150], [100, 160, 124, 160 + sw], [100, 200, 100 + sw, 260]];
    for (const [x1, y1, x2, y2] of faces) fill(x1 - ol, y1 - ol, x2 + ol, y2 + ol, 0);
    for (const [x1, y1, x2, y2] of faces) fill(x1, y1, x2, y2, 255);
    return data;
  };
  const faceTaken = (sw: number, ol: number, flat: number) => {
    const t = traceLettering(lettering(sw, ol), w, h, text, padded, WHITE, [], flat, false, false)!, x = 100 + (sw >> 1), y = 65;
    return t.mask.m[(y - t.mask.y) * t.mask.w + x - t.mask.x] === 1;
  };
  const ratio = (sw: number, ol: number) => { const d = lettering(sw, ol); return count(outlinedLetters(d, w, h, padded)!.mask.m) / count(glyphMask(d, w, h, padded, WHITE)!.mask.m); };
  expect(ratio(4, 8)).toBeCloseTo(1.93, 1); // below 2 (and above 1.8): the plain trace stays
  expect(ratio(5, 8)).toBeCloseTo(2.13, 1); // above 2 (and below 2.2): the retry wins
  expect(faceTaken(4, 8, 0.5)).toBe(false);
  expect(faceTaken(5, 8, 0.5)).toBe(true);
  // the retry runs on a surround under 0.8 flat only: 0.76 and 0.84
  expect(faceTaken(5, 8, 0.76)).toBe(true);
  expect(faceTaken(5, 8, 0.84)).toBe(false);
});

test("a bubble's lettering joined to the outline by a 2 px line is traced when nothing else traced it, a 3 px link keeps it as drawn", () => {
  // a comb of 3 px strokes every 6 px (its local contrast takes over 45% of the text box, so `artMask` refuses it) and a line through it to past the trace's margin: the ghost of a panel edge across the balloon
  const w = 300, h = 160, text = { x1: 60, y1: 40, x2: 160, y2: 90 }, padded = { x1: 52, y1: 32, x2: 168, y2: 98 };
  const trace = (link: number) => {
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    const fill = (x1: number, y1: number, x2: number, y2: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = 0; };
    for (let x = 68; x < 152; x += 6) fill(x, 46, x + 3, 84);
    fill(68, 64, 300, 64 + link);
    return traceLettering(data, w, h, text, padded, WHITE, [], 1, false, true);
  };
  const t = trace(2);
  expect(t && t.mask.m[(50 - t.mask.y) * t.mask.w + 69 - t.mask.x]).toBe(1); // a stroke is lettering
  expect(trace(3)).toBeNull(); // joined by the outline's own thickness: kept as drawn
});

test("pixels a net returns within 3 levels of a flat surround go back to it, others stay", () => {
  // the net returns 255 as 252-254; 4 or more levels off in any channel is repainted art
  const px = (...v: number[]) => Uint8ClampedArray.from(v.flatMap((a) => [a, a, a, 255]));
  const data = px(255, 254, 252, 251, 200, 252, 252), blue = data.slice();
  blue[6 * 4 + 2] = 250; // one channel 5 levels off: the whole pixel stays
  snapToSurface(data, 7, rect(0, 0, 7, 1), WHITE);
  expect([...data].filter((_, i) => i % 4 === 0)).toEqual([255, 255, 255, 251, 200, 255, 255]);
  snapToSurface(blue, 7, rect(0, 0, 7, 1), WHITE);
  expect([blue[6 * 4], blue[6 * 4 + 2]]).toEqual([252, 250]);
  const outside = px(252); snapToSurface(outside, 1, { x: 0, y: 0, w: 1, h: 1, m: new Uint8Array(1) }, WHITE);
  expect(outside[0]).toBe(252); // only the repainted mask is touched
});

test("outline ink just past a validated bubble fill is erased from 8 px, fewer are left", () => {
  // an "O" of the lettering whose 4 px ring straddles the edge of the flat fill (the paper beside it is a shade the fill does not take); the solid ring past the fill survives `unfleck`, only its pixels within 3 px of the fill count.
  // `drop` greys single pixels of the ring to set how many of them are left: 9, 8, 7 and 6.
  const specks = (drop: [number, number][]) => {
    const w = 200, h = 160, data = new Uint8ClampedArray(w * h * 4).fill(255);
    const fill = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v; };
    fill(20, 20, 172, 140, 0); fill(23, 23, 169, 137, 255); fill(23, 23, 50, 137, 200);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const d = Math.hypot(x - 40, y - 80); if (d <= 11 && d >= 7) fill(x, y, x + 1, y + 1, 0); }
    for (const [x, y] of drop) fill(x, y, x + 1, y + 1, 200);
    for (let x = 70; x < 130; x += 15) fill(x, 60, x + 5, 100, 0);
    const net = { maxSide: 512, run: async (j: { rgb: Uint8Array }) => j.rgb };
    const p = cleaner({ data, width: w, height: h }, { bubbles: [], ignore: [], log() {}, net }).plan({ text: { x1: 26, y1: 60, x2: 140, y2: 100 }, free: false, bubble: { x1: 20, y1: 20, x2: 172, y2: 140 } });
    expect(p.out.interior).toBeDefined();
    return p.art ? count(p.art.m) : 0;
  };
  const [nine, eight, seven] = [specks([]), specks([[49, 74]]), specks([[49, 74], [49, 86]])];
  expect(nine).toBeGreaterThan(0);
  expect(eight).toBeGreaterThan(0); // exactly 8: erased
  expect(seven).toBe(0); // 7: left, nothing is sent to the net
});
