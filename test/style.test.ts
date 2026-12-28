import { expect, test } from "bun:test";
import { glyphMask, type Mask, type Rgb } from "../src/pixels";
import { measureStyle } from "../src/style";

const W = 160, H = 100;
function image(bg: Rgb) {
  const px = new Uint8Array(W * H * 4), mask: Mask = { x: 0, y: 0, w: W, h: H, m: new Uint8Array(W * H) };
  const put = (x: number, y: number, c: Rgb) => {
    const p = y * W + x;
    px.set([...c, 255], p * 4);
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) put(x, y, bg);
  return { px, mask, put };
}
function outlined(bg: Rgb, fill: Rgb, band: Rgb, filledMask: boolean) {
  const f = image(bg);
  for (const left of [30, 95]) for (let y = 25; y < 75; y++) for (let x = left; x < left + 28; x++) {
    const edge = x < left + 3 || x >= left + 25 || y < 28 || y >= 72;
    f.put(x, y, edge ? band : fill);
    f.mask.m[y * W + x] = edge || filledMask ? 1 : 0;
  }
  return f;
}

test("enclosed lettering transfers arbitrary blue/green bands and fills with either mask topology", () => {
  const bg: Rgb = [250, 250, 250];
  for (const filledMask of [false, true]) for (const [fill, band] of [
    [[255, 255, 255], [35, 75, 220]],
    [[255, 255, 255], [30, 170, 60]],
    [[35, 75, 220], [30, 170, 60]],
  ] as [Rgb, Rgb][]) {
    const f = outlined(bg, fill, band, filledMask), before = f.px.slice();
    const style = measureStyle(f.px, W, f.mask, bg, band, 50);
    expect(style?.fill).toEqual(fill);
    expect(style?.outline?.color).toEqual(band);
    expect(style?.outline?.width).toBeGreaterThanOrEqual(2);
    expect(style?.outline?.width).toBeLessThanOrEqual(4);
    expect(style?.glow).toBeUndefined();
    expect(f.px).toEqual(before);
  }
});

test("secondary enclosing bands are recovered when the caller identifies the face as ink", () => {
  const bg: Rgb = [250, 250, 250];
  for (const [fill, band] of [
    [[225, 105, 145], [15, 15, 15]],
    [[35, 75, 220], [30, 170, 60]],
    [[30, 170, 60], [35, 75, 220]],
  ] as [Rgb, Rgb][]) {
    const f = outlined(bg, fill, band, true);
    for (const ink of [fill, band]) {
      const style = measureStyle(f.px, W, f.mask, bg, ink, 50);
      expect(style?.fill).toEqual(fill);
      expect(style?.outline?.color).toEqual(band);
      expect(style?.outline?.width).toBeGreaterThanOrEqual(2);
      expect(style?.outline?.width).toBeLessThanOrEqual(4);
    }
  }
});

test("black counters and inverse white counters are not hallucinated as decoration", () => {
  for (const [bg, ink] of [[[255, 255, 255], [0, 0, 0]], [[0, 0, 0], [255, 255, 255]]] as [Rgb, Rgb][]) {
    for (const filledMask of [false, true]) {
      const f = outlined(bg, bg, ink, filledMask);
      expect(measureStyle(f.px, W, f.mask, bg, ink, 50)).toBeUndefined();
    }
    const f = image(bg);
    for (let y = 25; y < 75; y++) for (let x = 45; x < 55; x++) { f.put(x, y, ink); f.mask.m[y * W + x] = 1; }
    expect(measureStyle(f.px, W, f.mask, bg, ink, 50)).toBeUndefined();
  }
});

function glowing(fill: Rgb, border = 0, oneSided = false, strength = 0.55) {
  const bg: Rgb = [255, 255, 255], f = image(bg);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const r = Math.hypot(Math.max(48 - x, 0, x - 67), Math.max(30 - y, 0, y - 69));
    let alpha = r === 0 ? 1 : r <= border ? 0 : strength * Math.exp(-((r - border) ** 2) / 32);
    if (oneSided && x < 68 && r > 0) alpha = 0;
    f.put(x, y, bg.map((v, c) => Math.round(v + alpha * (fill[c]! - v))) as Rgb);
    if (r <= 15) f.mask.m[y * W + x] = 1;
  }
  return f;
}

