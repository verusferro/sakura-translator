// Behaviour tests of the lettering-room rules of pixels.ts that the suite pages, test/clean.test.ts and test/pixels.test.ts do not pin: each fails when its rule is switched off.
// ROOM_CROPS=<dir> bun test ./test/rules-room.test.ts also writes the synthetic scenes as PNGs (fixtures/regress/rules/<NAME>/ pass-synthetic / fail-synthetic).
import { expect, test } from "bun:test";
import { bubbleInterior, flatCaption, interiorSpans, roomSpans, type Box, type Interior, type Mask } from "../src/pixels";

const rgba = (w: number, h: number, v = 255) => new Uint8ClampedArray(w * h * 4).fill(v);
function rect(d: Uint8ClampedArray, w: number, x1: number, y1: number, x2: number, y2: number, v: number) {
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) d[(y * w + x) * 4 + c] = v;
}
const set = (d: Uint8ClampedArray, w: number, x: number, y: number, v: number) => { for (let c = 0; c < 3; c++) d[(y * w + x) * 4 + c] = v; };
/** A box-shaped balloon with a 3 px black outline over paper `paper`. */
function balloon(d: Uint8ClampedArray, w: number, b: Box, paper = 255) {
  rect(d, w, b.x1, b.y1, b.x2, b.y2, 0);
  rect(d, w, b.x1 + 3, b.y1 + 3, b.x2 - 3, b.y2 - 3, paper);
}
/** Vertical 5 px strokes every 14 px: stand-ins for lettering. */
const strokes = (d: Uint8ClampedArray, w: number, x1: number, x2: number, y1: number, y2: number) => { for (let x = x1; x < x2; x += 14) rect(d, w, x, y1, Math.min(x + 5, x2), y2, 0); };
/** The scene as a PNG with `mask` (a flooded interior or a room) tinted red and the boxes outlined, when ROOM_CROPS is set. */
function dump(name: string, d: Uint8ClampedArray, w: number, h: number, mask?: Mask | null, boxes: Box[] = []) {
  const dir = process.env.ROOM_CROPS;
  if (!dir) return;
  const o = new Uint8ClampedArray(d);
  if (mask) for (let p = 0; p < mask.m.length; p++) if (mask.m[p]) { const i = ((mask.y + ((p / mask.w) | 0)) * w + mask.x + (p % mask.w)) * 4; o[i] = Math.min(255, o[i]! * 0.5 + 127); o[i + 1] = o[i + 1]! * 0.5; o[i + 2] = o[i + 2]! * 0.5; }
  for (const b of boxes) { for (let x = b.x1; x < b.x2; x++) for (const y of [b.y1, b.y2 - 1]) { const i = (y * w + x) * 4; o[i] = 0; o[i + 1] = 160; o[i + 2] = 255; } for (let y = b.y1; y < b.y2; y++) for (const x of [b.x1, b.x2 - 1]) { const i = (y * w + x) * 4; o[i] = 0; o[i + 1] = 160; o[i + 2] = 255; } }
  Bun.spawnSync(["mkdir", "-p", `${dir}/${name.split("/").slice(0, -1).join("/")}`]);
  Bun.spawnSync(["convert", "-size", `${w}x${h}`, "-depth", "8", "rgba:-", `${dir}/${name}.png`], { stdin: new Uint8Array(o.buffer) });
}
const inside = (r: Interior, x: number, y: number) => r.mask.m[(y - r.mask.y) * r.mask.w + x - r.mask.x] === 1;

// ---- interiorSpans: the peanut balloon (two lobes, a waist between notch rows) ----------------------------------------------------------

