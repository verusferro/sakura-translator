import { expect, test } from "bun:test";
import { everywhere, rectMask } from "./erase";
import { bubbleInterior, distance, flatCaption, glowMask, glyphMask, interiorSpans, layoutRoom, maskRing, paint, paintPlane, roomSpans, rubyInk, smoothSurface } from "../src/pixels";
import type { Box, Mask } from "../src/pixels";
import { inpaint } from "../src/inpaint";
import { cleaner, haloMask, patchPixels, unfleck } from "../src/clean";
import { clean } from "./erase";

test("patch cutouts copy painted pixels plus a 2 px seam, and leave the corners of their box and distant pixels transparent", () => {
  const img = { width: 24, height: 24, data: Uint8ClampedArray.from({ length: 24 * 24 * 4 }, (_, i) => i % 256) };
  const box = { x1: 2, y1: 2, x2: 22, y2: 22 };
  const painted = new Set(["10,10", "11,10", "10,11"]);
  const patch = patchPixels(img, box, [
    { x: 9, y: 9, w: 3, h: 3, m: Uint8Array.from([0, 0, 0, 0, 1, 1, 0, 1, 0]) },
    // a second (neighbouring unit's) mask must also count
    { x: 16, y: 16, w: 1, h: 1, m: Uint8Array.from([1]) },
  ]);
  painted.add("16,16");
  expect([patch.width, patch.height]).toEqual([20, 20]);
  for (let y = 2; y < 22; y++) for (let x = 2; x < 22; x++) {
    const o = ((y - 2) * 20 + x - 2) * 4;
    const near = [...painted].some((k) => { const [px, py] = k.split(",").map(Number); return Math.abs(px! - x) <= 2 && Math.abs(py! - y) <= 2; });
    expect(patch.data[o + 3]).toBe(near ? 255 : 0);
    if (near) expect(Array.from(patch.data.slice(o, o + 3))).toEqual(Array.from(img.data.slice((y * 24 + x) * 4, (y * 24 + x) * 4 + 3)));
  }
});

test("a footnote right under a panel is erased with its own flat paper and the panel is left as drawn; lettering over the panel still goes to the net", async () => {
  const w = 300, h = 160, base = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 0; y < 80; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; base[i] = 150 + ((x * 7 + y * 13) % 70); base[i + 1] = 90 + ((x * 5 + y * 3) % 60); base[i + 2] = 40; }
  const letters = (y0: number) => { const d = base.slice(); for (let x = 60; x < 230; x += 12) for (let y = y0; y < y0 + 18; y++) for (let q = x; q < x + 3; q++) d.fill(130, (y * w + q) * 4, (y * w + q) * 4 + 3); return d; };
  let runs = 0;
  const net = { maxSide: 512, run: async (j: { rgb: { length: number } }) => { runs++; return new Uint8Array(j.rgb.length).fill(180); } };
  const under = letters(81), before = under.slice();
  const { cleaned, finished } = await clean({ data: under, width: w, height: h }, [{ text: { x1: 58, y1: 79, x2: 228, y2: 101 }, free: true }], { ignore: [], log: () => {}, net });
  await finished;
  expect(runs).toBe(0);
  expect(cleaned[0]!.flat).toBe(true);
  expect(under.slice(0, 80 * w * 4)).toEqual(before.slice(0, 80 * w * 4));
  expect(under.slice(80 * w * 4).every((v) => v === 255)).toBe(true);
  const over = letters(40);
  await (await clean({ data: over, width: w, height: h }, [{ text: { x1: 58, y1: 38, x2: 228, y2: 60 }, free: true }], { ignore: [], log: () => {}, net })).finished;
  expect(runs).toBeGreaterThan(0);
});

test("a big glyph's bar poking out of its text box is erased with it, not kept as a panel edge", async () => {
  const w = 160, h = 120, data = new Uint8ClampedArray(w * h * 4).fill(255);
  const rect = (x1: number, y1: number, x2: number, y2: number) => { for (let y = y1; y < y2; y++) data.fill(0, (y * w + x1) * 4, (y * w + x2) * 4); for (let i = 3; i < data.length; i += 4) data[i] = 255; };
  rect(60, 36, 100, 42); rect(78, 42, 83, 72); rect(83, 50, 94, 55); // the box starts at y 40: 4 px of the bar are above it
  const { finished } = await clean({ data, width: w, height: h }, [{ text: { x1: 60, y1: 40, x2: 100, y2: 72 }, free: true }], { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(255) } });
  await finished;
  expect(data.some((v) => v < 200)).toBe(false);
});

test("letters that cross the edge of the panel above them are not cut at it", async () => {
  for (const top of [76, 79]) {
  const w = 300, h = 160, data = new Uint8ClampedArray(w * h * 4).fill(255);
  data.forEach((_, i) => { if (i % 4 < 3 && i < 80 * w * 4) data[i] = 190; }); // a plain grey panel down to y 80
  for (let x = 60, k = 0; x < 230; x += 12, k++) for (let y = k % 4 ? 84 : top; y < 100; y++) data.fill(0, (y * w + x) * 4, (y * w + x + 3) * 4), [0, 1, 2].forEach((q) => { data[(y * w + x + q) * 4 + 3] = 255; });
  const { finished } = await clean({ data, width: w, height: h }, [{ text: { x1: 58, y1: 78, x2: 228, y2: 101 }, free: true }], { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(200) } });
  await finished;
  expect(data.some((v, i) => i % 4 < 3 && v < 60)).toBe(false);
  }
});

test("halo growth takes faint 1-level ringing chained to the lettering, never dark pixels or exact surface, and nothing on a busy surface", () => {
  const w = 60, h = 40, px = new Uint8ClampedArray(w * h * 4).fill(255);
  const set = (x: number, y: number, v: number) => { for (let c = 0; c < 3; c++) px[(y * w + x) * 4 + c] = v; };
  for (let x = 12; x <= 40; x++) set(x, 18, 254); // ringing line 3 px below the lettering
  set(20, 17, 10); // a dark pixel (outline) beside it
  const m = new Uint8Array(40 * 20);
  for (let y = 10; y < 16; y++) for (let x = 10; x < 16; x++) m[(y - 10) * 40 + x - 10] = 1;
  const mask = { x: 10, y: 10, w: 40, h: 20, m };
  const box = { x1: 0, y1: 0, x2: w, y2: h };
  const grown = haloMask(px, w, mask, [255, 255, 255], box);
  expect(grown.m[(18 - 10) * 40 + 40 - 10]).toBe(1); // far end of the line
  expect(grown.m[(17 - 10) * 40 + 20 - 10]).toBe(0); // dark pixel
  expect(grown.m[(25 - 10) * 40 + 20 - 10]).toBe(0); // exact surface colour
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if ((x + y) % 2) set(x, y, 200);
  expect(haloMask(px, w, mask, [255, 255, 255], box)).toBe(mask);
});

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
    const result = bubbleInterior(data, w, h, bubble, [{ x1: 50, y1: 50, x2: 140, y2: 90 }], everywhere(w, h));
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
  // a line through the lettering's centre leaves no flat fill: the balloon is at most a room for the English (`shape`, nothing painted)
  expect(bubbleInterior(px, w, h, { x1: 20, y1: 20, x2: 172, y2: 140 }, [{ x1: 50, y1: 50, x2: 140, y2: 110 }], everywhere(w, h))?.shape).toBe(true);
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

test("edge-clipped jagged bubbles retain white, black and gray surfaces and never change unmasked art", async () => {
  const width = 220, height = 420, text = { x1: 62, y1: 60, x2: 105, y2: 360 };
  for (const bg of [255, 0, 185]) {
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const left = 18 + Math.abs(y % 48 - 24), right = 150 - Math.abs(y % 56 - 28);
      let v = x >= left && x < right ? (x < left + 3 || x >= right - 3 ? 0 : bg) : 65 + (x * 7 + y * 3) % 100;
      if (y >= 65 && y < 355 && x >= 65 && x < 102 && y % 35 < 20 && x % 13 < 6) v = bg === 0 ? 255 : 0;
      for (let c = 0; c < 3; c++) data[(y * width + x) * 4 + c] = v;
    }
    const before = data.slice(), trace: Mask[] = [];
    const result = await clean({ width, height, data }, [{ text, free: false, bubble: { x1: 15, y1: 0, x2: 155, y2: height } }], {
      ignore: [], trace, log: () => {},
    });
    expect(await result.finished).toEqual([true]);
    expect(result.cleaned[0]!.bg).toEqual([bg, bg, bg]);
    expect(result.cleaned[0]!.erased).toBe(true);
    expect(result.cleaned[0]!.interior).toBeDefined();
    let changed = 0, outside = 0;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * 4] !== before[(y * width + x) * 4]) {
      changed++;
      if (!trace.some((m) => x >= m.x && y >= m.y && x < m.x + m.w && y < m.y + m.h && m.m[(y - m.y) * m.w + x - m.x])) outside++;
    }
    expect(changed).toBe(2970);
    expect(outside).toBe(0);
  }
});

test("a job without a validated erase is rejected alone: nothing of it is painted, the other jobs still clean", async () => {
  const width = 120, height = 100, data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 20; y < 40; y++) for (let x = 15; x < 35; x++) for (let c = 0; c < 3; c++) data[(y * width + x) * 4 + c] = x % 10 < 4 ? 0 : 255;
  const before = data.slice(), safe = { text: { x1: 12, y1: 17, x2: 38, y2: 43 }, free: true };
  const unsafe = { text: { x1: 75, y1: 65, x2: 100, y2: 85 }, free: true };
  const opts = { ignore: [], log: () => {} };
  expect(cleaner({ width, height, data }, opts).plan(safe).out.erased).toBe(true);
  const result = await clean({ width, height, data }, [safe, unsafe], opts);
  expect(result.cleaned.map((c) => [c.erased, !!c.rejected])).toEqual([[true, false], [false, true]]);
  expect(await result.finished).toEqual([true, true]);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const same = data[(y * width + x) * 4] === before[(y * width + x) * 4];
    if (!(x >= 12 && x < 38 && y >= 17 && y < 43)) expect(same).toBe(true);
  }
  expect(data).not.toEqual(before);
});