test("coherent soft halos retain their fill and optional pale core border, independent of hue", () => {
  for (const fill of [[30, 125, 210], [65, 155, 40]] as Rgb[]) for (const border of [0, 2]) {
    const f = glowing(fill, border), style = measureStyle(f.px, W, f.mask, [255, 255, 255], fill, 40);
    expect(style?.fill).toEqual(fill);
    expect(style?.glow?.color).toEqual(fill);
    expect(style?.glow?.radius).toBeGreaterThan(5);
    expect(style?.glow?.radius).toBeLessThan(15);
    expect(style?.glow?.strength).toBeGreaterThan(0.2);
    if (border) expect(style?.outline).toBeDefined();
    else expect(style?.outline).toBeUndefined();
  }
});

test("a stronger inner edge does not hide the glow outside a pale outline", () => {
  const fill: Rgb = [222, 46, 103], bg: Rgb = [255, 255, 255], f = glowing(fill, 5, false, 0.35);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const r = Math.hypot(Math.max(48 - x, 0, x - 67), Math.max(30 - y, 0, y - 69));
    if (r > 0 && r <= 3.5) f.put(x, y, [234, 125, 161]);
  }
  const style = measureStyle(f.px, W, f.mask, bg, fill, 40);
  expect(style?.outline?.color).toEqual(bg);
  expect(style?.glow?.color).toEqual(fill);
});

test("a last faint ring outside a plain halo does not hide it", () => {
  const fill: Rgb = [30, 125, 210], bg: Rgb = [255, 255, 255], f = glowing(fill);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const r = Math.hypot(Math.max(48 - x, 0, x - 67), Math.max(30 - y, 0, y - 69));
    if (r > 8.5) f.put(x, y, r > 9.5 && r <= 10.5 ? fill.map((v) => Math.round(255 + 0.05 * (v - 255))) as Rgb : bg);
  }
  expect(measureStyle(f.px, W, f.mask, bg, fill, 40)?.glow).toBeDefined();
});

test("a grainy halo is a glow past a thin pale rim, and none right at the letters or past a wide gap", () => {
  const fill: Rgb = [1, 1, 1], bg: Rgb = [225, 225, 225];
  for (const rim of [0, 3, 6]) {
    const f = image(bg);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const r = Math.hypot(Math.max(48 - x, 0, x - 67), Math.max(30 - y, 0, y - 69)), alpha = r === 0 ? 1 : r <= rim ? 0 : 0.5 * Math.exp(-((r - rim) ** 2) / 32), v = Math.round(225 - 224 * alpha + (r > rim && r <= 12 ? [0, 24, -24][(x + 2 * y) % 3]! : 0));
      f.put(x, y, [v, v, v]);
      if (r <= 15) f.mask.m[y * W + x] = 1;
    }
    expect(!!measureStyle(f.px, W, f.mask, bg, fill, 40)?.glow).toBe(rim === 3);
  }
});

test("a one-sided colour shadow is not reported as a coherent glow", () => {
  const fill: Rgb = [30, 125, 210], f = glowing(fill, 0, true);
  expect(measureStyle(f.px, W, f.mask, [255, 255, 255], fill, 40)).toBeUndefined();
});

