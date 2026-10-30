import { expect, test } from "bun:test";
import { clean } from "./erase";
import { inpaint, segMask, seeThrough, wantsLama, type Inpainter, type Route } from "../src/inpaint";
import type { SegFn } from "../src/seg";
import { createPool, type PoolHost } from "../src/pool";
import { createEraseStatus, ensureModel, throttled } from "../src/erase-status";
import type { ModelFile, Store } from "../src/models";
import type { MangaStatus } from "../src/manga-ocr";
import { extractSeg } from "../src/seg";
import { unfix } from "../src/lama";
import type { Box, Mask } from "../src/pixels";
import { asFetch } from "./fetch-mock";

// ---- a tiny protobuf encoder for synthetic ONNX graphs ----
const varint = (n: number) => { const o: number[] = []; for (; n > 127; n = Math.floor(n / 128)) o.push((n % 128) | 128); o.push(n); return o; };
const ld = (field: number, p: number[]) => [...varint(field * 8 + 2), ...varint(p.length), ...p];
const str = (field: number, s: string) => ld(field, [...new TextEncoder().encode(s)]);
const dims = (d: (number | string)[]) => d.flatMap((x) => ld(1, typeof x === "number" ? [0x08, ...varint(x)] : str(2, x)));
const info = (name: string, d: (number | string)[]) => [...str(1, name), ...ld(2, ld(1, [0x08, 1, ...ld(2, dims(d))]))];
const node = (name: string, inputs: string[], outputs: string[]) => [...inputs.flatMap((i) => str(1, i)), ...outputs.flatMap((o) => str(2, o)), ...str(3, name), ...str(4, "Op")];
const tensor = (name: string, bytes: number) => [...str(8, name), ...ld(9, new Array(bytes).fill(7))];

test("unfix turns the fixed height and width of the input into symbols in place, same length, and leaves everything else", () => {
  const graph = [
    ...ld(1, node("n", ["input"], ["output"])), ...ld(5, tensor("w", 50)),
    ...ld(11, info("input", [1, 4, 512, 512])), ...ld(12, info("output", ["batch", 3, "batch", "w"])),
  ];
  const model = Uint8Array.from([0x08, 7, ...ld(7, graph), ...str(2, "producer")]);
  const before = model.slice(), out = unfix(model);
  expect(out).toBe(model);
  expect(out.length).toBe(before.length);
  const diff = [...out].flatMap((v, i) => (v !== before[i] ? [i] : []));
  expect(diff.length).toBeLessThanOrEqual(6); // two 3-byte dims (`08 80 04` -> `12 01 h`): at most 3 changed bytes each
  // the patched dims read back as dim_param "h" and "w"; the input's batch and channel and the output's symbols stay
  const text = new TextDecoder("latin1").decode(out);
  expect(text.includes("\x12\x01h\x0a\x03\x12\x01w")).toBe(true);
  expect(text.includes("batch")).toBe(true);
  expect(() => unfix(out)).toThrow(/found 0/); // nothing fixed left: not the model we expect
});

test("extractSeg keeps the nodes and weights `seg` depends on, with symbolic input and output sizes", () => {
  const graph = [
    ...ld(1, node("a", ["images", "wa"], ["x"])), ...ld(1, node("b", ["x", "wb"], ["seg"])), ...ld(1, node("c", ["images", "wc"], ["blk"])), ...ld(1, node("d", ["x", "wd"], ["det"])),
    ...ld(5, tensor("wa", 10)), ...ld(5, tensor("wb", 10)), ...ld(5, tensor("wc", 1000)), ...ld(5, tensor("wd", 1000)),
    ...ld(11, info("images", [1, 3, 1024, 1024])), ...ld(12, info("blk", [1, 5])), ...ld(12, info("seg", [1, 1, 1024, 1024])), ...ld(12, info("det", [1, 2, 1024, 1024])),
    ...ld(13, info("x", [1, 8, 512, 512])),
  ];
  const model = Uint8Array.from([0x08, 7, ...ld(7, graph)]);
  const out = new TextDecoder("latin1").decode(extractSeg(model));
  for (const kept of ["Op", "wa", "wb", "images", "seg", "oh", "ow"]) expect(out.includes(kept)).toBe(true);
  for (const dropped of ["wc", "wd", "blk", "det"]) expect(out.includes(dropped)).toBe(false);
  expect(extractSeg(model).length).toBeLessThan(model.length / 4);
  expect(() => extractSeg(Uint8Array.from([0x08, 7, ...ld(7, ld(1, node("a", ["i"], ["o"])))]))).toThrow(/seg/);
});