test("caption layout bounds require a closed flat rectangle, not OCR bounds, unbounded paper, shading or jagged art", () => {
  const w = 240, h = 180, text = { x1: 60, y1: 60, x2: 180, y2: 110 };
  for (const kind of ["gray", "black", "outlined-white", "paper", "gradient", "jagged", "page-edge"]) {
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    const value = kind === "black" ? 0 : kind === "outlined-white" || kind === "paper" ? 255 : 185;
    for (let y = 40; y < 135; y++) for (let x = kind === "page-edge" ? 0 : 30; x < 210; x++) {
      if (kind === "jagged" && x < 30 + Math.abs(y % 40 - 20)) continue;
      const border = kind === "outlined-white" && (x < 33 || x >= 207 || y < 43 || y >= 132);
      const v = border ? 0 : kind === "gradient" ? 150 + Math.floor(x / 2) : value; // 90 levels across: past the paper tolerance, so no one flood holds the rectangle
      for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v;
    }
    for (const x0 of [75, 115, 155]) for (let y = 65; y < 105; y++) for (let x = x0; x < x0 + 5; x++)
      for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = value === 0 ? 255 : 0;
    const area = flatCaption(data, w, h, text)?.area ?? null;
    if (["gray", "black", "outlined-white"].includes(kind)) {
      expect(area).not.toBeNull();
      expect(area!.x1).toBeGreaterThanOrEqual(30);
      expect(area!.y1).toBeGreaterThanOrEqual(40);
      expect(area!.x2).toBeLessThanOrEqual(210);
      expect(area!.y2).toBeLessThanOrEqual(135);
      expect(area!.x1).toBeLessThan(text.x1);
      expect(area!.x2).toBeGreaterThan(text.x2);
      const out = cleaner({ data, width: w, height: h }, { ignore: [], log: () => {} }).plan({ text, free: true }).out;
      expect(out.area).toEqual(area!);
      expect(out.box).not.toEqual(area); // layout discovery must not enlarge the erasure patch
    } else expect(area).toBeNull();
  }
});

test("a thin frame round a caption keeps its place and bounds the lettering, whatever its colour and the textured paper inside it (a white frame round white letters, a black one round black)", async () => {
  for (const dark of [true, false]) {
    // 300 × 190: a 3 px frame with rounded corners (outer x 60-260, y 60-130, radius 8) round textured paper (halftone: ±5 levels), the text box 4 px inside its left side, touching its top and bottom, 14 px from its right side
    const w = 300, h = 190, data = new Uint8ClampedArray(w * h * 4), face = dark ? 255 : 0, paper = (x: number, y: number) => (dark ? 14 : 240) + ((x * 7 + y * 13) % 11);
    const inRound = (x: number, y: number, x1: number, y1: number, x2: number, y2: number, r: number) => x >= x1 && x < x2 && y >= y1 && y < y2 && Math.hypot(Math.max(x1 + r - x - 0.5, 0, x + 0.5 - (x2 - r)), Math.max(y1 + r - y - 0.5, 0, y + 0.5 - (y2 - r))) <= r;
    const frame = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      frame[y * w + x] = +(inRound(x, y, 60, 60, 260, 130, 8) && !inRound(x, y, 63, 63, 257, 127, 5));
      for (let c = 0; c < 4; c++) data[(y * w + x) * 4 + c] = c === 3 ? 255 : frame[y * w + x] ? face : paper(x, y);
    }
    const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v; };
    for (const x of [90, 130, 170]) rect(x, 80, x + 6, 110, face); // the lettering: 3 bars, about 36% ink of the text box
    const before = data.slice(), text = { x1: 67, y1: 63, x2: 243, y2: 127 }, trace: Mask[] = [];
    const result = await clean({ data, width: w, height: h }, [{ text, free: true }], { ignore: [], log: () => {}, trace, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(128) } });
    expect(await result.finished).toEqual([true]);
    const c = result.cleaned[0]!, px = (x: number, y: number) => data[(y * w + x) * 4]!;
    expect(c.erased).toBe(true);
    expect(c.area!.x1).toBeGreaterThanOrEqual(63); expect(c.area!.x2).toBeLessThanOrEqual(257); expect(c.area!.y1).toBeGreaterThanOrEqual(63); expect(c.area!.y2).toBeLessThanOrEqual(127); // the English is bounded by the frame
    expect(Math.abs(c.bg[0] - (dark ? 19 : 245))).toBeLessThan(30); // the surface is the paper inside the frame, not the frame on the ring
    expect(px(132, 95)).not.toBe(before[(95 * w + 132) * 4]!); // a letter gone
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (frame[y * w + x] || x < 60 || x >= 260 || y < 60 || y >= 130) expect(px(x, y)).toBe(before[(y * w + x) * 4]!); // the frame, its corners too, and all outside it untouched
  }
});

test("what a neighbouring unit plans to paint never reaches a caption's frame, whatever its colour: the frame is cut out of that mask when everything is painted", () => {
  const w = 300, h = 190, data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const frame = x >= 60 && x < 260 && y >= 60 && y < 130 && (x < 63 || x >= 257 || y < 63 || y >= 127);
    for (let c = 0; c < 4; c++) data[(y * w + x) * 4 + c] = c === 3 ? 255 : frame ? 255 : 14 + ((x * 7 + y * 13) % 11);
  }
  for (const x of [90, 130, 170]) for (let y = 80; y < 110; y++) for (let dx = 0; dx < 6; dx++) for (let c = 0; c < 3; c++) data[(y * w + x + dx) * 4 + c] = 255;
  const before = data.slice(), planner = cleaner({ data, width: w, height: h }, { ignore: [], net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length) }, log: () => {} });
  const caption = planner.plan({ text: { x1: 67, y1: 63, x2: 243, y2: 127 }, free: true }), other = planner.plan({ text: { x1: 20, y1: 10, x2: 120, y2: 40 }, free: true });
  other.fills = [[{ x: 40, y: 40, w: 100, h: 100, m: new Uint8Array(100 * 100).fill(1) }, [128, 128, 128]]]; // a mask that covers the frame's top left corner and the paper beside it
  planner.paint([other, caption]);
  const at = (x: number, y: number) => data[(y * w + x) * 4]!;
  expect(at(70, 100)).toBe(128); // inside the container the mask is painted (a frame may hold several lettering boxes)
  for (let y = 60; y < 130; y++) for (let x = 60; x < 260; x++) if (x < 63 || x >= 257 || y < 63 || y >= 127) expect(at(x, y)).toBe(before[(y * w + x) * 4]!);
});

test("black lettering with a white halo over mixed-tone art is traced against its halo, halo included, instead of dropped as one blob with the art", async () => {
  // Mixed-tone surround (gray texture, black art touching the halo): the ring's median is a mid tone, and tracing against it
  // fuses face, halo and art into one component that reaches the outer edge. Nothing of the page may change but the lettering.
  const w = 200, h = 120, data = new Uint8ClampedArray(w * h * 4).fill(255);
  const face = new Uint8Array(w * h), halo = new Uint8Array(w * h);
  for (const y0 of [30, 52, 74]) for (let y = y0; y < y0 + 14; y++) for (let x = 54; x < 68; x++)
    if (x < 57 || x >= 65 || y < y0 + 3 || y >= y0 + 11) face[y * w + x] = 1; // 14 px hollow glyphs, 3 px strokes: counters narrower than two halos
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++)
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) if (face[(y + dy) * w + x + dx]) halo[y * w + x] = 1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = face[y * w + x] ? 0 : halo[y * w + x] ? 255 : x < 50 ? 0 : 180 + ((x * 7 + y * 13) % 21) - 10;
    for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v;
  }
  const before = data.slice(), text = { x1: 46, y1: 22, x2: 76, y2: 96 };
  const result = await clean({ data, width: w, height: h }, [{ text, free: true }], { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(180) } });
  expect(result.cleaned[0]!.rejected).toBeUndefined();
  expect(result.cleaned[0]!.erased).toBe(true);
  expect(result.cleaned[0]!.fg[0]).toBeLessThan(30);
  expect(await result.finished).toEqual([true]);
  const reach = (x: number, y: number) => { // within the cleaner's 3 px edge growth of the lettering or its halo
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) if (face[(y + dy) * w + x + dx] || halo[(y + dy) * w + x + dx]) return true;
    return false;
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    if (face[y * w + x] || (halo[y * w + x] && x >= 50)) expect(data[i]).toBe(180); // lettering and its halo are gone
    else if (!reach(x, y)) expect(data[i]).toBe(before[i]); // art and page beyond that stay untouched
  }
});