// Black strokes (5 px, blurred like a screenshot) inside a 5 px white halo on mid grey: the halo is the commonest ink
// colour, but the English must be black with a white outline, like the source (narration boxes of a book page).
test("thin strokes in a wider white halo on grey: black face, white outline", () => {
  const bg: Rgb = [156, 156, 156], f = image(bg), stroke = new Uint8Array(W * H);
  for (const left of [45, 105]) for (let y = 28; y < 72; y++) for (let x = left; x < left + 5; x++) stroke[y * W + x] = 1;
  const grey = (v: number) => [v, v, v] as Rgb;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let near = 99;
    for (let dy = -9; dy <= 9; dy++) for (let dx = -9; dx <= 9; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < W && yy < H && stroke[yy * W + xx]) near = Math.min(near, Math.hypot(dx, dy));
    }
    // 0 px from a stroke: black; up to 5 px: white halo; 5 to 7 px: antialiasing back to the surface (passes through the surface grey)
    const v = near < 1 ? 20 : near < 3 ? 20 + (near - 1) * 120 : near < 5.5 ? 252 : near < 7.5 ? 252 - (near - 5.5) * 48 : 156;
    f.put(x, y, grey(Math.round(v)));
  }
  const g = glyphMask(f.px, W, H, { x1: 30, y1: 10, x2: 130, y2: 90 }, bg);
  expect(g).not.toBeNull();
  expect(g!.ink[0]).toBeLessThan(80);
  const style = measureStyle(f.px, W, g!.mask, bg, g!.ink, g!.lineH);
  expect(style?.fill[0]).toBeLessThan(80);
  expect(style?.outline?.color[0]).toBeGreaterThan(215);
  expect(style?.outline?.width).toBeGreaterThanOrEqual(3);
  // A merged vertical column's line height is not the glyph size. It must not shrink the recovered halo.
  const column = measureStyle(f.px, W, g!.mask, bg, g!.ink, 1000);
  expect(column?.outline?.width).toBe(style?.outline?.width);
});

test("white lettering in an outline that shades from salmon to deep pink keeps a white face and a pink outline", () => {
  const bg: Rgb = [255, 255, 255], f = image(bg);
  for (const left of [20, 60, 100]) for (let y = 25; y < 75; y++) for (let x = left; x < left + 30; x++) {
    const edge = x < left + 8 || x >= left + 22 || y < 33 || y >= 67;
    // hue shifts along the line: no single colour matches the whole band
    const t = (x - 20) / 110, band: Rgb = [Math.round(250 - 50 * t), Math.round(170 - 125 * t), Math.round(170 - 60 * t)];
    f.put(x, y, edge ? band : bg);
    f.mask.m[y * W + x] = edge ? 1 : 0;
  }
  const style = measureStyle(f.px, W, f.mask, bg, [205, 50, 110], 50);
  expect(style?.fill).toEqual([255, 255, 255]);
  expect(style?.outline?.color[0]).toBeGreaterThan(200);
  expect(style?.outline?.color[1]).toBeLessThan(170);
  expect(style?.outline?.width).toBeGreaterThanOrEqual(5);
});

test("solid pink lettering with a few counters is not read as a white face in a pink outline", () => {
  const bg: Rgb = [255, 255, 255], f = image(bg);
  // a bar ("I") and a ring ("O") in graded pinks: only the O encloses anything
  for (const [left, ring] of [[20, false], [70, true]] as const) for (let y = 25; y < 75; y++) for (let x = left; x < left + 30; x++) {
    const hole = ring && x >= left + 9 && x < left + 21 && y >= 34 && y < 66;
    if (hole) continue;
    const t = (x - 20) / 80, c: Rgb = [Math.round(250 - 50 * t), Math.round(170 - 125 * t), Math.round(170 - 60 * t)];
    f.put(x, y, c);
    f.mask.m[y * W + x] = 1;
  }
  const style = measureStyle(f.px, W, f.mask, bg, [205, 50, 110], 50);
  expect(style?.outline).toBeUndefined();
  expect(style?.glow).toBeUndefined();
});

test("plain coloured lettering is coloured as it averages, not as the darker half of a bucket split", () => {
  const bg: Rgb = [253, 253, 253], f = image(bg);
  // a bar whose red runs 176..224 across one 32-level boundary; the caller's ink is the darker bucket's median
  for (let y = 25; y < 75; y++) for (let x = 30; x < 130; x++) {
    f.put(x, y, [176 + Math.round(((x - 30) / 100) * 48), 40, 90]);
    f.mask.m[y * W + x] = 1;
  }
  const style = measureStyle(f.px, W, f.mask, bg, [177, 43, 85], 50);
  expect(style?.outline).toBeUndefined();
  expect(style?.fill[0]).toBeGreaterThan(190);
  expect(style?.fill[0]).toBeLessThan(210);
  // black and grey lettering is untouched
  for (const ink of [[4, 4, 4], [119, 119, 119]] as Rgb[]) {
    const g = image(bg);
    for (let y = 25; y < 75; y++) for (let x = 30; x < 130; x++) { g.put(x, y, ink); g.mask.m[y * W + x] = 1; }
    expect(measureStyle(g.px, W, g.mask, bg, ink, 50)).toBeUndefined();
  }
});