// ---- routing ----
const rect = (x: number, y: number, w: number, h: number): Mask => ({ x, y, w, h, m: new Uint8Array(w * h).fill(1) });
const page = (w: number, h: number) => new Uint8ClampedArray(w * h * 4).fill(200);
const box = (x: number, y: number, w: number, h: number) => ({ x1: x, y1: y, x2: x + w, y2: y + h });

test("routing sends AOT-bad units to LaMa and keeps white-bubble thin lettering and bubble fills with AOT (bake-off cases)", () => {
  // [mask px, free, interior] of the units the bake-off measured: n from inpaint-bakeoff.md (per unit), flags from the working-tree cleaner log
  const bad: [string, number, boolean, boolean][] = [
    ["p13-1 SFX on hair (bubble, interior rejected)", 3680, false, false], ["p10-0 SFX in small bubble", 5956, false, false], ["p80-0 large SFX", 51205, false, false],
    ["p90-0 logo (free)", 27332, true, false], ["p90-1 label (free)", 40194, true, false], ["ss115p3-1 watermark (free)", 53185, true, false],
    ["x001pipe cover title (free)", 13087, true, false], ["p68-1 speed lines (free)", 14484, true, false],
  ];
  const thin: [string, number, boolean, boolean][] = [
    ["p4-0 heart in white bubble", 1295, false, false], ["p17 unit 1 (two bubbles on hair)", 1705, false, false], ["p17 unit 2", 2050, false, false],
    ["p68-2", 1163, false, false], ["p36-0 outline specks", 78, false, true], ["bubble fill leftovers", 2039, false, true], ["big mask but flat-filled bubble", 8000, false, true],
  ];
  const text = box(0, 0, 100, 100);
  for (const [name, n, free, interior] of bad) expect([name, wantsLama({ text, free, interior, flat: false }, n)]).toEqual([name, true]);
  for (const [name, n, free, interior] of thin) expect([name, wantsLama({ text, free, interior, flat: false }, n)]).toEqual([name, false]);
});

test("see-through captions: a partial share of the text box in a bubble over art; solid SFX (whole box), free text and lettering on a flat surface are not", () => {
  const text = box(478, 643, 80, 146); // senmanga p1 unit 3: 8878 px = 0.76 of the box
  expect(seeThrough({ text, free: false, interior: false, flat: false }, 8878)).toBe(true);
  expect(seeThrough({ text: box(0, 0, 99, 142), free: false, interior: false, flat: false }, 10882)).toBe(true); // unit 5, 0.77
  expect(seeThrough({ text: box(0, 0, 105, 174), free: false, interior: false, flat: false }, 10503)).toBe(true); // unit 6, 0.57
  expect(seeThrough({ text: box(774, 45, 131, 391), free: false, interior: false, flat: false }, 51205)).toBe(false); // p80-0 SFX, 1.0
  expect(seeThrough({ text, free: true, interior: false, flat: false }, 8878)).toBe(false);
  // es-strip es-121 p1 "AAH♥ AAH♥" in a soft pink bubble: 63824 px = 0.69 of its box on a flat surround (0.97), glow and outline are lettering
  expect(seeThrough({ text: box(211, 915, 423, 219), free: false, interior: false, flat: true }, 63824)).toBe(false);
});

const route = (over: Partial<Route> = {}): Route => ({ text: box(10, 10, 60, 60), free: true, interior: false, flat: false, ...over });

test("without LaMa every mask goes to AOT, and LaMa routing never changes a pixel outside the masks", async () => {
  const w = 300, h = 300, px = page(w, h), before = px.slice(), calls: string[] = [];
  const net: Inpainter = { maxSide: 512, run: async (j) => { calls.push(`aot ${j.width}x${j.height}`); return new Uint8Array(j.width * j.height * 3).fill(10); } };
  const r = await inpaint(px, w, h, [rect(20, 20, 70, 70)], net, [route()]);
  expect(calls.length).toBe(1);
  expect(r.fell).toEqual([]);
  net.lama = { maxSide: 512, run: async (j) => { calls.push(`lama ${j.width}x${j.height}`); return new Uint8Array(j.width * j.height * 3).fill(99); } };
  const px2 = before.slice(), r2 = await inpaint(px2, w, h, [rect(20, 20, 70, 70)], net, [route()]);
  expect(calls[1]).toMatch(/^lama /);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, inside = x >= 20 && x < 90 && y >= 20 && y < 90;
    expect(px2[i]).toBe(inside ? 99 : 200);
  }
  expect(r2.crops).toBe(1);
});