test("a failed inpaint group restores its own pastes and fails only its own masks; a slower sibling has finished before the call returns", async () => {
  const w = 2000, h = 256, px = new Uint8Array(w * h * 4).fill(99);
  const wide: Mask = { x: 20, y: 10, w: 1900, h: 20, m: new Uint8Array(1900 * 20).fill(1) }; // over the cap's area, so tiled: the second tile fails after the first pasted
  const small: Mask = { x: 300, y: 190, w: 40, h: 20, m: new Uint8Array(40 * 20).fill(1) }; // its own group: it only finishes after the other one failed
  const gate = Promise.withResolvers<void>();
  let wideCalls = 0;
  const result = await inpaint(px, w, h, [wide, small], { maxSide: 512, run: async (j) => {
    if (j.width === 192) { await gate.promise; return new Uint8Array(j.rgb.length).fill(150); }
    if (++wideCalls === 2) { gate.resolve(); throw new Error("net failed"); }
    return new Uint8Array(j.rgb.length).fill(200);
  } });
  expect([...result.failed]).toEqual([0]);
  expect(result.errors.length).toBe(1);
  expect(wideCalls).toBe(2);
  expect(px[(20 * w + 40) * 4]).toBe(99); // first tile's paste undone
  expect(px[(20 * w + 500) * 4]).toBe(99);
  expect(px[(200 * w + 320) * 4]).toBe(150); // the sibling finished and pasted before the call returned
});

test("watermark stamps inside a bubble are not painted by the interior fill", async () => {
  const w = 192, h = 160, data = new Uint8ClampedArray(w * h * 4).fill(80);
  const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => {
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v;
  };
  rect(20, 20, 172, 140, 0);
  rect(23, 23, 169, 137, 240);
  for (let x = 60; x < 125; x += 15) rect(x, 60, x + 5, 80, 0);
  rect(140, 100, 160, 115, 236); // a faint stamp on the bubble's own colour
  const text = { x1: 50, y1: 50, x2: 140, y2: 90 }, stamp = { x1: 140, y1: 100, x2: 160, y2: 115 };
  const result = await clean({ data, width: w, height: h }, [{ text, free: false, bubble: { x1: 20, y1: 20, x2: 172, y2: 140 } }], { ignore: [stamp], log: () => {} });
  expect(result.cleaned[0]!.interior).toBeDefined();
  expect(data[(70 * w + 62) * 4]).toBe(240); // lettering gone
  expect(data[(105 * w + 150) * 4]).toBe(236); // stamp untouched
});

test("a small drawing floating in a bubble's paper between its lettering (a character's head) is left, the lettering and a heart-sized mark are erased", async () => {
  const w = 260, h = 200, data = new Uint8ClampedArray(w * h * 4).fill(80);
  const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => {
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v;
  };
  rect(20, 20, 240, 180, 0);
  rect(23, 23, 237, 177, 240);
  for (const x of [150, 170, 190, 210]) rect(x, 50, x + 8, 74, 0); // the right column: 8 × 24 px pieces
  for (const x of [40, 60, 80]) rect(x, 120, x + 8, 144, 0); // the left column
  // the head: a 44 px disc with a 3 px outline and two eyes, below the right column and right of the left one
  for (let y = 118; y < 162; y++) for (let x = 128; x < 172; x++) { const d = Math.hypot(x - 150, y - 140); if (d <= 22 && d > 19) rect(x, y, x + 1, y + 1, 0); }
  rect(140, 135, 144, 139, 0); rect(154, 135, 158, 139, 0);
  rect(200, 130, 218, 148, 0); // a mark no bigger than a glyph, outside every lettering box
  const right = { x1: 145, y1: 45, x2: 222, y2: 79 }, left = { x1: 35, y1: 115, x2: 92, y2: 149 };
  const result = await clean({ data, width: w, height: h }, [{ text: { x1: 35, y1: 45, x2: 222, y2: 149 }, free: false, bubble: { x1: 20, y1: 20, x2: 240, y2: 180 }, columns: [right, left] }], { ignore: [], log: () => {} });
  expect(result.cleaned[0]!.interior).toBeDefined();
  const at = (x: number, y: number) => data[(y * w + x) * 4];
  expect([at(154, 60), at(64, 130)]).toEqual([240, 240]); // lettering gone
  expect([at(150, 119), at(129, 140), at(141, 137), at(155, 137)]).toEqual([0, 0, 0, 0]); // the head's outline and eyes stay
  expect(at(209, 139)).toBe(240); // the mark is erased with the paper
  expect(at(20, 100)).toBe(0); // the balloon's outline is untouched
});

// Six vertical strokes 15 px apart on white, 40 px tall: `paint` gives the pixel runs [dx, y0, y1, rgb] of each stroke.
const WHITE: [number, number, number] = [255, 255, 255], BOX = { x1: 5, y1: 5, x2: 105, y2: 55 };
const strokes = (runs: [number, number, number, number | [number, number, number]][]) => {
  const w = 120, h = 60, data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let s = 0; s < 6; s++) for (const [dx, y0, y1, v] of runs) for (let y = y0; y < y1; y++) for (let c = 0; c < 3; c++) data[(y * w + 10 + s * 15 + dx) * 4 + c] = typeof v === "number" ? v : v[c]!;
  return { w, h, data };
};

test("thin antialiased strokes take the pen colour from the end of their ramp, not the commonest mid-gray", () => {
  // a 1-3 px black pen: mostly mid-gray antialiasing, only the crossings reach near-black
  const { w, h, data } = strokes([[0, 10, 50, 190], [1, 10, 50, 146], [2, 10, 50, 190], [1, 28, 32, 30]]);
  const g = glyphMask(data, w, h, BOX, WHITE)!;
  expect(g.ink[0]).toBeLessThan(60);
});

test("flat coloured and flat gray lettering keep their own colour, whatever dark marks sit beside them", () => {
  const pink = strokes([[0, 10, 50, [230, 120, 150]], [1, 10, 50, [230, 120, 150]], [2, 10, 50, [230, 120, 150]], [0, 10, 12, 20], [1, 10, 12, 20], [2, 10, 12, 20]]); // pink fill, black marks on its end
  const p = glyphMask(pink.data, pink.w, pink.h, BOX, WHITE)!;
  expect(p.ink[0]).toBeGreaterThan(200);
  expect(p.ink[1]).toBeGreaterThan(90);
  const gray = strokes([[0, 10, 50, 200], [1, 10, 50, 146], [2, 10, 50, 146], [3, 10, 50, 146], [4, 10, 50, 146], [5, 10, 50, 200]]);
  const q = glyphMask(gray.data, gray.w, gray.h, BOX, WHITE)!;
  expect(q.ink[0]).toBeGreaterThan(130);
  expect(q.ink[0]).toBeLessThan(160);
});

test("thin lettering's second trace pass follows the pen, not the mid-gray antialiasing, so a faint gray outline is not taken for lettering", () => {
  // Thin black strokes (mostly mid-gray antialiasing) beside a faint outline running through the box: 190 dashes (the
  // strokes' commonest gray) joined by 225 stretches (ink, but not that gray). The first pass drops the outline (it crosses
  // the box); a second pass near the commonest gray found its 190 dashes as separate "glyphs" inside the box.
  const { w, h, data } = strokes([[0, 10, 50, 190], [1, 10, 50, 146], [2, 10, 50, 190], [1, 28, 32, 30]]);
  for (let y = 0; y < h; y++) for (let c = 0; c < 3; c++) data[(y * w + 7) * 4 + c] = y % 7 < 4 ? 190 : 225;
  const g = glyphMask(data, w, h, BOX, WHITE)!;
  const at = (x: number, y: number) => g.mask.m[(y - g.mask.y) * g.mask.w + x - g.mask.x];
  for (let y = 10; y < 50; y++) expect(at(11, y)).toBe(1); // every stroke traced
  for (let y = 0; y < h; y++) expect(at(7, y) ?? 0).toBe(0); // no outline dash
});

// Gray textured art with a black column in a white halo, furigana marks (thin white halo) beside it and black hatching
// further right: a ruby box takes only its own pen-side ink and a thin halo, never the hatching beyond it.
const rubyScene = () => {
  const w = 160, h = 120, data = new Uint8ClampedArray(w * h * 4);
  const set = (x: number, y: number, v: number) => { for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) set(x, y, x >= 76 && (x + y) % 6 < 2 ? 10 : 180 + ((x * 7 + y * 13) % 21) - 10);
  for (let y = 17; y < 103; y++) for (let x = 47; x < 58; x++) set(x, y, 255);
  for (let y = 20; y < 100; y++) for (let x = 50; x < 55; x++) set(x, y, 0);
  const marks: [number, number][] = [];
  for (const y0 of [28, 46]) {
    for (let y = y0 - 1; y < y0 + 15; y++) for (let x = 67; x < 72; x++) set(x, y, 255); // outside the padded text box: the trace never sees it
    for (let y = y0; y < y0 + 14; y++) for (let x = 68; x < 71; x++) { set(x, y, 0); marks.push([x, y]); }
  }
  return { w, h, data, marks, ruby: { x1: 68, y1: 28, x2: 71, y2: 60 } };
};

test("ruby ink is the box's pen-side pixels plus a 2 px halo, nothing of the art beyond", () => {
  const { w, h, data, marks, ruby } = rubyScene();
  const m = rubyInk(data, w, h, [ruby], [180, 180, 180], [0, 0, 0])!;
  const at = (x: number, y: number) => x >= m.x && y >= m.y && x < m.x + m.w && y < m.y + m.h ? m.m[(y - m.y) * m.w + x - m.x]! : 0;
  for (const [x, y] of marks) expect(at(x, y)).toBe(1);
  expect(at(67, 33)).toBe(1); // its halo
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (at(x, y)) {
    expect(x >= ruby.x1 - 2 && x < ruby.x2 + 2 && y >= ruby.y1 - 2 && y < ruby.y2 + 2).toBe(true);
    expect(x).toBeLessThan(76); // never the hatching
  }
});