test("white glow in the bowls of thin black letters on grey is not their face", () => {
  const bg: Rgb = [205, 205, 205], ink: Rgb = [0, 0, 0], f = image(bg);
  // An O between two solid strokes. The glow overlaps inside the O, well above the grey ground.
  for (let y = 30; y < 50; y++) for (let x = 40; x < 74; x++) {
    const stroke = x < 42 || x >= 72 || (x >= 48 && x < 66 && (x < 50 || x >= 64 || y < 32 || y >= 48));
    f.put(x, y, stroke ? ink : [245, 245, 245]);
    f.mask.m[y * W + x] = Number(stroke);
  }
  expect(measureStyle(f.px, W, f.mask, bg, ink, 20)?.fill ?? ink).toEqual(ink);
});

test("solid black glyphs with light halos and grey counters never become a white face in an outline", () => {
  const bg: Rgb = [255, 255, 255], f = image(bg);
  // bold black bars, each with a lighter patch inside (a recompressed highlight) so the glyphs enclose paper-ish pixels
  for (const left of [20, 60, 100]) for (let y = 25; y < 75; y++) for (let x = left; x < left + 30; x++) {
    const patch = x >= left + 9 && x < left + 21 && y >= 34 && y < 66;
    f.put(x, y, patch ? [150, 150, 150] : [10, 10, 10]);
    f.mask.m[y * W + x] = patch ? 0 : 1;
  }
  const style = measureStyle(f.px, W, f.mask, bg, [10, 10, 10], 50);
  expect(style?.outline).toBeUndefined();
  expect(style?.fill ?? [10, 10, 10]).toEqual([10, 10, 10]);
});

// Guards that never fired on the 50-page suite, each kept for an off-suite case (see the doc comment on the guard).
test("a frame of another colour round a face outside the mask is no outline when the mask holds none of the ink colour", () => {
  const bg: Rgb = [40, 40, 40], f = image(bg), blue: Rgb = [20, 40, 230];
  // a 3 px blue frame round a white face; the mask is the frame only and the caller's ink is the white face
  for (let y = 30; y < 70; y++) for (let x = 60; x < 100; x++) {
    const edge = x < 63 || x >= 97 || y < 33 || y >= 67;
    f.put(x, y, edge ? blue : [255, 255, 255]);
    f.mask.m[y * W + x] = edge ? 1 : 0;
  }
  expect(measureStyle(f.px, W, f.mask, bg, [255, 255, 255], 40)).toBeUndefined();
  // the same frame read from its own colour is an outline round a white face
  expect(measureStyle(f.px, W, f.mask, bg, blue, 40)?.outline?.color).toEqual(blue);
});

test("a mask with no unset pixel (1×1, or a solid rectangle) is no halo", () => {
  for (const [w, h] of [[1, 1], [10, 10], [30, 20]] as const) {
    const px = new Uint8Array(w * h * 4).fill(10);
    expect(measureStyle(px, w, { x: 0, y: 0, w, h, m: new Uint8Array(w * h).fill(1) }, [255, 255, 255], [10, 10, 10], 10)).toBeUndefined();
  }
});

// grey-ish face bars with a 3 px rim above and below in four hues (the bar runs off the crop, so nothing is enclosed)
function rimmed(face: Rgb, rims: Rgb[]) {
  const f = image([255, 255, 255]);
  for (let y = 30; y < 70; y++) for (let x = 0; x < W; x++) {
    f.put(x, y, Math.min(y - 30, 69 - y) < 3 ? rims[(x + y) % rims.length]! : face);
    f.mask.m[y * W + x] = 1;
  }
  return f;
}