test("LaMa windows are multiples of 16, at least 192, inside the page, with 48 px of context", async () => {
  const w = 600, h = 500, sizes: [number, number][] = [];
  const net: Inpainter = { maxSide: 512, run: async (j) => j.rgb, lama: { maxSide: 512, run: async (j) => { sizes.push([j.width, j.height]); return j.rgb; } } };
  await inpaint(page(w, h), w, h, [rect(100, 100, 61, 70), rect(0, 400, 90, 100)], net, [route(), route()]);
  for (const [cw, ch] of sizes) { expect(cw % 16).toBe(0); expect(ch % 16).toBe(0); expect(cw).toBeGreaterThanOrEqual(192); expect(cw).toBeLessThanOrEqual(w); expect(ch).toBeLessThanOrEqual(h); }
  expect(sizes.sort((a, b) => a[1] - b[1])).toEqual([[192, 192], [192, 208]]);
});

test("a LaMa window up to 3× the cap is shrunk to fit and enlarged back; a longer mask is tiled at full resolution, not refused", async () => {
  const w = 500, h = 2600;
  // 600 and 1100 px tall: 1.4× and 2.3× windows, shrunk (one call each); 1900 px tall: 3.9×, the free column of b2 p29 (refused before: "432×1984 window is more than 3× the 512 px cap", the group went to AOT)
  for (const [mh, calls] of [[600, 1], [1100, 1], [1900, 5]] as const) {
    const seen: [number, number][] = [], aot: number[] = [];
    const net: Inpainter = { maxSide: 512, run: async (j) => { aot.push(j.width); return new Uint8Array(j.width * j.height * 3).fill(5); }, lama: { maxSide: 512, run: async (j) => { seen.push([j.width, j.height]); return new Uint8Array(j.width * j.height * 3).fill(77); } } };
    const px = page(w, h), r = await inpaint(px, w, h, [rect(100, 300, 320, mh)], net, [route()]);
    expect(r.fell).toEqual([]);
    expect(aot).toEqual([]);
    expect(r.lama).toBe(calls);
    for (const [cw, ch] of seen) { expect(cw).toBeLessThanOrEqual(512); expect(ch).toBeLessThanOrEqual(512); }
    if (calls > 1) expect(seen.every(([cw]) => cw === 320 + 96)).toBe(true); // tiles keep their full width: no shrinking
    for (let y = 280; y < 320 + mh; y++) for (const x of [99, 100, 260, 419, 420]) expect(px[(y * w + x) * 4]).toBe(x >= 100 && x < 420 && y >= 300 && y < 300 + mh ? 77 : 200); // every masked pixel painted, none beside
  }
});

test("a LaMa error or a missing model repaints the unit with AOT, restores nothing it did not paint, and reports why", async () => {
  const w = 300, h = 300, px = page(w, h), notes: string[] = [];
  const net: Inpainter = { maxSide: 512, run: async (j) => new Uint8Array(j.width * j.height * 3).fill(10), lama: { maxSide: 512, run: async () => { throw new Error("lama model is not downloaded yet"); } } };
  const r = await inpaint(px, w, h, [rect(20, 20, 70, 70), rect(200, 200, 20, 20)], net, [route(), route({ interior: true })]);
  notes.push(...r.fell);
  expect(r.failed.size).toBe(0);
  expect(notes).toEqual(["LaMa failed, AOT used: lama model is not downloaded yet"]);
  expect(px[(50 * w + 50) * 4]).toBe(10);
  expect(px[(210 * w + 210) * 4]).toBe(10);
});