test("a job's ruby boxes are erased with its lettering, and the hatching beside them is untouched", async () => {
  const { w, h, data, marks, ruby } = rubyScene(), before = data.slice(), text = { x1: 48, y1: 18, x2: 57, y2: 102 };
  const result = await clean({ data, width: w, height: h }, [{ text, free: true, ruby: [ruby] }], { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(180) } });
  expect(await result.finished).toEqual([true]);
  for (const [x, y] of marks) expect(data[(y * w + x) * 4]).toBe(180);
  for (let y = 0; y < h; y++) for (let x = 76; x < w; x++) expect(data[(y * w + x) * 4]).toBe(before[(y * w + x) * 4]);
});

test("lettering overlapping a thick art stroke that leaves its box is erased; the stroke and the outline stay", async () => {
  const w = 200, h = 200, data = new Uint8ClampedArray(w * h * 4).fill(255);
  const set = (x: number, y: number, v: number) => { for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v; };
  const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) set(x, y, v); };
  rect(30, 20, 170, 180, 0); rect(33, 23, 167, 177, 255); // the bubble's 3 px outline
  const letters: [number, number, number, number][] = [[70, 45, 75, 80], [70, 45, 105, 50], [95, 60, 100, 100], [70, 110, 105, 115], [70, 110, 75, 130]];
  for (const l of letters) rect(...l, 0); // 5 px strokes
  rect(75, 126, 105, 131, 0); // the last glyph's foot, which runs into the art stroke
  rect(94, 128, 106, 200, 0); // a 12 px art stroke from the box edge out through the outline
  const text = { x1: 60, y1: 40, x2: 140, y2: 150 }, bubble = { x1: 30, y1: 20, x2: 170, y2: 180 };
  const before = data.slice();
  const result = await clean({ data, width: w, height: h }, [{ text, free: false, bubble }], { ignore: [], log: () => {} });
  expect(await result.finished).toEqual([true]);
  const px = (x: number, y: number) => data[(y * w + x) * 4]!;
  for (const [x1, y1, x2, y2] of letters) expect(px((x1 + x2) >> 1, (y1 + y2) >> 1)).toBe(255);
  expect(px(80, 128)).toBe(255); // the foot beside the stroke
  for (let y = 135; y < 200; y++) for (let x = 94; x < 106; x++) expect(px(x, y)).toBe(0); // the stroke below its first rows
  for (let y = 20; y < 180; y++) for (let x = 30; x < 170; x++) if (y < 23 || y >= 177 || x < 33 || x >= 167) expect(px(x, y)).toBe(before[(y * w + x) * 4]!); // the outline
});

test("dark specks of tone beside the balloon, inside a lettering box that runs past its outline, are not erased; the lettering is", async () => {
  const w = 220, h = 200, data = new Uint8ClampedArray(w * h * 4).fill(255);
  const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v; };
  rect(30, 20, 170, 180, 0); rect(33, 23, 167, 177, 255); // the balloon's 3 px outline
  const letters: [number, number, number, number][] = [[70, 45, 75, 80], [70, 45, 105, 50], [95, 60, 100, 100]];
  for (const l of letters) rect(...l, 0);
  const specks: [number, number][] = [];
  for (let y = 40; y < 150; y += 7) for (let x = 176; x < 196; x += 6) { rect(x, y, x + 3, y + 3, 120); specks.push([x + 1, y + 1]); } // screentone dots beyond the outline, 6 px from it
  const text = { x1: 60, y1: 40, x2: 200, y2: 150 }, bubble = { x1: 30, y1: 20, x2: 170, y2: 180 }; // the box runs 30 px past the balloon
  const result = await clean({ data, width: w, height: h }, [{ text, free: false, bubble, inside: rectMask(33, 23, 167, 177) }], { ignore: [], log: () => {} });
  expect(await result.finished).toEqual([true]);
  const px = (x: number, y: number) => data[(y * w + x) * 4]!;
  for (const [x1, y1, x2, y2] of letters) expect(px((x1 + x2) >> 1, (y1 + y2) >> 1)).toBe(255);
  for (const [x, y] of specks) expect(px(x, y)).toBe(120);
});

test("lettering that pokes out past a detector box with no outline of its own is erased to its tip, not cut at the box edge", async () => {
  for (const tone of [null, 245]) { // a flat page (filled) and a faint 4 px checker (repainted by the net)
    const w = 200, h = 200, data = new Uint8ClampedArray(w * h * 4).fill(255);
    const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v; };
    if (tone) for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) if ((x + y) % 8) rect(x, y, x + 4, y + 4, tone);
    rect(60, 40, 70, 120, 0); rect(100, 80, 110, 140, 0); rect(60, 80, 110, 90, 0); // a tall stroke whose top rises 20 px above the box
    const text = { x1: 50, y1: 70, x2: 150, y2: 150 }, bubble = { x1: 40, y1: 60, x2: 160, y2: 160 }; // a detector box, no balloon drawn
    const result = await clean({ data, width: w, height: h }, [{ text, free: false, bubble }], { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(255) } });
    expect(await result.finished).toEqual([true]);
    for (let y = 40; y < 120; y++) for (let x = 60; x < 70; x++) expect(data[(y * w + x) * 4]!).toBeGreaterThan(200);
  }
});

test("outline ink beside lettering inside the 3 px band of a rejected bubble's box is left alone, though local contrast takes it for lettering", async () => {
  for (const tone of [null, 245]) { // a flat page (filled) and a faint 4 px checker (repainted by the net)
    const w = 200, h = 200, data = new Uint8ClampedArray(w * h * 4).fill(255);
    const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v; };
    if (tone) for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) if ((x + y) % 8) rect(x, y, x + 4, y + 4, tone);
    rect(30, 20, 33, 180, 0); // one side of an outline on the box edge, no closed ring: no interior is found
    rect(35, 60, 40, 110, 0); rect(35, 60, 80, 65, 0); rect(70, 60, 75, 110, 0); // lettering 2 px from it
    const text = { x1: 36, y1: 56, x2: 90, y2: 115 }, bubble = { x1: 30, y1: 20, x2: 170, y2: 180 };
    const result = await clean({ data, width: w, height: h }, [{ text, free: false, bubble, inside: undefined }], { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(255) } });
    expect(await result.finished).toEqual([true]);
    for (let y = 20; y < 180; y++) for (let x = 30; x < 33; x++) expect(data[(y * w + x) * 4]!).toBe(0);
    expect(data[(85 * w + 72) * 4]!).toBeGreaterThan(200); // the lettering is gone
  }
});

test("a few pixels of lettering past the fill do not send a flat balloon to the inpainter", async () => {
  const w = 200, h = 200, calls = async (serif: number) => {
    const data = new Uint8ClampedArray(w * h * 4).fill(255), rect = (x1: number, y1: number, x2: number, y2: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = 0; };
    rect(30, 20, 170, 23); rect(30, 177, 170, 180); rect(30, 20, 33, 180); rect(167, 20, 170, 180); // outline
    rect(50, 60, 55, 120); rect(50, 60, 80, 65); rect(70, 90, 75, 130); // lettering
    rect(47, 100, 50, 100 + serif); // a serif the mask cuts off
    const inside = { x: 0, y: 0, w, h, m: Uint8Array.from({ length: w * h }, (_, p) => +(p % w >= 49 && p % w < 164 && p >= 26 * w && p < 174 * w)) };
    let n = 0;
    const r = await clean({ data, width: w, height: h }, [{ text: { x1: 45, y1: 55, x2: 85, y2: 135 }, free: false, bubble: { x1: 30, y1: 20, x2: 170, y2: 180 }, inside }], { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => { n++; return new Uint8Array(j.rgb.length).fill(255); } } });
    await r.finished;
    expect(r.cleaned[0]!.interior!.shape).toBeUndefined();
    return n;
  };
  expect(await calls(2)).toBe(0);
  expect(await calls(8)).toBeGreaterThan(0); // more than specks: repainted
});

// A white balloon the art tints in faint blotches, with one block of lettering over them.
const tintedBalloon = () => {
  const w = 360, h = 260, data = new Uint8ClampedArray(w * h * 4).fill(255), bubble = { x1: 50, y1: 50, x2: 310, y2: 210 }, text = { x1: 140, y1: 100, x2: 220, y2: 160 };
  const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v; };
  rect(50, 50, 310, 210, 0); rect(53, 53, 307, 207, 255);
  for (let y = 53; y < 207; y += 22) for (let x = 53; x < 307; x += 22) if ((x + y) % 44 === 18) rect(x, y, Math.min(307, x + 22), Math.min(207, y + 22), 245);
  for (let x = 144; x < 216; x += 18) rect(x, 110, x + 8, 150, 0);
  const inside: Mask = { x: 53, y: 53, w: 254, h: 154, m: new Uint8Array(254 * 154).fill(1) };
  return { data, w, h, at: (x: number, y: number) => data[(y * w + x) * 4]!, jobs: [{ text, free: false, bubble, inside }] };
};

test("a balloon with a faint tint keeps it: nothing flat is painted between or beside its letters", async () => {
  const { data, w, h, at, jobs } = tintedBalloon(), before = data.slice();
  const result = await clean({ data, width: w, height: h }, jobs, { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(247) } });
  expect(await result.finished).toEqual([true]);
  for (let x = 144; x < 216; x += 18) expect(at(x + 4, 130)).toBeGreaterThan(200); // the letters are gone
  for (let y = 88; y < 172; y++) for (let x = 128; x < 232; x++) if (x < 136 || x > 224 || y < 102 || y > 158) expect(at(x, y)).toBe(before[(y * w + x) * 4]!);
});