type Room = { mask: Mask; clip: Box };
/** A room of `rows` rows (4 px each) from x `from` to `to`, split by a notch of 10 px at `at` on the rows `notch` says (moved `shift(i)` px right). */
function room(rows: number, notch: (i: number) => boolean, { at = 55, from = 5, to = 115, shift = () => 0 }: { at?: number; from?: number; to?: number | ((i: number) => number); shift?: (i: number) => number } = {}): Room {
  const w = 160, m = new Uint8Array(w * rows * 4);
  for (let y = 0; y < rows * 4; y++) {
    const i = (y / 4) | 0, s = notch(i) ? shift(i) : 0;
    for (let x = from; x < (typeof to === "number" ? to : to(i)); x++) if (!(notch(i) && x >= at + s && x < at + 10 + s)) m[y * w + x] = 1;
  }
  return { mask: { x: 0, y: 0, w, h: rows * 4, m }, clip: { x1: 0, y1: 0, x2: w, y2: rows * 4 } };
}
/** The two lobes of the room (or none); with `name`, the room as a PNG: grey the room, orange and cyan the lobes' rows. */
function lobesOf(r: Room, cx = 60, name?: string) {
  const got = interiorSpans(r.mask, r.clip, cx)!;
  if (name && process.env.ROOM_CROPS) {
    const { w, h } = r.mask, d = rgba(w, h, 20);
    for (let p = 0; p < w * h; p++) if (r.mask.m[p]) set(d, w, p % w, (p / w) | 0, 150);
    got.lobes?.forEach((l, k) => l.spans.forEach(([a, b], j) => { for (let y = l.y0 + j * l.step; y < l.y0 + (j + 1) * l.step - 1; y++) for (let x = a; x < b; x++) { const i = (y * w + x) * 4; d[i] = k ? 0 : 255; d[i + 1] = k ? 190 : 140; d[i + 2] = k ? 255 : 0; } }));
    dump(name, d, w, h);
  }
  return got.lobes;
}
const between = (a: number, b: number) => (i: number) => i >= a && i <= b;
const either = (...f: ((i: number) => boolean)[]) => (i: number) => f.some((g) => g(i));

test("a waist is two or more joined rows between notch rows: one joined row is a dropout of the notch, not a waist", () => {
  expect(lobesOf(room(30, either(between(0, 9), between(12, 29))), 60, "WAIST_GAP/pass-synthetic")).toHaveLength(2); // rows 10-11 joined
  expect(lobesOf(room(30, either(between(0, 9), between(11, 29))), 60, "WAIST_GAP/fail-synthetic")).toBeUndefined(); // row 10 only: still one notch
});

test("a peanut balloon needs two notch rows on each side of its waist", () => {
  expect(lobesOf(room(30, either(between(0, 1), between(4, 29))), 60, "WAIST_SIDE/pass-synthetic")).toHaveLength(2);
  expect(lobesOf(room(30, either(between(0, 0), between(3, 29))), 60, "WAIST_SIDE/fail-synthetic")).toBeUndefined(); // one notch row above the waist
  expect(lobesOf(room(30, either(between(0, 25), between(28, 28))))).toBeUndefined(); // one below it
});

test("the notch has to cover a quarter of the room's rows: a short notch in a tall room is a dent, not two lobes", () => {
  const pattern = either(between(0, 5), between(8, 13)); // 12 notch rows
  expect(lobesOf(room(40, pattern), 60, "NOTCH_SHARE/pass-synthetic")).toHaveLength(2); // 12 of 40 rows
  expect(lobesOf(room(60, pattern), 60, "NOTCH_SHARE/fail-synthetic")).toBeUndefined(); // 12 of 60
});

test("the notch rows agree on one x: a notch that wanders over a third of the rows is art, one that wanders over a tenth still splits", () => {
  const notch = either(between(0, 9), between(12, 29)), right = (n: number) => (i: number) => (i < n ? 20 : 0); // the first n notch rows sit 20 px right
  expect(lobesOf(room(30, notch, { shift: right(3) }), 60, "NOTCH_AGREE/pass-synthetic")).toHaveLength(2); // 3 of 28 rows
  expect(lobesOf(room(30, notch, { shift: right(9) }), 60, "NOTCH_AGREE/fail-synthetic")).toBeUndefined(); // 9 of 28 rows
});

