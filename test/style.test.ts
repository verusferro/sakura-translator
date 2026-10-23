import { expect, test } from "bun:test";
import type { Mask, Rgb } from "../src/pixels";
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
