// One behaviour test per cut-off of the lettering finders in pixels.ts that sit on art: `outlinedLetters` (the constants above it: OUTLINE_PAD, TONE, FACE_STROKE, FACE_MIN_AREA, RING, RING_SHARE,
// FACE_TOTAL, GROW_TONE, RUN_CAP, THICK_MIN), the line height they report (LINE_RUN_MIN, INK_FLOOR) and `artMask` (ART_PAD, ART_RADIUS, ART_DELTA, ART_STRONG, ART_HOLE, ART_N). Each case stands on
// both sides of its cut-off by a few percent, so a moved or deleted value flips it. Synthetic images only: grey bars on a flat page.
import { expect, test } from "bun:test";
import { artMask, count, glyphMask, outlinedLetters, type Box, type Mask } from "../src/pixels";

/** [x1, y1, x2, y2, grey] or [x1, y1, x2, y2, r, g, b], painted in order on a flat page of grey `bg`. */
type Rect = [number, number, number, number, number, number?, number?];
const paint = (w: number, h: number, bg: number, rects: Rect[]) => {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) { d.fill(bg, p * 4, p * 4 + 3); d[p * 4 + 3] = 255; }
  for (const [x1, y1, x2, y2, r, g = r, b = r] of rects)
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) { const i = (y * w + x) * 4; d[i] = r; d[i + 1] = g; d[i + 2] = b; }
  return d;
};
const at = (m: Mask, x: number, y: number) => m.m[(y - m.y) * m.w + x - m.x]!;
/** x1, y1, x2, y2 (exclusive) of the set pixels of `m`. */
const hull = (m: Mask): Box => {
  const r = { x1: 1e9, y1: 1e9, x2: -1, y2: -1 };
  for (let p = 0; p < m.m.length; p++) if (m.m[p]) { const x = m.x + (p % m.w), y = m.y + ((p / m.w) | 0); r.x1 = Math.min(r.x1, x); r.y1 = Math.min(r.y1, y); r.x2 = Math.max(r.x2, x + 1); r.y2 = Math.max(r.y2, y + 1); }
  return r;
};

// ---- outlinedLetters: lettering as a plain face inside a contrasting outline, on grey 128 unless a case says otherwise
const W = 100, H = 70;
const outlined = (rects: Rect[], box: Box = { x1: 20, y1: 18, x2: 80, y2: 52 }, bg = 128, w = W, h = H) => outlinedLetters(paint(w, h, bg, rects), w, h, box);
/** A 20 x 4 face at (40, 32) of grey `face` in a frame of grey `ring`, `t` px thick on every side. */
const framed = (face: number, ring: number, t = 4, bg = 128) => outlined([[40 - t, 32 - t, 60 + t, 36 + t, ring], [40, 32, 60, 36, face]], undefined, bg);

test("a face is found up to 5 px past the box, the window being the box grown by 6", () => {
  const box = { x1: 20, y1: 20, x2: 60, y2: 44 };
  // a 4 px bar in a black frame running out of the box: ending 5 px past it leaves one column of window, ending 6 px past touches the window's edge and is cut by it
  const past = (end: number) => outlined([[26, 24, end + 4, 40, 0], [30, 28, end, 32, 255]], box, 128, 90, 60);
  expect(past(65)).not.toBeNull();
  expect(past(66)).toBeNull();
});

test("a light face is over luma 170 and a dark one under 85", () => {
  expect(framed(175, 0)).not.toBeNull();
  expect(framed(165, 0)).toBeNull();
  expect(framed(80, 255)).not.toBeNull();
  expect(framed(90, 255)).toBeNull();
});

test("its outline is under 85 round a light face and over 170 round a dark one", () => {
  expect(framed(255, 80)).not.toBeNull();
  expect(framed(255, 90)).toBeNull();
  expect(framed(0, 175)).not.toBeNull();
  expect(framed(0, 165)).toBeNull();
});

/** Two identical `w` x `h` faces (white) 12 px apart in one black frame, so each alone is lettering and together they are 2 w h px. */
const twins = (w: number, h: number, box: Box = { x1: 20, y1: 18, x2: 80, y2: 52 }) => outlined([[24, 24, 76, 24 + h + 12, 0], [32, 30, 32 + w, 30 + h, 255], [32 + w + 12, 30, 32 + 2 * w + 12, 30 + h, 255]], box);