test("a notch the lettering stood in is no waist: the repair that fills it takes the room as one balloon, a notch of paper stays two lobes", () => {
  const r = room(30, either(between(0, 9), between(12, 29))), { w, h } = r.mask, px = rgba(w, h);
  const ink: Mask = { x: 0, y: 0, w, h, m: new Uint8Array(w * h) }; // the lettering's trace: the notch's columns
  for (let y = 0; y < h; y++) for (let x = 55; x < 65; x++) ink.m[y * w + x] = 1;
  const area = { x1: 0, y1: 0, x2: w, y2: h };
  expect(interiorSpans(r.mask, r.clip, 60)!.lobes).toHaveLength(2); // the flood alone has the notch
  expect(roomSpans(px, w, r.mask, ink, [255, 255, 255], area, r.clip, 60)!.lobes).toBeUndefined(); // ink fills it: one room
  expect(roomSpans(px, w, r.mask, undefined, [255, 255, 255], area, r.clip, 60)!.lobes).toHaveLength(2); // no lettering there: paper's own notch
});

test("a notch counts only between runs of 12 px or more: a stub beside it is no lobe", () => {
  const notch = either(between(0, 9), between(12, 29));
  expect(lobesOf(room(30, notch, { at: 25, to: 44 }), 30, "LOBE_RUN/fail-synthetic")).toBeUndefined(); // 9 px right of the notch
  expect(lobesOf(room(30, notch, { at: 25, to: 47 }), 30, "LOBE_RUN/pass-synthetic")).toHaveLength(2); // 12 px
});

test("a row too thin on one side of the cut gives that lobe no room: a 6 px tail across the notch line starts neither lobe", () => {
  // eight rows of tail (a run of 12 px over the notch x) above a peanut balloon
  const w = 160, rows = 38, m = new Uint8Array(w * rows * 4);
  for (let y = 0; y < rows * 4; y++) {
    const i = (y / 4) | 0, notch = (i >= 8 && i <= 17) || (i >= 20 && i < rows);
    for (let x = i < 8 ? 54 : 5; x < (i < 8 ? 66 : 115); x++) if (!(notch && x >= 55 && x < 65)) m[y * w + x] = 1;
  }
  const got = interiorSpans({ x: 0, y: 0, w, h: rows * 4, m }, { x1: 0, y1: 0, x2: w, y2: rows * 4 }, 60)!;
  expect(got.lobes).toHaveLength(2);
  expect(got.lobes![0]!.y0).toBe(32); // the first row of the balloon proper, not the tail's
  expect(got.y0).toBe(0); // the hull still holds the tail
});

test("a sliver beside a run is no notch: rows that end in 6 px past the notch do not make a waist with the real notch rows below", () => {
  const notch = either(between(0, 9), between(12, 29));
  expect(lobesOf(room(30, notch, { at: 25, to: (i) => (i < 10 ? 41 : 75) }), 30)).toBeUndefined(); // rows 0-9: 20 px run, notch, 6 px stub
  expect(lobesOf(room(30, notch, { at: 25, to: 75 }), 30)).toHaveLength(2); // the same rows with a real second lobe
});

test("a lobe that holds a fifth of the room or less is a sliver of the balloon, not a second lobe", () => {
  const notch = either(between(0, 9), between(12, 29));
  expect(lobesOf(room(30, notch, { at: 20 }), 100, "LOBE_SHARE/fail-synthetic")).toBeUndefined(); // 15 px against 85: 15% of the room
  expect(lobesOf(room(30, notch, { at: 30 }), 100, "LOBE_SHARE/pass-synthetic")).toHaveLength(2); // 25 px against 75: 25%
});

// ---- bubbleInterior: the flat interior and the checks that refuse it ---------------------------------------------------------------------