test("where the eraser fails a balloon's lettering is painted over in its paper's colour and marked rough", async () => {
  const { data, w, h, at, jobs } = tintedBalloon();
  const result = await clean({ data, width: w, height: h }, jobs, { ignore: [], log: () => {}, net: { maxSide: 512, run: async () => { throw new Error("out of memory"); } } });
  expect(await result.finished).toEqual([true]);
  expect(result.cleaned[0]!.rough).toBe(true);
  for (let x = 144; x < 216; x += 18) expect(at(x + 4, 130)).toBeGreaterThan(200);
});

test("in a balloon the art shows through, only the lettering is erased: the drawing beside it and the outline stay", async () => {
  const w = 360, h = 260, data = new Uint8ClampedArray(w * h * 4).fill(255), bubble = { x1: 50, y1: 50, x2: 310, y2: 210 }, text = { x1: 140, y1: 90, x2: 220, y2: 170 };
  const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.fill(v, (y * w + x) * 4, (y * w + x) * 4 + 3); };
  rect(50, 50, 310, 53, 0); rect(50, 207, 310, 210, 0); rect(50, 50, 53, 210, 0); rect(307, 50, 310, 210, 0);
  for (let x = 65; x < 300; x += 12) rect(x, 60, x + 3, 200, 160); // the drawing, under the lettering too
  for (let x = 150; x < 215; x += 20) rect(x, 100, x + 8, 160, 0);
  const before = data.slice(), inside: Mask = { x: 53, y: 53, w: 254, h: 154, m: new Uint8Array(254 * 154).fill(1) };
  const result = await clean({ data, width: w, height: h }, [{ text, free: false, bubble, inside }], { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(230) } });
  const at = (x: number, y: number) => data[(y * w + x) * 4]!;
  expect(await result.finished).toEqual([true]);
  for (let x = 150; x < 215; x += 20) expect(at(x + 4, 130)).toBeGreaterThan(200); // the letters are gone
  for (let y = 50; y < 210; y++) for (let x = 50; x < 310; x++) if (x < 140 || x > 226) expect(at(x, y)).toBe(before[(y * w + x) * 4]!);
});

test("flecks of a bubble's outline just past the fill are left alone, not sent to the inpainter; a thick blob there still is", async () => {
  const scene = (blob: boolean) => {
    const w = 200, h = 200, data = new Uint8ClampedArray(w * h * 4).fill(255);
    const rect = (x1: number, y1: number, x2: number, y2: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = 0; };
    rect(30, 20, 170, 23); rect(30, 177, 170, 180); rect(30, 20, 33, 180); rect(167, 20, 170, 180); // 3 px outline
    for (let y = 62; y < 135; y += 6) rect(35, y, 35 + (y % 3), y + 1 + (y % 2)); // 1-2 px flecks 2 px inside the outline, detached from the lettering
    rect(48, 60, 53, 120); rect(48, 60, 78, 65); rect(68, 90, 73, 130); // lettering 5 px strokes, 15 px from the left edge
    if (blob) rect(35, 140, 39, 144); // a 4×4 px blob in the same place
    return { w, h, data, text: { x1: 43, y1: 55, x2: 83, y2: 160 } };
  };
  for (const blob of [false, true]) {
    const { w, h, data, text } = scene(blob);
    let calls = 0;
    const result = await clean({ data, width: w, height: h }, [{ text, free: false, bubble: { x1: 30, y1: 20, x2: 170, y2: 180 } }], { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => { calls++; return new Uint8Array(j.rgb.length).fill(255); } } });
    expect(await result.finished).toEqual([true]);
    const px = (x: number, y: number) => data[(y * w + x) * 4]!;
    expect(px(50, 90)).toBe(255); // lettering erased
    expect(result.cleaned[0]!.erased).toBe(true);
    if (!blob) { expect(calls).toBe(0); for (let y = 62; y < 135; y += 6) expect(px(35, y)).toBe(0); } // flecks stay, the net never runs
    else expect(px(37, 142)).toBe(255); // the blob is repainted
  }
});

test("a thin stroke of the lettering cut by the edge of the fill goes whole, a thick blob only where it was taken, a thin fleck far from the lettering not at all", () => {
  // the "O" of korean-116 p3 [26,5321,482,5548]: its ring lies past the edge of the flat fill (x < 50), a few px of it touch the lettering inside it; `edge` is what lies within 3 px of the fill
  const w = 120, h = 60, ring = (lo: number, hi: number) => Uint8Array.from({ length: w * h }, (_, p) => { const d = Math.hypot((p % w) - 54, ((p / w) | 0) - 30); return d >= lo && d <= hi ? 1 : 0; });
  const mask = (m: Uint8Array): Mask => ({ x: 0, y: 0, w, h, m });
  const cut = (m: Uint8Array, keep: (x: number) => boolean) => mask(m.map((v, p) => (v && keep(p % w) ? 1 : 0)));
  for (const [lo, hi, whole] of [[8.5, 10, true], [6, 10.5, false]] as const) { // 1.5 px thick, then 4.5 px thick
    const m = ring(lo, hi), inside = cut(m, (x) => x >= 50), edge = cut(m, (x) => x >= 47 && x < 50);
    const got = unfleck(edge, mask(m), inside, 3);
    expect(got.m.some((v, p) => v && p % w < 47)).toBe(whole); // the ring's far side
    expect(got.m.some((v, p) => v && p % w >= 47 && p % w < 50)).toBe(true); // the part just past the fill goes in both cases
    expect(got.m.some((v, p) => v && p % w >= 50)).toBe(false); // the fill itself is no business of the net
  }
  const fleck = Uint8Array.from({ length: w * h }, (_, p) => ((p % w) === 10 && ((p / w) | 0) >= 20 && ((p / w) | 0) < 30 ? 1 : 0)); // a 1 px line 40 px from the lettering
  const both = ring(8.5, 10).map((v, p) => v | fleck[p]!);
  const got = unfleck(cut(both, (x) => (x >= 47 && x < 50) || x === 10), mask(both), cut(both, (x) => x >= 50), 3);
  expect(got.m.some((v, p) => v && p % w === 10)).toBe(false); // flecks go
});

test("white letters in a thick black outline over busy art are traced as faces plus outline, not as scraps of the art", async () => {
  const w = 220, h = 320, data = new Uint8ClampedArray(w * h * 4).fill(255);
  const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v; };
  for (let y = 0; y < h; y += 12) rect(0, y, w, y + 1, 0); // art: a grid of 11 px white panes,
  for (let x = 0; x < w; x += 12) rect(x, 0, x + 1, h, 0);
  rect(0, 100, w, 140, 0); // and a black band
  const faces: [number, number, number, number][] = [[100, 40, 108, 90], [100, 100, 108, 150], [100, 160, 124, 168], [100, 200, 108, 260]]; // 8 px strokes
  for (const [x1, y1, x2, y2] of faces) rect(x1 - 4, y1 - 4, x2 + 4, y2 + 4, 0); // 4 px outline
  for (const [x1, y1, x2, y2] of faces) rect(x1, y1, x2, y2, 255);
  const text = { x1: 88, y1: 30, x2: 136, y2: 272 }, before = data.slice(), trace: Mask[] = [];
  const result = await clean({ data, width: w, height: h }, [{ text, free: true }], { ignore: [], log: () => {}, trace, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(128) } });
  expect(await result.finished).toEqual([true]);
  const m = trace.at(-1)!, set = (x: number, y: number) => x >= m.x && y >= m.y && x < m.x + m.w && y < m.y + m.h && m.m[(y - m.y) * m.w + x - m.x] === 1;
  for (const [x1, y1, x2, y2] of faces) { expect(set((x1 + x2) >> 1, (y1 + y2) >> 1)).toBe(true); expect(set(x1 - 3, (y1 + y2) >> 1)).toBe(true); } // face and outline
  expect(result.cleaned[0]!.fg).toEqual([255, 255, 255]); // the pen is the white face
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x < 70 || x > 160 || y < 20 || y > 285) expect(data[(y * w + x) * 4]).toBe(before[(y * w + x) * 4]!); // the art far from the lettering is untouched
});

test("a closed bubble whose paper is not one flat colour gives its shape for layout only, flat paper gives the fill", () => {
  const w = 192, h = 160, bubble = { x1: 20, y1: 20, x2: 172, y2: 140 }, text = { x1: 50, y1: 50, x2: 140, y2: 110 };
  const make = (shade: boolean) => {
    const data = new Uint8Array(w * h * 4).fill(255);
    for (let y = 20; y < 140; y++) for (let x = 20; x < 172; x++) {
      const edge = x < 23 || x >= 169 || y < 23 || y >= 137;
      // a faint top-to-bottom gradient (253 to 230 down the paper): within the flood tolerance, far above the flatness test
      const v = edge ? 0 : shade ? 253 - Math.floor((y - 23) / 5) : 253;
      for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v;
    }
    for (let x = 60; x < 125; x += 15) for (let y = 60; y < 80; y++) for (let dx = 0; dx < 5; dx++) for (let c = 0; c < 3; c++) data[(y * w + x + dx) * 4 + c] = 0;
    return data;
  };
  const flat = bubbleInterior(make(false), w, h, bubble, [text], everywhere(w, h));
  expect(flat).not.toBeNull();
  expect(flat!.shape).toBeUndefined();
  const shaded = bubbleInterior(make(true), w, h, bubble, [text], rectMask(23, 23, 169, 137));
  expect(shaded).not.toBeNull();
  expect(shaded!.shape).toBe(true);
  // same flooded shape either way: inside the outline, glyphs included, never the outline
  const at = (r: NonNullable<typeof shaded>, x: number, y: number) => r.mask.m[(y - r.mask.y) * r.mask.w + x - r.mask.x];
  expect(at(shaded!, 70, 70)).toBe(1);
  expect(shaded!.mask.x).toBeGreaterThan(21);
  // a faintly shaded closed rectangle (within the paper tolerance) is a caption container too: laid out in, never painted, so no `shape` and no flatness needed
  expect(flatCaption(make(true), w, h, text)).not.toBeNull();
});

