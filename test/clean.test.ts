import { expect, test } from "bun:test";
import { bubbleInterior, maskRing, paint, paintPlane, smoothSurface } from "../src/pixels";
import { inpaint } from "../src/inpaint";

test("flat bubble fill removes glyphs without repainting its outline, including page-clipped bubbles", () => {
  for (const top of [0, 20]) {
    const w = 192, h = 160, data = new Uint8Array(w * h * 4).fill(255);
    const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => {
      for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v;
    };
    rect(0, 0, w, h, 80);
    rect(20, top, 172, 140, 0);
    rect(23, top === 0 ? 0 : top + 3, 169, 137, 240);
    for (let x = 60; x < 125; x += 15) rect(x, 60, x + 5, 80, 0);
    const bubble = { x1: 20, y1: top, x2: 172, y2: 140 };
    const result = bubbleInterior(data, w, h, bubble, [{ x1: 50, y1: 50, x2: 140, y2: 90 }]);
    expect(result).not.toBeNull();
    paint(data, w, result!.mask, result!.color);
    expect(data[(70 * w + 61) * 4]).toBe(240);
    expect(data[(70 * w + 20) * 4]).toBe(0);
    expect(data[(70 * w + 10) * 4]).toBe(80);
  }
});

test("constant-fill rejects gradients and bubble fills with source centres cut by connected ink", () => {
  const w = 192, h = 160, px = new Uint8Array(w * h * 4).fill(255);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) px[(y * w + x) * 4 + c] = 200 + Math.floor(x / 5);
  const m = new Uint8Array(140 * 100);
  for (let y = 30; y < 70; y++) for (let x = 20; x < 120; x++) m[y * 140 + x] = 1;
  expect(maskRing(px, w, { x: 26, y: 30, w: 140, h: 100, m })).toBeNull();
  px.fill(255);
  for (let y = 20; y < 140; y++) for (let x = 20; x < 172; x++) {
    const v = x < 23 || x >= 169 || y < 23 || y >= 137 || (y >= 78 && y <= 82) ? 0 : 255;
    for (let c = 0; c < 3; c++) px[(y * w + x) * 4 + c] = v;
  }
  expect(bubbleInterior(px, w, h, { x1: 20, y1: 20, x2: 172, y2: 140 }, [{ x1: 50, y1: 50, x2: 140, y2: 110 }])).toBeNull();
});

test("smooth fill reconstructs a held-out gradient only inside glyph masks and rejects crossing structure", () => {
  const w = 160, h = 128, data = new Uint8Array(w * h * 4).fill(255);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = 180 + Math.round(x / 8 + y / 16);
  const m = new Uint8Array(120 * 80);
  for (let y = 10; y < 70; y++) for (let x = 10; x < 110; x += 15) for (let dx = 0; dx < 5; dx++) m[y * 120 + x + dx] = 1;
  const mask = { x: 20, y: 24, w: 120, h: 80, m }, original = data.slice();
  const plane = smoothSurface(data, w, mask, []);
  expect(plane).not.toBeNull();
  for (let p = 0; p < m.length; p++) if (m[p]) for (let c = 0; c < 3; c++) data[((mask.y + Math.floor(p / mask.w)) * w + mask.x + p % mask.w) * 4 + c] = 0;
  paintPlane(data, w, mask, plane!);
  let maxError = 0;
  for (let i = 0; i < data.length; i++) maxError = Math.max(maxError, Math.abs(data[i]! - original[i]!));
  expect(maxError).toBeLessThanOrEqual(1);
  for (let x = 20; x < 140; x++) for (let y = 60; y < 63; y++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = 50;
  expect(smoothSurface(data, w, mask, [])).toBeNull();
});

test("inpainting keeps real context, tiles large masks and pastes only holes", async () => {
  const w = 720, h = 256, px = new Uint8Array(w * h * 4).fill(99);
  const m = new Uint8Array(620 * 30).fill(1);
  let calls = 0;
  await inpaint(px, w, h, [{ x: 50, y: 100, w: 620, h: 30, m }], { maxSide: 512, run: async (j) => {
    calls++;
    expect(j.width % 8).toBe(0); expect(j.height % 8).toBe(0);
    expect(j.width).toBeGreaterThanOrEqual(128); expect(j.width).toBeLessThanOrEqual(512);
    expect(j.rgb[0]).toBe(99);
    return new Uint8Array(j.rgb.length).fill(200);
  } });
  expect(calls).toBe(2);
  expect(px[(110 * w + 60) * 4]).toBe(200);
  expect(px[(110 * w + 49) * 4]).toBe(99);
  expect(px[(99 * w + 60) * 4]).toBe(99);
});