// The page edge counts as a wall of the flood: scenes sit 30 px inside the page, as a balloon in a real panel does.
const BUBBLE: Box = { x1: 50, y1: 50, x2: 310, y2: 210 }, W = 360, H = 260;

test("a balloon whose interior is over a third drawing is no flat balloon: the glyphs are the minority of its ink", () => {
  const make = (artX: number) => {
    const d = rgba(W, H); balloon(d, W, BUBBLE); strokes(d, W, 70, 160, 90, 130);
    rect(d, W, artX, 70, 300, 190, 0); // art inside the balloon, not touching the outline
    return d;
  };
  const text = { x1: 66, y1: 80, x2: 166, y2: 140 }, big = make(180), small = make(240);
  dump("INK_SHARE/fail-synthetic", big, W, H, bubbleInterior(big, W, H, BUBBLE, [text])?.mask, [text]);
  dump("INK_SHARE/pass-synthetic", small, W, H, bubbleInterior(small, W, H, BUBBLE, [text])?.mask, [text]);
  expect(bubbleInterior(small, W, H, BUBBLE, [text])).not.toBeNull(); // 22% ink
  expect(bubbleInterior(big, W, H, BUBBLE, [text])).toBeNull(); // 44% ink: painting it flat would erase the drawing
});

// A glow is a tint (40 levels off the paper: over the paper tolerance, under SOFT) round the lettering.
const GLOW = 215;

test("a glow ringing the lettering does not wall the flood in: the balloon is still the whole paper round it", () => {
  // the lettering box holds paper and strokes, and a 6 px ring of glow round it, so every seed lies inside the ring
  const d = rgba(W, H), text = { x1: 80, y1: 90, x2: 280, y2: 170 };
  balloon(d, W, BUBBLE);
  rect(d, W, text.x1 - 6, text.y1 - 6, text.x2 + 6, text.y2 + 6, GLOW);
  rect(d, W, text.x1, text.y1, text.x2, text.y2, 255);
  strokes(d, W, 90, 270, 100, 120); strokes(d, W, 90, 270, 140, 160);
  const found = bubbleInterior(d, W, H, BUBBLE, [text]);
  dump("GLOW_BRIDGE/pass-synthetic", d, W, H, found?.mask, [text]);
  expect(found).not.toBeNull();
  expect(found!.shape).toBeUndefined(); // flat paper: the glow is erased with the interior
  expect(inside(found!, 60, 70)).toBe(true); // paper beyond the glow, in the balloon
  expect(inside(found!, 76, 130)).toBe(true); // the glow itself
});

test("lettering whose glow takes over a third of the balloon keeps the balloon as its room, unpainted", () => {
  // a stroke in each of 12 islands of glow (13 px round it, 5 px of paper between the islands): the glow is 44% of the balloon, the strokes 3%
  const d = rgba(W, H), text = { x1: 56, y1: 56, x2: 304, y2: 204 };
  balloon(d, W, BUBBLE);
  for (const y of [72, 134]) for (let x = 80; x < 270; x += 36) { rect(d, W, x - 13, y - 13, x + 18, y + 33, GLOW); rect(d, W, x, y, x + 5, y + 20, 0); }
  const found = bubbleInterior(d, W, H, BUBBLE, [text]);
  dump("INK_SHARE/glow-synthetic", d, W, H, found?.mask, [text]);
  expect(found!.shape).toBe(true);
  expect(inside(found!, 70, 100)).toBe(true); // an island of glow is inside the room
});

