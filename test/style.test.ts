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

function glowing(fill: Rgb, border = 0, oneSided = false) {
  const bg: Rgb = [255, 255, 255], f = image(bg);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const r = Math.hypot(Math.max(48 - x, 0, x - 67), Math.max(30 - y, 0, y - 69));
    let alpha = r === 0 ? 1 : r <= border ? 0 : 0.55 * Math.exp(-((r - border) ** 2) / 32);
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

test("a mask with no unset pixel (1×1, or a solid rectangle) is no halo, and no depth layers are allocated for it", () => {
  const from = Array.from;
  for (const [w, h] of [[1, 1], [10, 10], [30, 20]] as const) {
    const px = new Uint8Array(w * h * 4).fill(10), asked: number[] = [];
    Array.from = ((a: ArrayLike<unknown>, ...rest: unknown[]) => { asked.push(a.length); return (from as (...v: unknown[]) => unknown[])(a, ...rest); }) as typeof Array.from;
    try { expect(measureStyle(px, w, { x: 0, y: 0, w, h, m: new Uint8Array(w * h).fill(1) }, [255, 255, 255], [10, 10, 10], 10)).toBeUndefined(); } finally { Array.from = from; }
    expect(Math.max(...asked, 0)).toBeLessThan(1000);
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