test("a rim of scattered hues is no halo when its median is not 120 from the face, though every sample is", () => {
  // face (128,128,128), rims (243,163,128), (243,128,163), (243,93,128), (243,128,93): each 120 from the face, their median 115
  const face: Rgb = [128, 128, 128], f = rimmed(face, [[243, 163, 128], [243, 128, 163], [243, 93, 128], [243, 128, 93]]);
  expect(measureStyle(f.px, W, f.mask, [255, 255, 255], face, 40)).toBeUndefined();
  // a rim of one hue 122 from the face is a halo
  const g = rimmed(face, [[250, 128, 128]]);
  expect(measureStyle(g.px, W, g.mask, [255, 255, 255], face, 40)?.outline?.color).toEqual([250, 128, 128]);
});

test("a rim of four hues each 35 from its median is one band: the samples are paired as they are, not channel by channel after sorting", () => {
  // equal shares of (243,163,128), (243,128,163), (243,93,128), (243,128,93): all within 45 of the median (243,128,128); sorted channel
  // by channel the paired triples would put half of them 49 away
  const face: Rgb = [110, 128, 128], f = rimmed(face, [[243, 163, 128], [243, 128, 163], [243, 93, 128], [243, 128, 93]]);
  expect(measureStyle(f.px, W, f.mask, [255, 255, 255], face, 40)?.outline?.color).toEqual([243, 128, 128]);
});

// Gradient fixtures: two vertical face bars (30x70 px) on a light surface; `paint` returns the face colour at (x, y).
const gradBg: Rgb = [250, 250, 250], gradTop: Rgb = [220, 50, 110], gradBottom: Rgb = [235, 145, 155];
const gradMix = (top: Rgb, bottom: Rgb, t: number): Rgb => top.map((v, i) => Math.round(v + (bottom[i]! - v) * t)) as Rgb;
function gradBars(paint: (x: number, y: number) => Rgb, mask = true) {
  const f = image(gradBg);
  for (const left of [30, 75]) for (let y = 15; y < 85; y++) for (let x = left; x < left + 25; x++) {
    f.put(x, y, paint(x, y));
    if (mask) f.mask.m[y * W + x] = 1;
  }
  return f;
}
const gradInk: Rgb = [228, 98, 132];
const expectGradientSupport = () => {
  const f = gradBars((_, y) => gradMix(gradTop, gradBottom, (y - 15) / 69));
  expect(measureStyle(f.px, W, f.mask, gradBg, gradInk, 50)?.gradient).toBeDefined();
};

test("a block fill gradient is measured from the face core", () => {
  const f = gradBars((_, y) => gradMix(gradTop, gradBottom, (y - 15) / 69));
  const style = measureStyle(f.px, W, f.mask, gradBg, gradInk, 50);
  expect(style?.gradient).toBeDefined();
  expect(style?.gradient?.line).toBeUndefined();
  expect(style?.gradient!.from[1]).toBeLessThan(90);
  expect(style?.gradient!.to[1]).toBeGreaterThan(110);
  expect(style?.gradient!.from[0]).toBeLessThan(style?.gradient!.to[0]!);
});

test("flat lettering stays flat", () => {
  expectGradientSupport();
  const flat = gradBars(() => gradInk);
  expect(measureStyle(flat.px, W, flat.mask, gradBg, gradInk, 50)?.gradient).toBeUndefined();
  const horizontal = gradBars((x) => gradMix(gradTop, gradBottom, (x - 30) / 70));
  expect(measureStyle(horizontal.px, W, horizontal.mask, gradBg, gradInk, 50)?.gradient).toBeUndefined();
});

test("a faint drift of colour inside grain stays flat", () => {
  expectGradientSupport();
  const grainy = gradBars((x, y) => gradInk.map((v) => v + Math.round((y - 50) / 3.5) + [0, 22, -22][(x + 2 * y) % 3]!) as Rgb);
  expect(measureStyle(grainy.px, W, grainy.mask, gradBg, gradInk, 50)?.gradient).toBeUndefined();
});