test("a face needs a stroke of 2.5 px", () => {
  // a w x h block has a stroke of 2wh over its perimeter pixels: 3 x 4 is 2.4, 3 x 5 is 2.5
  expect(twins(3, 4)).toBeNull();
  expect(twins(3, 5)).not.toBeNull();
});

test("a face is no wider than 0.3 of the box's short side", () => {
  // one 16 x 16 face has a stroke of 8.5: a box 27 px tall allows 8.1, one 30 px tall 9.0
  const sq = (h: number) => outlined([[22, 20, 58, 52, 0], [30, 28, 46, 44, 255]], { x1: 18, y1: 36 - (h >> 1), x2: 58, y2: 36 - (h >> 1) + h });
  expect(sq(27)).toBeNull();
  expect(sq(30)).not.toBeNull();
});

test("a face needs 12 px", () => {
  // beside one real bar a 4-connected dot: 11 px with a stroke of 2.75, and a block of 4 x 4 less its corners, 12 px with a stroke of 3
  const dot11: [number, number][] = [[1, 0], [0, 1], [1, 1], [2, 1], [0, 2], [1, 2], [2, 2], [1, 3], [2, 3], [3, 3], [2, 4]];
  const dot12: [number, number][] = [[1, 0], [2, 0], [0, 1], [1, 1], [2, 1], [3, 1], [0, 2], [1, 2], [2, 2], [3, 2], [1, 3], [2, 3]];
  const scene = (dot: [number, number][]) => {
    const px = paint(W, H, 128, [[18, 20, 82, 50, 0], [24, 24, 44, 28, 255]]);
    for (const [dx, dy] of dot) { const i = ((34 + dy) * W + 60 + dx) * 4; px.fill(255, i, i + 3); }
    return outlinedLetters(px, W, H, { x1: 20, y1: 18, x2: 80, y2: 52 })!;
  };
  expect(at(scene(dot11).faces!, 62, 36)).toBe(0); // the 11 px dot, not traced; the bar's 80 px are
  expect(at(scene(dot11).faces!, 26, 25)).toBe(1);
  expect(at(scene(dot12).faces!, 62, 36)).toBe(1);
});

test("the outline is read 2 to 4 px out from the face", () => {
  const rect = (x: number, v: number, t: number): Rect => [40 - x - t, 32 - x - t, 60 + x + t, 36 + x + t, v];
  // outline 4 px thick passes, 3 px does not (a band of 2..4 px that is a quarter grey); a 1 px fringe is skipped, a 2 px one is not
  expect(framed(255, 0, 4)).not.toBeNull();
  expect(framed(255, 0, 3)).toBeNull();
  expect(outlined([rect(1, 0, 4), [39, 31, 61, 37, 128], [40, 32, 60, 36, 255]])).not.toBeNull();
  expect(outlined([[36, 26, 64, 42, 0], [38, 28, 62, 40, 128], [40, 32, 60, 36, 255]])).toBeNull();
  // a face with a 1 px fringe, 87% of whose band is outline, passes: counting the fringe would bring it to 70%
  const notched = () => outlined([[35, 27, 65, 41, 0], [39, 31, 61, 37, 128], [55, 37, 65, 41, 128], [40, 32, 60, 36, 255]]);
  expect(notched()).not.toBeNull();
});

test("three quarters of the band must be outline", () => {
  // a 4 px frame whose bottom side is cut to the left part of its width: the band is 69% outline with 4 px of it left in, 78% with 14 px
  const cut = (left: number) => outlined([[36, 28, 64, 40, 0], [36 + left, 36, 64, 40, 128], [40, 32, 60, 36, 255]]);
  expect(cut(9)).toBeNull();
  expect(cut(14)).not.toBeNull();
});

test("a box needs 24 face pixels", () => {
  // one bar of 4 x 5 with a bump along its top row of 3 px is 23 px, of 4 px 24 px
  const bar = (bump: number) => outlined([[24, 22, 66, 44, 0], [30, 28, 34, 33, 255], [34, 28, 34 + bump, 29, 255]]);
  expect(bar(3)).toBeNull();
  expect(bar(4)).not.toBeNull();
});