test("a row of a bubble's interior is one run across a speck gap, two runs across a real one", () => {
  const w = 60, row = (gap: number) => { const m = new Uint8Array(w * 8); for (let y = 0; y < 8; y++) for (let x = 5; x < 55; x++) if (x < 25 || x >= 25 + gap) m[y * w + x] = 1; return { x: 0, y: 0, w, h: 8, m }; };
  const clip = { x1: 0, y1: 0, x2: w, y2: 8 };
  expect(interiorSpans(row(4), clip, 40)!.spans[0]).toEqual([5, 55]); // a glyph's antialiasing the flood left out
  expect(interiorSpans(row(4), clip, 10)!.spans[0]).toEqual([5, 55]); // whichever side the centre is on
  expect(interiorSpans(row(20), clip, 40)!.spans[0]).toEqual([45, 55]); // a neck between joined lobes stays a gap
  expect(interiorSpans(row(20), clip, 10)!.spans[0]).toEqual([5, 25]);
});

test("a peanut balloon's interior gives each lobe its own room, a tail's tip does not", () => {
  const w = 120, rows = 30, make = (notch: (y: number) => boolean) => {
    const m = new Uint8Array(w * rows * 4);
    for (let y = 0; y < rows * 4; y++) for (let x = 5; x < 115; x++) if (!(notch(y) && x >= 55 && x < 65)) m[y * w + x] = 1; // 110 wide, split by a 10 px notch
    return { x: 0, y: 0, w, h: rows * 4, m };
  };
  const clip = { x1: 0, y1: 0, x2: w, y2: rows * 4 };
  const peanut = interiorSpans(make((y) => y < 40 || y >= 80), clip, 60)!; // joined only at the waist, rows 40..79
  expect(peanut.lobes).toHaveLength(2);
  expect(peanut.lobes![0]!.spans[0]).toEqual([5, 55]);
  expect(peanut.lobes![1]!.spans[0]).toEqual([65, 115]);
  expect(peanut.lobes![0]!.spans[15]).toEqual([5, 60]); // the waist is cut at the notch: each lobe keeps its half
  expect(peanut.spans.every(([a, b]) => a === 5 && b === 115)).toBe(true); // `spans` is the hull
  expect(interiorSpans(make((y) => y < 8), clip, 60)!.lobes).toBeUndefined(); // two rows of notch
  expect(interiorSpans(make((y) => y >= 40), clip, 60)!.lobes).toBeUndefined(); // art biting into one side, no waist between notches
});

test("a unit joining the columns of an L-shaped balloon is filled inside its outline: the union of its columns reaches the panel outside, which must not seed the flood", async () => {
  const w = 220, h = 240, data = new Uint8ClampedArray(w * h * 4).fill(250); // near-white panel round the balloon
  const set = (x: number, y: number, v: number) => { for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v; };
  const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) set(x, y, v); };
  rect(30, 20, 110, 200, 0); rect(100, 20, 180, 110, 0); // a tall lobe with a short one at its top right: outline 3 px
  rect(33, 23, 107, 197, 255); rect(97, 23, 177, 107, 255);
  const columns = [{ x1: 50, y1: 60, x2: 90, y2: 180 }, { x1: 130, y1: 40, x2: 165, y2: 100 }];
  for (const c of columns) for (let y = c.y1; y < c.y2; y += 20) rect(c.x1, y, c.x2 - 10, y + 5, 0);
  const text = { x1: 50, y1: 40, x2: 165, y2: 180 }; // the corner of this box (150, 150) lies outside the balloon
  const before = data.slice();
  const result = await clean({ data, width: w, height: h }, [{ text, free: false, bubble: { x1: 30, y1: 20, x2: 180, y2: 200 }, columns }], { ignore: [], log: () => {} });
  expect(await result.finished).toEqual([true]);
  expect(result.cleaned[0]!.interior).toBeDefined();
  const px = (x: number, y: number) => data[(y * w + x) * 4]!;
  expect(px(70, 61)).toBe(255); // lettering erased
  expect(px(150, 150)).toBe(before[(150 * w + 150) * 4]!); // the panel outside is not painted
});

// A balloon (3 px outline, paper flat or a faint top-to-bottom gradient) holding 5 px strokes of lettering and a 3 px line across the
// paper, set at (OX, OY) of a larger page so that page, interior mask and lettering mask all have different origins. `at` shifts scene
// coordinates onto the page.
const OX = 37, OY = 53;
type Scene = { line?: [number, number, number, number]; delta?: number; strokes?: number[]; strokeEnd?: number; text?: Box };
function ghostScene({ line = [33, 98, 130, 101], delta = 29, strokes = [60, 80, 100, 120, 140], strokeEnd = 105, text = { x1: 50, y1: 60, x2: 170, y2: 110 } }: Scene = {}) {
  const w = 300, h = 280, data = new Uint8ClampedArray(w * h * 4).fill(255);
  const rect = (x1: number, y1: number, x2: number, y2: number, v: number) => {
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) for (let c = 0; c < 3; c++) data[((y + OY) * w + x + OX) * 4 + c] = v;
  };
  rect(30, 20, 190, 180, 0);
  rect(33, 23, 187, 177, 255);
  rect(line[0], line[1], line[2], line[3], 255 - delta);
  for (const x of strokes) rect(x, 70, x + 5, strokeEnd, 0);
  const at = (b: Box): Box => ({ x1: b.x1 + OX, y1: b.y1 + OY, x2: b.x2 + OX, y2: b.y2 + OY });
  return { w, h, data, text: at(text), bubble: at({ x1: 26, y1: 16, x2: 194, y2: 184 }), clip: at({ x1: 28, y1: 18, x2: 192, y2: 182 }) };
}
const cleanScene = (s: ReturnType<typeof ghostScene>) =>
  clean({ data: s.data, width: s.w, height: s.h }, [{ text: s.text, free: false, bubble: s.bubble }], { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(255) } });
/** The run of the interior row holding scene row `y`. */
const rowAt = (r: { y0: number; step: number; spans: [number, number][] }, y: number) => r.spans[Math.floor((y + OY - r.y0) / r.step)]!;
const width = (r: { y0: number; step: number; spans: [number, number][] }, y: number) => rowAt(r, y)[1] - rowAt(r, y)[0];

test("a faint line across the paper does not cut the layout rows of a flat balloon", async () => {
  const s = ghostScene();
  const { interior } = (await cleanScene(s)).cleaned[0]!;
  expect(interior!.shape).toBeUndefined();
  for (const y of [80, 90, 99]) expect(width(interior!, y)).toBeGreaterThan(140); // whole rows, no slivers between the strokes
});

test("the repair leaves out a crisp break, a thick one, and a ghost line outside the lettering's box", async () => {
  const wide = (s: ReturnType<typeof ghostScene>) => cleanScene(s).then((r) => r.cleaned[0]!.interior!);
  // a line far over SOFT (a panel line, or art) is a wall, and one thicker than `reach` is not a pocket: the row at the line stays cut at its end
  // (the strokes stop above the line, so it joins no lettering)
  const crisp = await wide(ghostScene({ delta: 150, strokeEnd: 94 })), thick = await wide(ghostScene({ line: [33, 94, 130, 106], strokeEnd: 90 }));
  expect(width(crisp, 99)).toBeLessThan(70);
  expect(width(thick, 100)).toBeLessThan(70);
  // the same line from the outline to the strokes, but the lettering's box starts at the strokes: the part of the line left of it is not the lettering's doing
  const narrow = await wide(ghostScene({ text: { x1: 90, y1: 60, x2: 170, y2: 110 } }));
  expect(rowAt(narrow, 99)[0]).toBeGreaterThanOrEqual(82 + OX); // padded box x1
  expect(width(narrow, 99)).toBeGreaterThan(90); // but inside it the row is whole
});

test("a repair that gives no row more than REPAIR_GAIN bridges keeps the flooded rows; without a lettering trace the pockets are still closed", () => {
  // a 17 px stub of faint line at the outline's far side, half of it inside the lettering's box
  const s = ghostScene({ line: [170, 98, 187, 101], strokes: [60, 80, 100], strokeEnd: 94 });
  const found = bubbleInterior(s.data, s.w, s.h, s.bubble, [s.text], everywhere(s.w, s.h))!, cx = (s.text.x1 + s.text.x2) / 2, area = { x1: s.text.x1 - 8, y1: s.text.y1 - 8, x2: s.text.x2 + 8, y2: s.text.y2 + 8 };
  const plain = interiorSpans(found.mask, s.clip, cx)!, got = roomSpans(s.data, s.w, found.mask, undefined, found.color, area, s.clip, cx)!;
  expect(got).toEqual(plain); // the pocket would widen the row by 8 px: under 2 bridges
  // a line from the outline through the box: the gain is the whole row, and no lettering trace is needed for it
  const full = ghostScene({ line: [33, 98, 170, 101], strokes: [], delta: 29 }), f = bubbleInterior(full.data, full.w, full.h, full.bubble, [full.text], everywhere(full.w, full.h))!;
  const fa = { x1: full.text.x1 - 8, y1: full.text.y1 - 8, x2: full.text.x2 + 8, y2: full.text.y2 + 8 };
  expect(width(interiorSpans(f.mask, full.clip, cx)!, 99)).toBeLessThan(100);
  expect(width(roomSpans(full.data, full.w, f.mask, undefined, f.color, fa, full.clip, cx)!, 99)).toBeGreaterThan(120);
});