test("a two-tone screentone face stays flat", () => {
  expectGradientSupport();
  const screened = gradBars((x, y) => ((x >> 1) + (y >> 1)) % 2 ? gradTop : gradBottom);
  expect(measureStyle(screened.px, W, screened.mask, gradBg, gradInk, 50)?.gradient).toBeUndefined();
});

test("two-coloured lines of flat lettering stay flat", () => {
  expectGradientSupport();
  const two = gradBars((_, y) => (y < 50 ? gradTop : gradBottom));
  for (let y = 50; y < 56; y++) for (let x = 0; x < W; x++) two.mask.m[y * W + x] = 0;
  expect(measureStyle(two.px, W, two.mask, gradBg, gradInk, 50)?.gradient).toBeUndefined();
});

test("a gradient repeated per line is marked per line", () => {
  const f = gradBars((_, y) => gradMix(gradTop, gradBottom, y < 56 ? (y - 15) / 34 : (y - 56) / 28));
  for (let y = 50; y < 56; y++) for (let x = 0; x < W; x++) f.mask.m[y * W + x] = 0;
  const g = measureStyle(f.px, W, f.mask, gradBg, gradInk, 50)?.gradient;
  expect(g?.line).toBe(true);
  expect(g!.from[1]).toBeLessThan(90);
  expect(g!.to[1]).toBeGreaterThan(110);
});

/** Three outlined block letters (an I, an I, an O) on a black ground: `paint` fills the face of row y, white `rim` px round it. */
function rimLetters(paint: (y: number) => Rgb, bg: Rgb, edge: Rgb, rim = 3) {
  const f = image(bg), put = (x1: number, y1: number, x2: number, y2: number, hole?: number[]) => {
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) {
      if (hole && x >= hole[0]! && x < hole[2]! && y >= hole[1]! && y < hole[3]!) continue;
      const near = Math.min(x - x1, x2 - 1 - x, y - y1, y2 - 1 - y, hole ? Math.max(hole[0]! - 1 - x, x - hole[2]!, hole[1]! - 1 - y, y - hole[3]!) : 99);
      f.put(x, y, near < rim ? edge : paint(y)); f.mask.m[(y - f.mask.y) * f.mask.w + x - f.mask.x] = 1;
    }
  };
  put(20, 20, 38, 80); put(44, 20, 62, 80); put(68, 20, 104, 80, [83, 35, 89, 65]);
  return f;
}
test("an outlined face that shades from dark to a colour keeps its gradient and its outline", () => {
  const paint = (y: number): Rgb => gradMix([10, 5, 20], [90, 10, 230], (y - 20) / 59), f = rimLetters(paint, [13, 10, 21], [255, 255, 255]);
  const style = measureStyle(f.px, W, f.mask, [13, 10, 21], [255, 255, 255], 60);
  expect(style?.outline?.color).toEqual([255, 255, 255]);
  expect(style?.gradient?.from[2]).toBeLessThan(60);
  expect(style?.gradient?.to[2]).toBeGreaterThan(190);
});
test("white letters whose counters show a shaded ground are no outlined gradient face", () => {
  const ground = (y: number): Rgb => gradMix([0, 0, 0], [30, 60, 200], (y - 20) / 59), f = image([0, 0, 0]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) f.put(x, y, ground(Math.max(20, Math.min(79, y))));
  for (const [x1, o] of [[20, false], [40, false], [60, true]] as const) for (let y = 20; y < 80; y++) for (let x = x1; x < x1 + (o ? 40 : 10); x++) {
    if (o && x >= 70 && x < 90 && y >= 30 && y < 70) continue;
    f.put(x, y, [255, 255, 255]); f.mask.m[(y - f.mask.y) * f.mask.w + x - f.mask.x] = 1;
  }
  expect(measureStyle(f.px, W, f.mask, [0, 0, 0], [255, 255, 255], 60)?.outline).toBeUndefined();
});
test("a glow of another colour than the lettering keeps its own hue", () => {
  const f = glowing([255, 255, 255]), glow: Rgb = [200, 20, 20], bg: Rgb = [0, 0, 0];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const r = Math.hypot(Math.max(48 - x, 0, x - 67), Math.max(30 - y, 0, y - 69)), a = 0.8 * Math.exp(-(r ** 2) / 60);
    f.put(x, y, r === 0 ? [255, 255, 255] : glow.map((v) => Math.round(v * a)) as Rgb);
  }
  const style = measureStyle(f.px, W, f.mask, bg, [255, 255, 255], 40);
  expect(style?.fill).toEqual([255, 255, 255]);
  expect(style!.glow!.color[0]).toBeGreaterThan(200);
  expect(style!.glow!.color[1]).toBeLessThan(60);
});
test("round bowls of plain coloured letters are no outlined pale face", () => {
  const bg: Rgb = [230, 230, 236], ink: Rgb = [85, 109, 148], f = image(bg);
  for (const cx of [38, 80]) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const r = Math.hypot(x - cx, y - 50); if (r <= 19 && r > 14) { f.put(x, y, ink); f.mask.m[(y - f.mask.y) * f.mask.w + x - f.mask.x] = 1; }
  }
  expect(measureStyle(f.px, W, f.mask, bg, ink, 40)?.outline).toBeUndefined();
});
test("a second line in another colour is no outline of the first", () => {
  const bg: Rgb = [255, 255, 255], f = image(bg);
  for (const [y1, c, n, wide] of [[22, [0, 0, 0], 3, 12], [56, [33, 115, 169], 14, 4]] as [number, Rgb, number, number][]) for (let k = 0; k < n; k++) for (let y = y1; y < y1 + 24; y++) for (let x = 0; x < wide; x++) {
    const at = 20 + k * (wide + 4) + x; f.put(at, y, c); f.mask.m[(y - f.mask.y) * f.mask.w + at - f.mask.x] = 1;
  }
  expect(measureStyle(f.px, W, f.mask, bg, [0, 0, 0], 24)?.outline).toBeUndefined();
});