test("a see-through caption's mask becomes the grown glyph mask inside the text box + 12 px; a weak or failed segmentation keeps the pixel mask", async () => {
  const w = 400, h = 400, text = box(100, 100, 100, 100), painted: number[] = [];
  const mk = (seg: () => Promise<Uint8Array>): Inpainter => ({ maxSide: 512, run: async (j) => j.rgb, lama: { maxSide: 512, run: async (j) => { painted.push(j.mask.reduce((a, v) => a + v, 0)); return j.rgb; }, seg } });
  // pixel mask: 80% of the text box (8000 px, see-through share 0.8), glyphs: a 20×20 block at the box centre (+5 px = 30×30)
  const pixel = rect(100, 100, 100, 80), r = route({ text, free: false, interior: false });
  let crop: { width: number; height: number } | undefined;
  const good = mk(async () => new Uint8Array(0));
  good.lama!.seg = async (j) => {
    crop = j;
    const out = new Uint8Array(j.width * j.height);
    // text centre is (150,150); crop origin is clamp(150 - cw/2): find it from the size
    const cx = Math.max(0, Math.min(w - j.width, 150 - j.width / 2)), cy = Math.max(0, Math.min(h - j.height, 150 - j.height / 2));
    for (let y = 140; y < 160; y++) for (let x = 140; x < 160; x++) out[(y - cy) * j.width + x - cx] = 255;
    return out;
  };
  // the glyph block grown by 5: 30×30 = 900 px, over 30% of 8000? No: 900 < 2400 → weak, pixel mask kept
  const weak = await inpaint(page(w, h), w, h, [pixel], good, [r]);
  expect(painted.at(-1)).toBe(8000);
  expect(weak.fell).toEqual(["seg mask weak or unavailable: pixel mask kept"]);
  expect(crop!.width % 64).toBe(0);
  expect(crop!.width).toBeGreaterThanOrEqual(256);
  // a bigger glyph block: 60×60 + 5 grown = 70×70 at 115..185, cut to the pixel mask (y < 180): 70 × 65 = 4550 px ≥ 2400 → used
  good.lama!.seg = async (j) => {
    const out = new Uint8Array(j.width * j.height), cx = Math.max(0, Math.min(w - j.width, 150 - j.width / 2)), cy = Math.max(0, Math.min(h - j.height, 150 - j.height / 2));
    for (let y = 120; y < 180; y++) for (let x = 120; x < 180; x++) out[(y - cy) * j.width + x - cx] = 255;
    return out;
  };
  const used = await inpaint(page(w, h), w, h, [pixel], good, [r]);
  expect(painted.at(-1)).toBe(70 * 65);
  expect(used.fell).toEqual([]);
  // a failing segmentation
  good.lama!.seg = async () => { throw new Error("glyph model is not downloaded yet"); };
  const failed = await inpaint(page(w, h), w, h, [pixel], good, [r]);
  expect(painted.at(-1)).toBe(8000);
  expect(failed.fell).toEqual(["seg failed, pixel mask kept: glyph model is not downloaded yet"]);
  // not see-through (the whole box): the segmentation is not even asked
  let asked = 0;
  good.lama!.seg = async (j) => { asked++; return new Uint8Array(j.width * j.height); };
  await inpaint(page(w, h), w, h, [rect(100, 100, 100, 100)], good, [r]);
  expect(asked).toBe(0);
});

test("the refined mask never holds a pixel outside the cleaner's own mask, and is refused when the crop cannot hold the whole caption", async () => {
  const w = 900, h = 400, keep = rect(100, 100, 100, 80), text = box(100, 100, 100, 100);
  const block = (x1: number, x2: number): SegFn => async (j) => {
    const out = new Uint8Array(j.width * j.height), cx = Math.max(0, Math.min(w - j.width, 150 - j.width / 2)), cy = Math.max(0, Math.min(h - j.height, 150 - j.height / 2));
    for (let y = 120; y < 180; y++) for (let x = x1; x < x2; x++) out[(y - cy) * j.width + x - cx] = 255;
    return out;
  };
  const s = (await segMask(page(w, h), w, h, text, keep, block(120, 180)))!;
  expect({ x: s.x, y: s.y, w: s.w, h: s.h }).toEqual({ x: 100, y: 100, w: 100, h: 80 }); // the unit's own frame: the patch and its box come from it
  for (let p = 0; p < s.m.length; p++) if (s.m[p]) expect(keep.m[p]).toBe(1);
  expect(s.m.reduce((a, v) => a + v, 0)).toBe(70 * 65);
  // a 600 px caption does not fit a 512 px crop: no centre-only glyph mask replaces the pixel mask
  let asked = 0;
  const wide = await segMask(page(w, h), w, h, box(100, 100, 600, 100), rect(100, 100, 600, 60), async (j) => { asked++; return new Uint8Array(j.width * j.height); });
  expect(wide).toBeNull();
  expect(asked).toBe(0);
  // the same through inpaint: it keeps the pixel mask and says so
  const net: Inpainter = { maxSide: 512, run: async (j) => j.rgb, lama: { maxSide: 512, run: async (j) => j.rgb, seg: async (j) => { asked++; return new Uint8Array(j.width * j.height).fill(255); } } };
  const r = await inpaint(page(w, h), w, h, [rect(100, 100, 600, 60)], net, [route({ text: box(100, 100, 600, 100), free: false })]);
  expect(asked).toBe(0);
  expect(r.fell).toEqual(["seg mask weak or unavailable: pixel mask kept"]);
});