test("a single unset pixel across the interior is the flood's staircase and stays out, two are paper; the mask keeps its own origin", () => {
  const w = 60, h = 40, px = new Uint8ClampedArray(w * h * 4).fill(255), s: Mask = { x: 12, y: 9, w: 30, h: 20, m: new Uint8Array(30 * 20).fill(1) };
  for (let x = 0; x < s.w; x++) { s.m[5 * s.w + x] = 0; s.m[10 * s.w + x] = 0; s.m[11 * s.w + x] = 0; } // mask rows 5 (one) and 10-11 (two) are unset
  const grown = layoutRoom(px, w, s, undefined, [255, 255, 255], { x1: 0, y1: 0, x2: w, y2: h });
  expect(grown.m[5 * s.w + 7]).toBe(0);
  expect(grown.m[10 * s.w + 7]).toBe(1);
  expect(grown.m[11 * s.w + 7]).toBe(1);
  expect({ x: grown.x, y: grown.y }).toEqual({ x: 12, y: 9 });
});

test("a one-row crack between rows the lettering trace filled is no staircase of the flood: it is paper", () => {
  const w = 60, h = 40, px = new Uint8ClampedArray(w * h * 4).fill(255), s: Mask = { x: 12, y: 9, w: 30, h: 20, m: new Uint8Array(30 * 20).fill(1) };
  const ink: Mask = { x: 12, y: 9, w: 30, h: 20, m: new Uint8Array(30 * 20) };
  for (let y = 5; y < 13; y++) for (let x = 10; x < 20; x++) { s.m[y * s.w + x] = 0; if (y !== 8) ink.m[y * s.w + x] = 1; } // a pocket of the flood, lettering all through it but one row
  const grown = layoutRoom(px, w, s, ink, [255, 255, 255], { x1: 0, y1: 0, x2: w, y2: h });
  expect(grown.m[8 * s.w + 15]).toBe(1);
  expect(grown.m[6 * s.w + 15]).toBe(1);
});

test("the flood's ring along an outline is no shade band: a long run beside the flood stays out, a band away from it is paper", () => {
  const w = 60, h = 60, px = new Uint8ClampedArray(w * h * 4).fill(255), s: Mask = { x: 3, y: 4, w: 40, h: 40, m: new Uint8Array(40 * 40).fill(1) };
  for (let y = 5; y < 30; y++) s.m[y * s.w] = 0; // the outline's side: column 0 unset for 25 rows (over `BRIDGE`), the flood a pixel from it
  for (let y = 12; y < 30; y++) for (let x = 10; x < 30; x++) s.m[y * s.w + x] = 0; // a band of the flood's cut, 18 rows deep, between flooded rows, far from the flood's side
  const grown = layoutRoom(px, w, s, undefined, [255, 255, 255], { x1: 0, y1: 0, x2: 1, y2: 1 });
  expect(grown.m[20 * s.w]).toBe(0); // beside the flood: the ring
  expect(grown.m[20 * s.w + 20]).toBe(1); // the band
});

test("a shade band is judged against the flood's paper, never against ink the lettering trace added at its end", () => {
  const w = 60, h = 60, px = new Uint8ClampedArray(w * h * 4).fill(255), s: Mask = { x: 3, y: 4, w: 40, h: 40, m: new Uint8Array(40 * 40).fill(1) };
  const ink: Mask = { x: 3, y: 4, w: 40, h: 40, m: new Uint8Array(40 * 40) };
  const paint = (y: number, v: number) => { for (let x = 3 + 10; x < 3 + 30; x++) px.fill(v, ((4 + y) * w + x) * 4, ((4 + y) * w + x) * 4 + 3); };
  for (let y = 5; y < 31; y++) for (let x = 10; x < 30; x++) { s.m[y * s.w + x] = 0; if (y < 9 || y > 26) { ink.m[y * s.w + x] = 1; paint(y, 185); } else paint(y, 205); } // a pocket: ink rows (185) at both ends of a 18 row band at 205, 50 off the paper (255)
  const grown = layoutRoom(px, w, s, ink, [255, 255, 255], { x1: 0, y1: 0, x2: w, y2: h });
  expect(grown.m[18 * s.w + 20]).toBe(0); // the band is no shade of the ink beside it
  expect(grown.m[6 * s.w + 20]).toBe(1); // the ink itself is the room's
});

test("lettering that pokes out of a closed balloon seeds no panel, whatever box the balloon's room is clipped to", async () => {
  // a 3 px outline balloon (30,20)-(170,180) on white; its lettering box runs out to x 240 over the panel; the balloon's room may reach the whole lettering (`bubble`), the flood is seeded inside the detector's box (`detected`)
  const w = 300, h = 220, data = new Uint8ClampedArray(w * h * 4).fill(255), rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.fill(v, (y * w + x) * 4, (y * w + x) * 4 + 3); };
  rect(30, 20, 170, 180, 0); rect(33, 23, 167, 177, 255);
  for (const x of [60, 90, 120]) rect(x, 60, x + 5, 130, 0);
  const text = { x1: 30, y1: 40, x2: 240, y2: 150 }, detected = { x1: 30, y1: 20, x2: 170, y2: 180 }, bubble = { x1: 30, y1: 20, x2: 240, y2: 180 };
  const run = (job: { detected?: Box }) => clean({ data, width: w, height: h }, [{ text, free: false, bubble, inside: rectMask(33, 23, 167, 177), ...job }], { ignore: [], log: () => {}, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(255) } });
  const { cleaned } = await run({ detected });
  expect(cleaned[0]!.rejected).toBeUndefined();
  expect(cleaned[0]!.interior).toBeDefined();
  expect(Math.max(...cleaned[0]!.interior!.spans.map(([, r]) => r))).toBeLessThanOrEqual(170); // inside the outline
});

// Guard that never fired on the 50-page suite, kept for free text with no glyph trace whose local-contrast mask takes about half its box.
test("free text with no glyph trace is erased from its local contrast mask at any size, a detected bubble's only under 45% of the box", async () => {
  // lettering as a comb joined by a spine that crosses the whole box (no glyph trace takes it for lettering), on lightly textured art
  const w = 200, h = 120, art = new Uint8ClampedArray(w * h * 4).fill(255), net = { maxSide: 512, run: async (j: { rgb: Uint8Array }) => new Uint8Array(j.rgb.length).fill(180) };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) art[(y * w + x) * 4 + c] = 180 + ((x * 7 + y * 13) % 21) - 10;
  for (let x = 40; x < 160; x++) for (let y = 44; y < 47; y++) for (let c = 0; c < 3; c++) art[(y * w + x) * 4 + c] = 20;
  for (let x = 58; x < 142; x++) if ((x - 58) % 12 < 4) for (let y = 44; y < 76; y++) for (let c = 0; c < 3; c++) art[(y * w + x) * 4 + c] = 20;
  const text = { x1: 60, y1: 40, x2: 140, y2: 80 };
  const free = await clean({ data: art.slice(), width: w, height: h }, [{ text, free: true }], { ignore: [], log: () => {}, net });
  expect(free.cleaned[0]!.rejected).toBeUndefined();
  expect(free.cleaned[0]!.erased).toBe(true);
  const bubble = { x1: 40, y1: 30, x2: 160, y2: 90 };
  const boxed = await clean({ data: art.slice(), width: w, height: h }, [{ text, free: false, bubble }], { ignore: [], log: () => {}, net });
  expect(boxed.cleaned[0]!.rejected).toBeDefined();
}, 30_000);