test("rings over a shaded ground are plain letters, whichever end the surface was sampled at", () => {
  for (const inner of [26, 20, 14]) for (const bg of [[0, 0, 0], [30, 60, 200]] as Rgb[]) {
    const f = image([0, 0, 0]);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) f.put(x, y, gradMix([0, 0, 0], [30, 60, 200], Math.max(0, Math.min(1, (y - 20) / 59))));
    for (const x1 of [14, 58, 102]) for (let y = 20; y < 80; y++) for (let x = x1; x < x1 + inner + 12; x++) {
      if (x >= x1 + 6 && x < x1 + 6 + inner && y >= 26 && y < 74) continue;
      f.put(x, y, [255, 255, 255]); f.mask.m[(y - f.mask.y) * f.mask.w + x - f.mask.x] = 1;
    }
    const style = measureStyle(f.px, W, f.mask, bg, [255, 255, 255], 60);
    expect(style?.outline).toBeUndefined();
    expect(style?.gradient).toBeUndefined();
  }
});
test("a gradient face whose middle matches the ground keeps its outline and a glow of another colour", () => {
  const bg: Rgb = [50, 8, 125], f = rimLetters((y) => gradMix([10, 5, 20], [90, 10, 230], (y - 20) / 59), bg, [255, 255, 255]);
  const solid = f.mask.m.slice(), out: [number, number][] = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!solid[y * W + x] && !(x >= 83 && x < 89 && y >= 35 && y < 65)) out.push([x, y]);
  for (const [x, y] of out) {
    const r = Math.hypot(Math.max(20 - x, 0, x - 103), Math.max(20 - y, 0, y - 79)) || 1, a = 0.8 * Math.exp(-(r ** 2) / 60);
    f.put(x, y, bg.map((v, c) => Math.round(v + ([255, 40, 40][c]! - v) * a)) as Rgb);
    if (r <= 18) f.mask.m[y * W + x] = 1;
  }
  const style = measureStyle(f.px, W, f.mask, bg, [255, 255, 255], 60);
  expect(style?.gradient).toBeDefined();
  expect(style?.outline?.color).toEqual([255, 255, 255]);
  expect(style?.glow && style.glow.color[0] > style.glow.color[2]).toBe(true);
});