test("soft glowing lettering on a flat surface goes to LaMa with its whole mask (no glyph trimming); over art the see-through glyph mask still applies", async () => {
  // six thick pink bars with a 14 px glow on a flat pink-white bubble (es-strip es-121 p1 shape: 0.72 of its text box). Faint noise (+-12 levels, under the ink tolerance) fills the
  // text box round the lettering, so the surface it was drawn on fits neither a flat fill nor a plane and the cleaner sends the unit to the inpainter; the ring just outside the
  // text box stays flat. `art`: mid-grey stripes right outside the text box (the surround is art).
  const w = 400, h = 300, text = box(58, 20, 196, 170), bars = box(78, 40, 156, 130);
  const hash = (x: number, y: number) => { let v = (x * 374761393 + y * 668265263) >>> 0; v = ((v ^ (v >>> 13)) * 1274126177) >>> 0; return ((v ^ (v >>> 16)) & 255) / 255; };
  const run = async (art: boolean) => {
    const px = new Uint8ClampedArray(w * h * 4);
    const set = (x: number, y: number, c: number[]) => { const i = (y * w + x) * 4; px[i] = c[0]!; px[i + 1] = c[1]!; px[i + 2] = c[2]!; px[i + 3] = 255; };
    const away = (x: number, y: number, b: Box) => Math.max(b.x1 - x, x - (b.x2 - 1), b.y1 - y, y - (b.y2 - 1));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const o = away(x, y, bars), t = away(x, y, text), n = o >= 6 && t < 1 && o <= 20 ? Math.round((hash(x, y) - 0.5) * 24) : 0;
      set(x, y, art && t >= 1 && t <= 4 && (x * 7 + y * 3) % 20 < 7 ? [120, 120, 130] : [250 + n, 238 + n, 242 + n]);
    }
    for (let k = 0; k < 6; k++) {
      const x0 = 92 + k * 24;
      for (let y = 40; y < 170; y++) for (let x = x0 - 14; x < x0 + 28; x++) {
        const d = Math.hypot(Math.max(0, x0 - x, x - (x0 + 13)), Math.max(0, 70 - y, y - 139)), i = (y * w + x) * 4;
        if (d === 0) set(x, y, [208, 32, 93]);
        else if (d < 14) set(x, y, [236, 150, 175].map((v, c) => Math.min(Math.round(v * (1 - d / 14) + px[i + c]! * (d / 14)), px[i + c]!)));
      }
    }
    let asked = 0, hole = 0;
    const seg: SegFn = async (j) => { asked++; return Uint8Array.from({ length: j.width * j.height }, (_, i) => (j.rgb[i * 3 + 1]! < 100 ? 255 : 0)); }; // the faces only
    const trace: Mask[] = [];
    const net: Inpainter = { maxSide: 512, run: async (j) => j.rgb, lama: { maxSide: 512, seg, run: async (j) => { hole = j.mask.reduce((a, v) => a + v, 0); return j.rgb; } } };
    const r = await clean({ data: px, width: w, height: h }, [{ text, free: false }], { bubbles: [], ignore: [], log: () => {}, trace, net });
    await r.finished;
    return { asked, hole, planned: trace.at(-1)!.m.reduce((a, v) => a + v, 0) };
  };
  const flat = await run(false);
  expect(flat.asked).toBe(0);
  expect(flat.hole).toBe(flat.planned);
  const over = await run(true);
  expect(over.asked).toBe(1);
  expect(over.hole).toBeLessThan(0.6 * over.planned); // the faces grown 5 px, not the glow
});

test("a LaMa group pastes only its own masks: a small AOT mask inside a hollow LaMa mask's box stays AOT's", async () => {
  const w = 400, h = 400, ring: Mask = { x: 100, y: 100, w: 200, h: 200, m: new Uint8Array(200 * 200) };
  for (let y = 0; y < 200; y++) for (let x = 0; x < 200; x++) if (x < 12 || y < 12 || x >= 188 || y >= 188) ring.m[y * 200 + x] = 1;
  const inner = rect(190, 190, 20, 20), px = page(w, h);
  const net: Inpainter = { maxSide: 512, run: async (j) => new Uint8Array(j.width * j.height * 3).fill(10), lama: { maxSide: 512, run: async (j) => new Uint8Array(j.width * j.height * 3).fill(99) } };
  await inpaint(px, w, h, [ring, inner], net, [route({ free: true, interior: false }), route({ interior: true })]);
  expect(px[(150 * w + 105) * 4]).toBe(99); // the ring: LaMa
  expect(px[(200 * w + 200) * 4]).toBe(10); // the small mask inside it: AOT, not overwritten by LaMa's window
  expect(px[(200 * w + 150) * 4]).toBe(200); // untouched between them
});