// Glow lettering: white cores in an orange glow on a cream surface that darkens at the left towards the glow's colour (the real case: a "Rolled omelette"
// sound effect on a yellow gradient, white glyph cores left as blobs after the erase). The ordinary trace is the whole lettering, but `glyphMask`'s gate drops it
// (its commonest ink colour is the glow's pale outskirts, under 120 from the surface); the tone retrace takes the white core for the surface and reaches the
// cores through the tone pixels beside the glow, so a glyph whose glow fades into the surface is missed and a face wider than the growth is left hollow.
// Pseudo-random JPEG-like noise, the same every run. `shift`: how far the second and third glyph are moved left, so that the glows touch. `p`: surface at the left and right, glow colour and strength, sigma and core width in px, the rim round the core.
type Glow = { bgL: number[]; bgR: number[]; glow: number[]; strength: number; sigma: number; coreW: number; rim: number; rimA: number; noise: number };
async function glowCoresLeft(p: Glow, k: number, shift: number) {
  const w = 240 * k, h = 120 * k, data = new Uint8ClampedArray(w * h * 4).fill(255), core = new Uint8Array(w * h), white = [255, 252, 238], rimColor = [232, 179, 135];
  const segs = ([[40, 40, 40, 80], [40, 60, 62, 60], [62, 44, 62, 78], [90, 44, 130, 44], [130, 44, 130, 78], [90, 78, 130, 78], [160, 42, 190, 80], [190, 42, 162, 82]] as number[][]).map((s, i) => s.map((v, j) => (v - (i >= 3 && j % 2 === 0 ? shift : 0)) * k) as [number, number, number, number]);
  const near = (x: number, y: number) => Math.min(...segs.map(([x1, y1, x2, y2]) => { const dx = x2 - x1, dy = y2 - y1, t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy))); return Math.hypot(x - x1 - t * dx, y - y1 - t * dy); }));
  let seed = 7;
  const noise = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed / 4294967296 - 0.5) * 2 * p.noise; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = near(x, y), a = p.strength * Math.exp(-((d / p.sigma) ** 2) / 2), o = (y * w + x) * 4, r = p.coreW / 2;
    const c = p.bgL.map((v, i) => v + (p.bgR[i]! - v) * (x / w)).map((v, i) => v + (p.glow[i]! - v) * a);
    const px = d <= r - 0.5 ? white : d < r + p.rim + 0.5 ? c.map((v, i) => v + (rimColor[i]! - v) * p.rimA) : c;
    if (d <= r - 0.5) core[y * w + x] = 1;
    for (let i = 0; i < 3; i++) data[o + i] = px[i]! + noise();
  }
  const trace: Mask[] = [], net = { maxSide: 512, run: async (j: { rgb: Uint8Array }) => new Uint8Array(j.rgb.length).fill(128) };
  const result = await clean({ data, width: w, height: h }, [{ text: { x1: 36 * k, y1: 36 * k, x2: 196 * k, y2: 86 * k }, free: true }], { ignore: [], log: () => {}, trace, net });
  expect(await result.finished).toEqual([true]);
  let cores = 0, left = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (core[y * w + x]) { cores++; if (!trace.some((m) => x >= m.x && y >= m.y && x < m.x + m.w && y < m.y + m.h && m.m[(y - m.y) * m.w + x - m.x])) left++; }
  return { cores, left };
}
test("the cores of glow lettering are erased with their glow, also where the glow fades into a darker surface", async () => {
  const r = await glowCoresLeft({ bgL: [254, 192.02, 172.51], bgR: [255, 240.22, 227.02], glow: [251.03, 162.45, 91.03], strength: 0.9223, sigma: 6.0242, coreW: 4.5933, rim: 0.1857, rimA: 0.8157, noise: 4.603 }, 1.5, 30);
  expect(r.cores).toBeGreaterThan(1000);
  expect(r.left).toBe(0); // 252 white core pixels of the left glyph stayed
}, 30_000);
test("the face of glow lettering wider than the retrace grows is erased too: the holes the glow and its rim enclose are filled", async () => {
  const r = await glowCoresLeft({ bgL: [254, 204.57, 193.99], bgR: [255, 247.94, 220.28], glow: [250.52, 154.1, 100.5], strength: 0.8878, sigma: 5.7729, coreW: 21.806, rim: 0.622, rimA: 0.7762, noise: 1.7353 }, 2, 0);
  expect(r.cores).toBeGreaterThan(10000);
  expect(r.left).toBe(0); // 4589 core pixels stayed
}, 30_000);

// Outlined lettering with a soft shadow over speed lines (the shape of ja-b1 p120 "本当に気持ちいい…"): the mask the net repaints must reach the end of the
// shadow. A hole that stops inside the fade hands the net a dark ramp to extend inward, and it paints a smear where each glyph was.
test("the net's hole takes the whole shadow round outlined lettering over speed lines", async () => {
  const w = 240, h = 320, faces = [[100, 40, 108, 90], [100, 100, 108, 150], [100, 160, 124, 168], [100, 200, 108, 260]] as const;
  const far = (x: number, y: number) => Math.min(...faces.map(([x1, y1, x2, y2]) => Math.max(x1 - x, x - (x2 - 1), y1 - y, y - (y2 - 1), 0))); // Chebyshev distance from the faces
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = far(x, y), v = d === 0 ? 10 : d <= 5 ? 255 : d <= 14 ? 100 + ((d - 6) * 140) / 8 : x % 4 === 0 ? 170 : 245; // face, 5 px outline, shadow fading from 100 to 240 over d 6-14, paper with speed lines
    for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = v;
  }
  const before = data.slice(), trace: Mask[] = [];
  const result = await clean({ data, width: w, height: h }, [{ text: { x1: 80, y1: 24, x2: 144, y2: 276 }, free: true }], { ignore: [], log: () => {}, trace, net: { maxSide: 512, run: async (j) => new Uint8Array(j.rgb.length).fill(128) } });
  expect(await result.finished).toEqual([true]);
  const m = trace.at(-1)!, held = (d: number) => { // every pixel d px from the faces, left of the third face, is in the mask
    for (let y = 100; y < 150; y++) for (let x = 0; x < 100; x++) if (far(x, y) === d && !m.m[(y - m.y) * m.w + x - m.x]) return false;
    return true;
  };
  expect(held(5)).toBe(true); // the outline
  expect(held(13)).toBe(true); // the shadow, nearly to its end
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (far(x, y) > 24) for (let c = 0; c < 3; c++) expect(data[(y * w + x) * 4 + c]).toBe(before[(y * w + x) * 4 + c]!); // the art far from the lettering is untouched
});

// `glowMask`: lettering `s` (a 30 x 60 rectangle) on white paper, its surround at chamfer distance k from the mask `prof[k]` levels dark (0 beyond the array), grown 1 px at a time to the end of the ramp.
const glowOn = (prof: number[], lines = false) => {
  const w = 200, h = 220, m = new Uint8Array(w * h), s = { x: 0, y: 0, w, h, m };
  for (let y = 80; y < 140; y++) for (let x = 85; x < 115; x++) m[y * w + x] = 1;
  const d = distance(m, w, h, 1), px = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let q = 0; q < w * h; q++) {
    const v = m[q] ? 0 : 255 - (prof[Math.ceil(d[q]!)] ?? 0) - (lines && q % w % 4 === 0 ? 70 : 0);
    for (let c = 0; c < 3; c++) px[q * 4 + c] = v;
  }
  // the ring (px from the mask) the grown mask reaches: the largest k with a set pixel
  return (lineH = 20) => { const g = glowMask(px, w, h, s, lineH); let reach = 0; for (let q = 0; q < g.m.length; q++) if (g.m[q]) reach = Math.max(reach, Math.ceil(d[(g.y + ((q / g.w) | 0)) * w + g.x + (q % g.w)]!)); return reach; };
};
test("a glow attached to the lettering is taken to the end of its ramp and 4 px past, other fades are left alone", () => {
  expect(glowOn([0, 60, 40, 25, 12, 5])()).toBe(10); // the ramp ends at the first shell on the surface (6), and the hole goes 4 px past it
  expect(glowOn([0, 60, 40, 25, 12, 5], true)()).toBe(10); // speed lines (every 4th column) do not move the medians
  expect(glowOn([0, 0, 0, 0, 0, 60, 40, 25, 12, 5])()).toBe(14); // the deepest shell may lie 5 shells out (paper between it and the mask)...
  expect(glowOn([0, 0, 0, 0, 0, 0, 60, 40, 25, 12, 5])()).toBe(0); // ...6 out is a ring of other art (a bubble's outline), unchanged
  expect(glowOn([0, 16, 12, 8, 4])()).toBe(9); // a deepest shell 16 off is glow...
  expect(glowOn([0, 15, 12, 8, 4])()).toBe(0); // ...15 off is not
  expect(glowOn([0, 60, 40, 25, 12, 7, 7, 7])()).toBe(9); // the ramp ends 7 off the surface: taken
  expect(glowOn([0, 60, 40, 25, 12, 8, 8, 8])()).toBe(0); // 8 off: the fade never reached the surface (a step edge), unchanged
  expect(glowOn(Array.from({ length: 40 }, (_, k) => 90 - 2 * k))()).toBe(0); // a ramp still running at the reach (30 px) is no glow of the lettering
  const slow = [0, 50, 45, 40, 35, 30, 25, 20, 15, 10, 5];
  expect(glowOn(slow)()).toBe(15); // an 11 px ramp of a 20 px line (reach 30) is a glow...
  expect(glowOn(slow)(9)).toBe(15); // a 9 px line (reach 14) sees it to its end, with the 3 shells of surface beyond...
  expect(glowOn(slow)(8)).toBe(0); // ...an 8 px line (reach 12) does not: the fade is still running in the shells that stand for the surface
});
test("a surface with no glow, a gradient or a step edge is left alone", () => {
  const w = 200, h = 220, m = new Uint8Array(w * h);
  for (let y = 80; y < 140; y++) for (let x = 85; x < 115; x++) m[y * w + x] = 1;
  const s = { x: 0, y: 0, w, h, m };
  const page = (v: (x: number, y: number) => number) => { const px = new Uint8ClampedArray(w * h * 4); for (let q = 0; q < w * h; q++) for (let c = 0; c < 3; c++) px[q * 4 + c] = v(q % w, (q / w) | 0); return px; };
  for (const v of [() => 255, (x: number) => 100 + x * 0.7, (x: number) => (x < 100 ? 60 : 255)]) expect(glowMask(page(v), w, h, s, 20)).toBe(s);
});

// Large lettering in a small balloon leaves a text-free corner, too close together to say what the paper is: the paper beside the letters is sampled too.
test("a balloon whose lettering leaves only one corner free is still a flat one", () => {
  const w = 140, h = 140, px = new Uint8ClampedArray(w * h * 4).fill(255), fill = (x1: number, y1: number, x2: number, y2: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) px.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3); };
  fill(20, 20, 120, 23); fill(20, 117, 120, 120); fill(20, 20, 23, 120); fill(117, 20, 120, 120);
  const texts = [{ x1: 26, y1: 26, x2: 114, y2: 88 }, { x1: 54, y1: 26, x2: 114, y2: 114 }];
  for (let y = 32; y < 74; y += 12) for (let x = 32; x < 108; x += 12) fill(x, y, x + 5, y + 6);
  for (let y = 90; y < 108; y += 12) for (let x = 60; x < 108; x += 12) fill(x, y, x + 5, y + 6);
  const found = bubbleInterior(px, w, h, { x1: 20, y1: 20, x2: 120, y2: 120 }, texts, everywhere(w, h));
  expect(found?.shape).toBeFalsy();
  expect(found?.color).toEqual([255, 255, 255]);
});