test("where both polarities qualify the larger is traced", () => {
  // white lettering of 28 px in a black block beside black lettering of 60 px in a white one, and the reverse
  const both = (white: number, black: number) => outlinedLetters(paint(110, 70, 128, [[5, 20, 40, 50, 0], [10, 25, 14, 25 + white, 255], [60, 20, 100, 50, 255], [70, 25, 74, 25 + black, 0]]), 110, 70, { x1: 4, y1: 18, x2: 102, y2: 52 })!.faces!;
  const a = both(7, 15), b = both(17, 7);
  expect([at(a, 11, 28), at(a, 71, 30)]).toEqual([0, 1]);
  expect([at(b, 11, 28), at(b, 71, 30)]).toEqual([1, 0]);
});

test("the outline grows through luma under 140 round a light face and over 115 round a dark one", () => {
  const light = (rim: number) => outlined([[33, 25, 67, 43, rim], [35, 27, 65, 41, 0], [40, 32, 60, 36, 255]], { x1: 25, y1: 20, x2: 75, y2: 50 }, 200)!.mask;
  const dark = (rim: number) => outlined([[33, 25, 67, 43, rim], [35, 27, 65, 41, 255], [40, 32, 60, 36, 0]], { x1: 25, y1: 20, x2: 75, y2: 50 }, 50)!.mask;
  // a 2 px rim of the outline fading out: in the mask when it is inside the grown luma range, not when it is outside
  expect(at(light(135), 33, 25)).toBe(1);
  expect(at(light(145), 33, 25)).toBe(0);
  expect(at(dark(125), 33, 25)).toBe(1);
  expect(at(dark(105), 33, 25)).toBe(0);
});

test("a band of art 12 px or thicker is no outline", () => {
  // the outline's thickness comes from walks out of the faces: through a black band 11 px thick they end and the mask follows them in, through 12 px they do not
  const band = (t: number) => outlined([[37, 37 - t, 63, 42 + t, 0], [40, 37, 60, 42, 255]], { x1: 30, y1: 27, x2: 70, y2: 52 }, 200, W, 80)!.mask;
  expect(hull(band(11)).y1).toBeLessThan(30);
  expect(hull(band(12)).y1).toBeGreaterThan(30);
});

test("an outline grows at least 2 px", () => {
  // a 30 x 5 face whose long sides carry a 1 px fringe over the outline: the walks there end at 0 and give the median 0, the short sides' 4 px outline still grows 3 px
  const m = outlined([[31, 28, 69, 43, 0], [35, 32, 65, 38, 150], [35, 33, 65, 38, 255]], { x1: 25, y1: 23, x2: 75, y2: 48 })!.mask;
  expect(hull(m).x1).toBe(32);
});

test("a dark plate or background round the faces is no outline, and a thin light ruby piece beside them joins the mask", () => {
  // a white face on a black ground reaching the window's edge: the dark ring is the background, so the mask is the face alone (no dark growth)
  const plate = paint(W, H, 0, [[40, 32, 60, 36, 255]]);
  const a = outlinedLetters(plate, W, H, { x1: 20, y1: 18, x2: 80, y2: 52 })!;
  expect([count(a.mask.m), count(a.faces!.m), at(a.mask, 40, 30)]).toEqual([80, 80, 0]);
  // a 1 px wide white ruby piece 6 px right of the face: hairline art is not a face, but it joins the mask on the plate
  const ruby = outlinedLetters(paint(W, H, 0, [[40, 32, 60, 36, 255], [66, 32, 67, 40, 255]]), W, H, { x1: 20, y1: 18, x2: 80, y2: 52 })!;
  expect([at(ruby.faces!, 66, 34), at(ruby.mask, 66, 34), count(ruby.faces!.m)]).toEqual([0, 1, 80]);
  // a real 4 px black outline on grey art is one thickness all round and grows with the faces into the mask
  const uniform = outlinedLetters(paint(W, H, 160, [[36, 28, 64, 40, 0], [40, 32, 60, 36, 255]]), W, H, { x1: 20, y1: 18, x2: 80, y2: 52 })!;
  expect([at(uniform.mask, 37, 34), at(uniform.mask, 34, 34)]).toEqual([1, 0]);
});

// ---- the line height outlinedLetters reports (lineHeight, lineHeightOf, inkFloor)
const lineH = (rects: Rect[], box: Box) => outlinedLetters(paint(110, 90, 128, rects), 110, 90, box)!.lineH;