test("a lettering box that art covers by more than 40% leaves source characters behind: no flat interior", () => {
  const text = { x1: 90, y1: 90, x2: 190, y2: 140 }, make = (to: number) => {
    const d = rgba(W, H); balloon(d, W, BUBBLE); rect(d, W, 165, 100, 170, 130, 0); // one stroke: the paper stays the commonest colour of the box
    rect(d, W, 50, 90, to, 140, 0); // a band of art from the outline across the left of the box
    return d;
  };
  const wide = make(132), narrow = make(125); // art covers 42% and 35% of the box (its centre, x 140, stays paper)
  dump("COVER/fail-synthetic", wide, W, H, bubbleInterior(wide, W, H, BUBBLE, [text])?.mask, [text]);
  dump("COVER/pass-synthetic", narrow, W, H, bubbleInterior(narrow, W, H, BUBBLE, [text])?.mask, [text]);
  expect(bubbleInterior(narrow, W, H, BUBBLE, [text])).not.toBeNull();
  expect(bubbleInterior(narrow, W, H, BUBBLE, [text])?.shape).toBeUndefined(); // a flat interior, painted
  expect(bubbleInterior(wide, W, H, BUBBLE, [text])?.shape).toBe(true); // no flat interior: a room only, nothing painted
  // the room is measured through the lettering box (the art joined to the outline is no wall) and stops at the outline: the English is laid out inside the balloon
  const room = bubbleInterior(wide, W, H, BUBBLE, [text])!;
  expect(inside(room, 100, 120)).toBe(true); // the art inside the box
  expect(inside(room, 250, 120)).toBe(true); // paper beyond the box, up to the outline
  expect(inside(room, 40, 120)).toBe(false); // the panel outside it
});

test("flood seeds sit in the middle of a lettering box: a box poking past a round outline must not seed the panel round it", () => {
  const w = 300, h = 200, d = rgba(w, h, 250), cx = 150, cy = 100;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const r = Math.hypot(x - cx, y - cy); set(d, w, x, y, r < 57 ? 255 : r < 60 ? 0 : 250); }
  strokes(d, w, 126, 176, 80, 120);
  const text = { x1: 100, y1: 50, x2: 200, y2: 150 }; // its corners lie 10 px outside the outline
  const found = bubbleInterior(d, w, h, { x1: 90, y1: 40, x2: 210, y2: 160 }, [text]);
  dump("SEED_INSET/pass-synthetic", d, w, h, found?.mask, [text]);
  expect(found).not.toBeNull();
  expect(inside(found!, 150, 100)).toBe(true);
  expect(inside(found!, 40, 100)).toBe(false); // the panel is not filled
});

test("the colour of the paper comes from pixels away from the lettering: a halo round the lettering box is not the paper", () => {
  const d = rgba(W, H), text = { x1: 110, y1: 90, x2: 250, y2: 150 };
  balloon(d, W, BUBBLE);
  rect(d, W, text.x1 - 5, text.y1 - 5, text.x2 + 5, text.y2 + 5, 238); // a faint halo within the flood tolerance, 5 px wide
  rect(d, W, text.x1, text.y1, text.x2, text.y2, 255);
  strokes(d, W, 120, 240, 100, 140);
  const found = bubbleInterior(d, W, H, BUBBLE, [text]);
  dump("NEAR_TEXT/pass-synthetic", d, W, H, found?.mask, [text]);
  expect(found).not.toBeNull();
  expect(found!.shape).toBeUndefined(); // the paper is flat once the halo is left out of the sample
  expect(found!.color).toEqual([255, 255, 255]);
});

test("lettering that fills its balloon leaves no sample beyond its own margin: the paper is sampled clear of the ink instead", () => {
  const w = 200, h = 200, d = rgba(w, h), box: Box = { x1: 50, y1: 50, x2: 130, y2: 130 }, text = { x1: 56, y1: 56, x2: 124, y2: 124 };
  balloon(d, w, box);
  strokes(d, w, 64, 120, 70, 110);
  const found = bubbleInterior(d, w, h, box, [text]);
  dump("SAMPLE_MIN/pass-synthetic", d, w, h, found?.mask, [text]);
  expect(found).not.toBeNull();
  expect(found!.shape).toBeUndefined();
});