test("pool.stop while a boot is loading rejects the job waiting for it, spawns no worker, and a prewarm just gives up", async () => {
  const spawned: string[] = [], gate = Promise.withResolvers<ArrayBuffer>();
  const host: PoolHost = {
    worker: (script) => { spawned.push(script); return { postMessage() {}, terminate() { spawned.push("terminated"); } } as unknown as Worker; },
    packaged: () => gate.promise,
    ort: async () => ({}) as WebAssembly.Module,
  };
  const p = createPool(host, "w.js", "model.onnx", 1, async () => ({}), 0);
  const job = p.run({ job: 1 }, []), warm = p.start(1, true);
  const rejected = job.then(() => "ran", (e: Error) => e.message);
  p.stop(); // the caller's deadline fired while the model was still loading
  gate.resolve(new ArrayBuffer(8));
  expect(await rejected).toBe("w.js stopped while loading");
  await warm; // gives up silently
  expect(spawned).toEqual([]); // nothing was booted, nothing is running alongside another model
  // a later job boots normally
  const again = p.run({ job: 2 }, []);
  await Bun.sleep(0);
  expect(spawned).toEqual(["w.js"]);
  p.stop();
  await again.catch(() => undefined);
});

test("a worker that never answers is killed after the deadline, its job rejects, and the next job runs on a new worker", async () => {
  const made: { terminated: boolean; posted: unknown[]; onmessage?: (e: { data: unknown }) => void }[] = [];
  const host: PoolHost = {
    worker: () => { const w = { terminated: false, posted: [] as unknown[], onmessage: undefined as ((e: { data: unknown }) => void) | undefined, postMessage(m: unknown) { w.posted.push(m); }, terminate() { w.terminated = true; } }; made.push(w); return w as unknown as Worker; },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  const p = createPool(host, "d.js", "m.onnx", 1, async () => ({}), 1, 0, 30);
  const hung = p.run({ job: 1 }, []).then(() => "ran", (e: Error) => e.message);
  const queued = p.run({ job: 2 }, []).then(() => "ran", (e: Error) => e.message); // behind it on the same worker
  expect(await hung).toMatch(/d\.js: no answer in 0\.03 s, worker restarted/);
  expect(await queued).toMatch(/no answer/);
  expect(made.length).toBe(1);
  expect(made[0]!.terminated).toBe(true);
  // the next job boots a replacement and is answered normally; a worker that answers within the deadline is left alone
  const next = p.run<{ id: number }>({ job: 3 }, []);
  await Bun.sleep(5);
  expect(made.length).toBe(2);
  const job = made[1]!.posted.at(-1) as { id: number };
  made[1]!.onmessage!({ data: { id: job.id } });
  expect((await next).id).toBe(job.id);
  await Bun.sleep(60);
  expect(made[1]!.terminated).toBe(false); // idle: no clock runs
});

test("a new worker's first answer gets the boot allowance on top of the deadline (it builds its sessions), later ones the deadline alone", async () => {
  const made: { terminated: boolean; posted: unknown[]; onmessage?: (e: { data: unknown }) => void }[] = [];
  const host: PoolHost = {
    worker: () => { const w = { terminated: false, posted: [] as unknown[], onmessage: undefined as ((e: { data: unknown }) => void) | undefined, postMessage(m: unknown) { w.posted.push(m); }, terminate() { w.terminated = true; } }; made.push(w); return w as unknown as Worker; },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  const p = createPool(host, "b.js", "m.onnx", 1, async () => ({}), 0, 0, 30, 60);
  const first = p.run<{ id: number }>({ job: 1 }, []);
  await Bun.sleep(50); // past the 30 ms deadline, within deadline + boot
  expect(made[0]!.terminated).toBe(false);
  made[0]!.onmessage!({ data: { id: (made[0]!.posted.at(-1) as { id: number }).id } });
  await first;
  const hung = p.run({ job: 2 }, []).then(() => "ran", (e: Error) => e.message);
  expect(await hung).toMatch(/b\.js: no answer in 0\.03 s/); // the worker has answered once: the deadline alone
});

test("a worker that raises an error event fails its jobs and is dropped even without a deadline: the next job boots a new worker and is answered", async () => {
  const made: { terminated: boolean; posted: unknown[]; onmessage?: (e: { data: unknown }) => void; onerror?: (e: { message: string }) => void }[] = [];
  const host: PoolHost = {
    worker: () => { const w = { terminated: false, posted: [] as unknown[], onmessage: undefined, onerror: undefined, postMessage(m: unknown) { w.posted.push(m); }, terminate() { w.terminated = true; } }; made.push(w); return w as unknown as Worker; },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  const p = createPool(host, "e.js", "m.onnx", 1, async () => ({}), 0); // deadlineMs 0: a dead slot would wait forever
  const first = p.run({ job: 1 }, []).then(() => "ran", (e: Error) => e.message);
  await Bun.sleep(5);
  made[0]!.onerror!({ message: "script error" });
  expect(await first).toBe("e.js: script error");
  expect(made[0]!.terminated).toBe(true);
  const next = p.run<{ id: number }>({ job: 2 }, []);
  await Bun.sleep(5);
  expect(made.length).toBe(2);
  const job = made[1]!.posted.at(-1) as { id: number };
  made[1]!.onmessage!({ data: { id: job.id } });
  expect((await next).id).toBe(job.id);
});

test("with idleMs the boot moves the typed arrays of `init` to the worker too (nothing is copied or kept); without it they are copied", async () => {
  const sent: { model: Uint8Array; decoder: Uint8Array }[] = [];
  // a fake worker that really transfers: structuredClone detaches what is in the transfer list, like postMessage
  const host: PoolHost = {
    worker: () => ({ postMessage(m: never, transfer: Transferable[]) { if ("model" in (m as object)) sent.push(structuredClone(m, { transfer })); }, terminate() {} }) as unknown as Worker,
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  for (const idleMs of [60_000, 0]) {
    const decoder = new Uint8Array([1, 2, 3, 4]);
    const p = createPool(host, "x.js", "m.onnx", 1, async () => ({ decoder, vocab: "v" }), 0, idleMs);
    void p.run({ job: 1 }, []).catch(() => undefined);
    await Bun.sleep(5);
    expect(Array.from(sent.at(-1)!.decoder)).toEqual([1, 2, 3, 4]); // the worker got the bytes either way
    expect(decoder.buffer.byteLength).toBe(idleMs ? 0 : 4); // moved (detached) or still ours
    p.stop();
  }
});

test("a model load that never ends rejects the job after the deadline, and the next job loads the model again", async () => {
  const spawned: string[] = [];
  const host: PoolHost = {
    worker: (s) => { spawned.push(s); return { postMessage() {}, terminate() {} } as unknown as Worker; },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  let loads = 0;
  // a 30 ms deadline on the real clock, like the hung-worker test above: the pool takes no clock to inject
  const p = createPool(host, "s.js", () => (++loads === 1 ? new Promise<ArrayBuffer>(() => {}) : Promise.resolve(new ArrayBuffer(8))), 1, async () => ({}), 0, 60_000, 30);
  const stalled = p.run({ job: 1 }, []).then(() => "ran", (e: Error) => e.message);
  expect(await stalled).toMatch(/s\.js: not loaded in 0\.03 s/);
  expect(spawned).toEqual([]);
  void p.run({ job: 2 }, []).catch(() => undefined);
  for (let i = 0; i < 50 && !spawned.length; i++) await Promise.resolve(); // the second load resolves at once: a few microtasks
  expect(loads).toBe(2);
  expect(spawned).toEqual(["s.js"]);
  p.stop();
});

test("the erase status goes downloading, ready, then the text-mask line on its own; failures and a stored model are reported too", async () => {
  const bytes = new Uint8Array(1000).fill(3), sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x) => x.toString(16).padStart(2, "0")).join("");
  const f = { name: "t", url: "https://models.test/t.onnx", sha256: sha, size: 1000 };
  const kv = new Map<string, Uint8Array>();
  const store: Store = { has: async (k) => kv.has(k), get: async (k) => kv.get(k), put: async (k, v) => void kv.set(k, v) };
  const real = globalThis.fetch;
  const chunks = (body: Uint8Array) => new Response(new ReadableStream({ start(c) { for (let i = 0; i < body.length; i += 250) c.enqueue(body.slice(i, i + 250)); c.close(); } }));
  let clock = 0;
  const written: unknown[] = [], status = createEraseStatus((v) => written.push(structuredClone(v)), () => (clock += 100)); // 100 ms per call: progress is throttled to every 3rd
  try {
    globalThis.fetch = asFetch(async () => chunks(bytes));
    await ensureModel([f], status.lama, store);
    expect(written.map((w) => (w as { state: string }).state)).toEqual(["downloading", "ready"]);
    expect(written[0]).toEqual({ state: "downloading", done: 750, total: 1000 }); // the 250 and 500 ticks fell inside the 250 ms window
    // already stored (a restart): ready at once, no download
    written.length = 0;
    globalThis.fetch = asFetch(async () => { throw new Error("must not download"); });
    await ensureModel([f], status.lama, store);
    expect(written).toEqual([{ state: "ready" }]);
    // the text-mask model is its own line next to LaMa's state
    written.length = 0;
    status.text({ state: "downloading", done: 500, total: 1000 });
    status.text({ state: "ready" });
    expect(written.at(-1)).toEqual({ state: "ready", text: { state: "ready" } });
    // a failed (wrong hash) download: error, nothing stored, rejects
    kv.clear(); written.length = 0; clock += 10_000;
    globalThis.fetch = asFetch(async () => chunks(new Uint8Array(1000).fill(4)));
    await expect(ensureModel([f], status.lama, store)).rejects.toThrow(/sha256/);
    expect(written.at(-1)).toEqual({ state: "error", error: expect.stringContaining("sha256"), text: { state: "ready" } });
    expect(kv.size).toBe(0);
    // the next start retries and succeeds
    written.length = 0; clock += 10_000;
    globalThis.fetch = asFetch(async () => chunks(bytes));
    await ensureModel([f], status.lama, store);
    expect(written.at(-1)).toEqual({ state: "ready", text: { state: "ready" } });
    expect(kv.size).toBe(1);
  } finally { globalThis.fetch = real; }
});

test("ensureModel over several files: one progress total, a failed file keeps the verified ones, a stored set needs no fetch; the writer throttles progress only", async () => {
  const hash = async (b: Uint8Array<ArrayBuffer>) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b)), (x) => x.toString(16).padStart(2, "0")).join("");
  const bodies = [Uint8Array.from([1, 2, 3]), Uint8Array.from([4, 5, 6, 7])];
  const files: ModelFile[] = await Promise.all(bodies.map(async (b, i) => ({ name: `f${i}`, url: `https://models.test/f${i}`, size: b.length, sha256: await hash(b) })));
  const kv = new Map<string, Uint8Array>(), store: Store = { has: async (k) => kv.has(k), get: async (k) => kv.get(k), put: async (k, v) => void kv.set(k, v) };
  const real = globalThis.fetch;
  let fetches = 0, bad = true;
  try {
    globalThis.fetch = asFetch(async (url: string) => { fetches++; const i = url.endsWith("f0") ? 0 : 1; return new Response(i === 1 && bad ? Uint8Array.from([9, 9, 9, 9]) : bodies[i]!); });
    const seen: MangaStatus[] = [];
    await expect(ensureModel(files, (s) => seen.push(s), store)).rejects.toThrow(/sha256/); // the second file fails its hash
    expect(seen.map((s) => s.state)).toEqual(["downloading", "downloading", "error"]);
    expect(seen[1]).toEqual({ state: "downloading", done: 7, total: 7 }); // progress runs over both files: 3 + 4
    expect(kv.size).toBe(1);
    bad = false; seen.length = 0;
    await ensureModel(files, (s) => seen.push(s), store);
    expect(seen.at(-1)).toEqual({ state: "ready" });
    expect(kv.size).toBe(2);
    expect(fetches).toBe(3); // the stored first file was not fetched again
    seen.length = 0;
    await ensureModel(files, (s) => seen.push(s), store);
    expect(seen).toEqual([{ state: "ready" }]);
    expect(fetches).toBe(3);
  } finally { globalThis.fetch = real; }
  let clock = 0;
  const out: string[] = [], write = throttled((s) => out.push(s.state), () => (clock += 100));
  write({ state: "downloading", done: 1, total: 9 }); write({ state: "downloading", done: 2, total: 9 }); write({ state: "downloading", done: 3, total: 9 }); write({ state: "ready" });
  expect(out).toEqual(["downloading", "ready"]); // the first two progress lines fall inside 250 ms of the start, state changes always pass
});