test("a run of 3 rows is a text line, a run of 2 rows a speck", () => {
  // a T: a 40 px bar of 2 or 3 rows on a 4 px stem, whose rows hold under 15% of the bar's ink: the bar is the only run. 44 is the box's own height, the answer when there is no line
  const tee = (rows: number) => lineH([[25, 15, 75, 54, 0], [30, 20, 70, 20 + rows, 255], [48, 20 + rows, 52, 44, 255]], { x1: 20, y1: 12, x2: 80, y2: 56 });
  expect(tee(3)).toBe(3);
  expect(tee(2)).toBe(44);
});

test("two lines joined by a connector under 15% of the widest row are two lines", () => {
  const join = (w: number) => lineH([[25, 15, 85, 47, 0], [30, 20, 80, 28, 255], [30, 34, 80, 42, 255], [48, 28, 48 + w, 34, 255]], { x1: 20, y1: 12, x2: 90, y2: 50 });
  expect(join(7)).toBe(8); // 7 / 50 = 14%: a gap of 6 rows between two lines of 8
  expect(join(8)).toBe(22); // 8 / 50 = 16%: one line of 22 rows
});

test("a floor of 2 px of ink keeps a 1 px tail out of a line and a 2 px one in", () => {
  const tail = (w: number) => lineH([[35, 15, 50, 48, 0], [40, 20, 45, 30, 255], [42, 30, 42 + w, 38, 255]], { x1: 30, y1: 12, x2: 55, y2: 50 });
  expect(tail(1)).toBe(10);
  expect(tail(2)).toBe(18);
});

// ---- artMask: lettering over art by its difference from the median of the window round it. White page, black marks unless a case says otherwise
const ART = { w: 120, h: 80 }, WHITE: [number, number, number] = [255, 255, 255];
const art = (rects: Rect[], box: Box, w = ART.w, h = ART.h) => artMask(paint(w, h, 255, rects), w, h, box, WHITE);

test("a mark 7 px past the box is traced, one 8 px past is not", () => {
  const box = { x1: 40, y1: 30, x2: 80, y2: 50 };
  const m = art([[50, 32, 56, 48, 0], [87, 36, 88, 44, 0], [88, 36, 89, 44, 0]], box)!.mask; // a window 8 px out ends at x = 87 (inclusive)
  expect([m.x, m.x + m.w]).toEqual([32, 88]);
  expect(at(m, 87, 40)).toBe(1);
});

test("a bar 19 px wide in a box of 100 is traced, one 22 px wide is not", () => {
  // the window's radius is capped at 20 px: a bar over 20 px thick fills more than half of it and is the median, so its middle is not lettering
  const bar = (width: number) => art([[70, 30, 70 + width, 130, 0]], { x1: 30, y1: 30, x2: 130, y2: 130 }, 160, 160)!.mask;
  expect(at(bar(19), 79, 80)).toBe(1);
  expect(at(bar(22), 80, 80)).toBe(0);
});

test("in a window of 50 a bar 15 px wide is traced, one 16 px wide is not", () => {
  // the window's radius is 0.3 of its short side: 15 px here, so a bar of 16 px takes over the median
  const bar = (width: number) => art([[50, 30, 50 + width, 90, 0]], { x1: 40, y1: 40, x2: 74, y2: 74 }, 120, 120)!.mask;
  expect(at(bar(15), 57, 60)).toBe(1);
  expect(at(bar(16), 58, 60)).toBe(0);
});

test("a narrow box at the page's edge keeps a window radius of 5 px", () => {
  // the window is 11 px wide there, 0.3 of which would be 3 px: a bar of 5 px would fill the median and vanish
  const m = art([[1, 10, 6, 70, 0]], { x1: 0, y1: 10, x2: 3, y2: 70 }, 40, 80)!.mask;
  expect(at(m, 3, 40)).toBe(1);
});

// Grey of the page value 255 that sits `de` in Lab lightness away: 238 is 5.9, 237 is 6.25, 214 is 14.4, 211 is 15.4
test("a mark 5.9 ΔE from the page is not lettering, one 6.25 is", () => {
  const box = { x1: 40, y1: 25, x2: 80, y2: 55 };
  const faint = (grey: number) => art([[44, 28, 50, 34, 0], [60, 40, 68, 48, grey]], box)!.mask;
  expect(at(faint(238), 63, 44)).toBe(0);
  expect(at(faint(237), 63, 44)).toBe(1);
});