test("a balloon on a dark panel with a broad airbrushed edge is no layout shape: what the loose flood adds inside the box is shading, and nothing leaks", () => {
  const w = 360, h = 260, d = rgba(w, h, 0), box = { x1: 40, y1: 40, x2: 320, y2: 220 };
  for (let y = box.y1; y < box.y2; y++) for (let x = box.x1; x < box.x2; x++) { const e = Math.min(x - box.x1, box.x2 - 1 - x, y - box.y1, box.y2 - 1 - y); set(d, w, x, y, e >= 45 ? 255 : Math.floor((255 * e) / 45)); }
  strokes(d, w, 110, 250, 100, 160);
  const text = { x1: 100, y1: 90, x2: 260, y2: 170 };
  dump("BEYOND/fail-synthetic", d, w, h, bubbleInterior(d, w, h, box, [text])?.mask, [text, box]);
  expect(bubbleInterior(d, w, h, box, [text])).toBeNull();
});

test("a caption whose tone steps by 30 levels is not one bounded rectangle: the flood a little looser than the paper tolerance runs on past the step", () => {
  const w = 240, h = 180, text = { x1: 60, y1: 60, x2: 180, y2: 110 }, make = (step: number) => {
    const d = rgba(w, h); rect(d, w, 30, 40, 210, 135, 185); rect(d, w, 150, 40, 210, 135, 185 + step);
    for (const x0 of [75, 115, 155]) rect(d, w, x0, 65, x0 + 5, 105, 0);
    return d;
  };
  const soft = make(30), hard = make(45); // 30 levels: inside the looser tolerance; 45: a real edge for both
  dump("CAPTION_LOOSE/fail-synthetic", soft, w, h, undefined, [text]);
  dump("CAPTION_LOOSE/pass-synthetic", hard, w, h, undefined, [text]);
  expect(flatCaption(soft, w, h, text)).toBeNull();
  expect(flatCaption(hard, w, h, text)!.area.x2).toBeLessThanOrEqual(150);
});

/** A grey caption (x 30-210, y 40-135) round `text`; `edge`: it runs on to the page edge, `jagged`: its left side is a sawtooth. */
function caption(kind: "plain" | "edge" | "jagged") {
  const w = 240, h = 180, d = rgba(w, h);
  for (let y = 40; y < 135; y++) for (let x = kind === "edge" ? 0 : 30; x < 210; x++) { if (kind === "jagged" && x < 30 + Math.abs((y % 40) - 20)) continue; set(d, w, x, y, 185); }
  for (const x0 of [75, 115, 155]) rect(d, w, x0, 65, x0 + 5, 105, 0);
  return { d, w, h, text: { x1: 60, y1: 60, x2: 180, y2: 110 } };
}

test("a caption component that reaches the search edge is closed by the edge, not by a caption boundary", () => {
  const edge = caption("edge"), plain = caption("plain");
  dump("RECT_EDGE/fail-synthetic", edge.d, edge.w, edge.h, undefined, [edge.text]);
  dump("RECT_EDGE/pass-synthetic", plain.d, plain.w, plain.h, undefined, [plain.text]);
  expect(flatCaption(edge.d, edge.w, edge.h, edge.text)).toBeNull();
  expect(flatCaption(plain.d, plain.w, plain.h, plain.text)).not.toBeNull();
});

test("a caption component must fill 98% of its bounds: a sawtooth side constrains no layout", () => {
  const jagged = caption("jagged"), plain = caption("plain");
  dump("RECT_FILL/fail-synthetic", jagged.d, jagged.w, jagged.h, undefined, [jagged.text]);
  dump("RECT_FILL/pass-synthetic", plain.d, plain.w, plain.h, undefined, [plain.text]);
  expect(flatCaption(jagged.d, jagged.w, jagged.h, jagged.text)).toBeNull();
  expect(flatCaption(plain.d, plain.w, plain.h, plain.text)).not.toBeNull();
});