test("a model pool (one worker, idle close, deadline) answers a hung job with a rejection, then reloads the model and boots a new worker", async () => {
  const made: { terminated: boolean; posted: unknown[]; onmessage?: (e: { data: unknown }) => void }[] = [];
  const host: PoolHost = {
    worker: () => { const w = { terminated: false, posted: [] as unknown[], onmessage: undefined as ((e: { data: unknown }) => void) | undefined, postMessage(m: unknown) { w.posted.push(m); }, terminate() { w.terminated = true; } }; made.push(w); return w as unknown as Worker; },
    packaged: async () => new ArrayBuffer(8),
    ort: async () => ({}) as WebAssembly.Module,
  };
  let loads = 0;
  const p = createPool(host, "l.js", async () => { loads++; return new ArrayBuffer(8); }, 1, async () => ({}), 0, 60_000, 30);
  const hung = p.run({ job: 1 }, []).then(() => "ran", (e: Error) => e.message);
  expect(await hung).toMatch(/l\.js: no answer in 0\.03 s/);
  expect(made[0]!.terminated).toBe(true);
  const next = p.run<{ id: number }>({ job: 2 }, []);
  while ((made[1]?.posted.length ?? 0) < 2) await Promise.resolve(); // boot message, then the job
  expect(made.length).toBe(2);
  expect(loads).toBe(2); // the idle pool moved the first bytes to its worker: the replacement reads the model again
  const job = made[1]!.posted.at(-1) as { id: number };
  made[1]!.onmessage!({ data: { id: job.id } });
  expect((await next).id).toBe(job.id);
  p.stop();
});