test("a mark 14.4 ΔE from the page gives no ink colour, one 15.4 does", () => {
  const box = { x1: 40, y1: 25, x2: 80, y2: 55 };
  expect(art([[55, 35, 63, 45, 214]], box)).toBeNull();
  expect(art([[55, 35, 63, 45, 211]], box)).not.toBeNull();
});

test("a hole of 143 px in a ring of lettering is filled, one of 156 is not", () => {
  // a 3 px black ring on a window of 56 x 46 (2576 px, 2% of it 52): a hole of 13 x 15 shrinks to 11 x 13 under the mask's 1 px growth, one of 14 x 15 to 12 x 13
  const ring = (hw: number) => art([[50 - 3, 30 - 3, 50 + hw + 3, 45 + 3, 0], [50, 30, 50 + hw, 45, 255]], { x1: 40, y1: 25, x2: 80, y2: 55 })!.mask;
  expect(at(ring(13), 55, 38)).toBe(1);
  expect(at(ring(14), 55, 38)).toBe(0);
});

test("a hole of 900 px in a window of 46656 px is filled, one of 960 is not", () => {
  // 2% of the window is 933 px: a ring round a hole of 32 x 32 (30 x 30 grown) is filled, round 32 x 34 not
  const ring = (hv: number) => art([[90 - 3, 90 - 3, 90 + 32 + 3, 90 + hv + 3, 0], [90, 90, 90 + 32, 90 + hv, 255]], { x1: 30, y1: 30, x2: 230, y2: 230 }, 260, 260)!.mask;
  expect(at(ring(32), 105, 105)).toBe(1);
  expect(at(ring(34), 105, 105)).toBe(0);
});

test("one speck is no lettering, two marks are", () => {
  const box = { x1: 40, y1: 25, x2: 80, y2: 55 };
  expect(art([[60, 40, 61, 41, 0]], box)).toBeNull(); // 1 px grows to 9
  expect(art([[60, 40, 62, 41, 0]], box)).not.toBeNull(); // 2 px grow to 12
});

test("hatching that fills 75% of the window is art, hatching that fills 66% is lettering", () => {
  // vertical 1 px lines grown to 3 px: every 4th column leaves 1 free of 4 (75% set), a mix of pitches 4 and 5 sets 66%
  const hatch = (pitches: number[]) => {
    const rects: Rect[] = [];
    for (let x = 32, k = 0; x < 88; x += pitches[k++ % pitches.length]!) rects.push([x, 17, x + 1, 63, 0]);
    return art(rects, { x1: 40, y1: 25, x2: 80, y2: 55 });
  };
  expect(hatch([4])).toBeNull();
  expect(hatch([4, 5])).not.toBeNull();
});

// ---- the line height weighs its runs of rows by their ink (`lineHeightOf`)
/** One line of 8 H glyphs (stems 6 px thick, 26 rows tall, 38 px apart) on a dark page at rows 60-86, plus `cracks` streaks of art (60 x 3 px) inside the box, in rows of their own. */
const lined = (cracks: number) => {
  const w = 400, h = 200, rects: Rect[] = [];
  for (let g = 0; g < 8; g++) rects.push([40 + g * 38, 60, 46 + g * 38, 86, 200], [58 + g * 38, 60, 64 + g * 38, 86, 200], [46 + g * 38, 70, 58 + g * 38, 74, 200]);
  for (let k = 0; k < cracks; k++) rects.push([100, 100 + k * 12, 160, 103 + k * 12, 200]);
  return glyphMask(paint(w, h, 10, rects), w, h, { x1: 30, y1: 40, x2: 360, y2: 175 }, [10, 10, 10], []);
};

test("a line of lettering keeps its own height beside the specks of art that fall in rows of their own", () => {
  expect(lined(0)!.lineH).toBe(26);
  expect(lined(4)!.lineH).toBe(26); // four 3-row runs outvoted the one real line in the median: 3
  expect(lined(2)!.lineH).toBe(26); // two specks of three runs: 3 in the median, one vote each
});
