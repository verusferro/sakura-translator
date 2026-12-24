// The balloon net's contract (bubble-net.ts, `balloonInside`), its mask in `bubbleInterior`, and the path from `Env.shape` to it. Synthetic pages.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createBubbleNet, shapeInput, shaper, type ShapeFn, type ShapeJob } from "../src/bubble-net";
import { balloonInside } from "../src/clean";
import { analyzeImage, type Env, type Img } from "../src/pipeline";
import { bubbleInterior, flatCaption, SHAPE_SIDE as SIDE, type Box, type Mask } from "../src/pixels";
import { DEFAULTS, PROVIDER_IDS, PROVIDERS, type Settings } from "../src/settings";

const W = 300, H = 260, CX = 150, CY = 130, RX = 90, RY = 80;
const BUBBLE: Box = { x1: CX - RX, y1: CY - RY, x2: CX + RX, y2: CY + RY }, TEXT: Box = { x1: 120, y1: 100, x2: 180, y2: 160 };
/** How far out a pixel is in the balloon's ellipse (1 = on it). */
const out = (x: number, y: number) => Math.hypot((x - CX) / RX, (y - CY) / RY);
/** The inside of the balloon, outline excluded, as the net would mark it. */
const inside: Mask = { x: 0, y: 0, w: W, h: H, m: Uint8Array.from({ length: W * H }, (_, p) => +(out(p % W, Math.floor(p / W)) < 0.95)) };
/** A page of `around`, the balloon filled by `fill`, its outline (black; `open`: missing on the right) and black lettering strokes in `TEXT`. */
function balloon(around: number, fill: (x: number, y: number) => number, { open = false, ink = 0 } = {}): Img {
  const data = new Uint8ClampedArray(W * H * 4).fill(255);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const r = out(x, y), line = r >= 0.95 && r < 1 && !(open && x > CX + 40 && Math.abs(y - CY) < 40);
    const lettering = x >= TEXT.x1 && x < TEXT.x2 && y >= TEXT.y1 && y < TEXT.y2 && x % 12 < 4 && y % 20 < 14;
    data.fill(lettering ? ink : line ? 0 : r < 0.95 ? fill(x, y) : around, (y * W + x) * 4, (y * W + x) * 4 + 3);
  }
  return { data, width: W, height: H };
}
const count = (m: Uint8Array) => m.reduce((a, v) => a + v, 0);
const interior = (img: Img, mask?: Mask) => bubbleInterior(img.data, img.width, img.height, BUBBLE, [TEXT], mask);
/** Every set pixel of the interior lies in the net's mask, and it holds nearly all of it. */
function expectTheMask(found: ReturnType<typeof interior>) {
  const m = found!.mask;
  let outside = 0, held = 0;
  for (let p = 0; p < m.m.length; p++) if (m.m[p]) (inside.m[(m.y + Math.floor(p / m.w)) * W + m.x + (p % m.w)] ? held++ : outside++);
  expect(outside).toBe(0);
  expect(held).toBeGreaterThan(0.9 * count(inside.m)); // the flood keeps a px or two off the mask's rim
}

test("a balloon with an open outline is flooded up to the net's mask and painted", () => {
  const img = balloon(255, () => 255, { open: true });
  expect(interior(img)).toBeNull(); // the flood leaks into the page
  const found = interior(img, inside);
  expect(found!.shape).toBeUndefined();
  expect(found!.color).toEqual([255, 255, 255]);
  expectTheMask(found);
});

test("a gradient or dark screentone balloon comes back as the net's mask, for layout only", () => {
  for (const img of [balloon(255, (x) => 250 - (x - BUBBLE.x1)), balloon(30, (x, y) => ((x >> 1) + (y >> 1)) % 2 ? 90 : 20, { ink: 255 })]) {
    const without = interior(img);
    expect(without && !without.shape ? count(without.mask.m) : 0).toBeLessThan(0.5 * count(inside.m));
    const found = interior(img, inside);
    expect(found!.shape).toBe(true);
    expectTheMask(found);
  }
});

test("the net's input is the crop stretched to its side, the balloon and lettering boxes marked where they land", () => {
  const crop = { d: new Uint8ClampedArray(512 * 128 * 4), w: 512, h: 128 };
  for (let y = 0; y < 128; y++) for (let x = 0; x < 256; x++) crop.d.set([255, 51, 0, 255], (y * 512 + x) * 4); // left half orange
  const x = shapeInput({ crop, box: { x1: 128, y1: 32, x2: 384, y2: 96 }, texts: [{ x1: 0, y1: 0, x2: 64, y2: 16 }, { x1: 448, y1: 112, x2: 600, y2: 200 }] });
  const at = (c: number, px: number, py: number) => x[(c * SIDE + py) * SIDE + px]!;
  expect([at(0, 10, 10), at(1, 10, 10), at(2, 10, 10), at(0, 200, 10)]).toEqual([1, Math.fround(0.2), 0, 0]);
  expect([at(3, 64, 64), at(3, 191, 191), at(3, 63, 64), at(3, 192, 64), at(3, 64, 63), at(3, 64, 192)]).toEqual([1, 1, 0, 0, 0, 0]);
  expect([at(4, 0, 0), at(4, 31, 31), at(4, 32, 0), at(4, 255, 255), at(4, 224, 224), at(4, 223, 224)]).toEqual([1, 1, 0, 1, 1, 0]); // the second box is clamped to the crop
});

test("the net's logits are stretched back over the crop, a pixel inside from even odds on", async () => {
  const logit = (p: number) => Math.log(p / (1 - p));
  // a rectangle of the net's output at x 64-192, y 64-192 just over even odds, one at x 200-240 just under
  const mask = await shaper(async () => Float32Array.from({ length: SIDE * SIDE }, (_, p) => {
    const x = p % SIDE, y = Math.floor(p / SIDE);
    return y < 64 || y >= 192 ? -5 : x >= 64 && x < 192 ? logit(0.51) : x >= 200 && x < 240 ? logit(0.49) : -5;
  }))({ crop: { d: new Uint8ClampedArray(1024 * 512 * 4), w: 1024, h: 512 }, box: BUBBLE, texts: [] });
  const set = [...mask.keys()].filter((p) => mask[p]), xs = set.map((p) => p % 1024), ys = set.map((p) => Math.floor(p / 1024));
  expect([Math.min(...xs), Math.max(...xs) + 1, Math.min(...ys), Math.max(...ys) + 1].map((v, i) => Math.abs(v - [256, 768, 128, 384][i]!) <= 2)).toEqual([true, true, true, true]);
  expect(set.length).toBeGreaterThan(0.97 * 512 * 256);
});

test("the net sees the box with 16% context, clamped to the page, and its mask maps back to page pixels", async () => {
  const img = balloon(128, () => 255);
  let job!: ShapeJob;
  const found = await balloonInside(img, { x1: 10, y1: 60, x2: 110, y2: 210 }, [{ x1: 30, y1: 80, x2: 90, y2: 180 }], async (j) => { job = j; const m = new Uint8Array(j.crop.w * j.crop.h); m.fill(1, 0, j.crop.w * 100); return m; });
  // 16 px and 24 px of context; the left side stops at the page edge
  expect({ w: job.crop.w, h: job.crop.h, box: job.box, texts: job.texts }).toEqual({ w: 126, h: 198, box: { x1: 10, y1: 24, x2: 110, y2: 174 }, texts: [{ x1: 30, y1: 44, x2: 90, y2: 144 }] });
  expect([...job.crop.d.subarray(0, 4)]).toEqual([...img.data.subarray(36 * W * 4, 36 * W * 4 + 4)]);
  expect({ x: found!.x, y: found!.y, w: found!.w, h: found!.h, set: count(found!.m) }).toEqual({ x: 0, y: 36, w: 126, h: 198, set: 12600 });
});

test("a mask under 5% of the net's crop is no balloon", async () => {
  const img = balloon(255, () => 255), share = (k: number): ShapeFn => async (j) => { const m = new Uint8Array(j.crop.w * j.crop.h); m.fill(1, 0, Math.round(m.length * k)); return m; };
  expect(await balloonInside(img, BUBBLE, [TEXT], share(0.04))).toBeUndefined();
  expect(await balloonInside(img, BUBBLE, [TEXT], share(0.06))).toBeDefined();
});

test("Env.shape looks at each balloon once, at all its boxes together, and its mask shapes the lettering", async () => {
  const settings: Settings = { ...DEFAULTS, provider: "clinepass", fallback: false, providers: Object.fromEntries(PROVIDER_IDS.map((id) => [id, { key: id === "clinepass" ? "test" : "", model: PROVIDERS[id].model }])) as Settings["providers"] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: { id: number }[] };
    return new Response(JSON.stringify({ data: { choices: [{ message: { content: JSON.stringify({ items: items.map((i) => ({ id: i.id, kind: "dialogue", en: "Hi", same_as: null })), glossary_add: {} }) } }] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    let notFinal = 0;
    const run = async (bubbles: Box[], texts: Box[], img: Img, shape?: ShapeFn) => {
      const boxes = [...bubbles, ...texts].flatMap((b) => [b.x1, b.y1, b.x2, b.y2]), n = boxes.length / 4;
      const env: Env = { settings, lang: "japanese", log() {}, patch: async () => "AA==", shape, partial: () => notFinal++, detect: async () => ({ labels: [...bubbles.map(() => 0), ...texts.map(() => 1)], boxes, scores: Array(n).fill(0.9) }), ocr: async () => ({ text: "そもそも", ruby: [] }) };
      return (await analyzeImage(env, img)).translate({ previous: [], glossary: {} });
    };
    const jobs: ShapeJob[] = [], stub: ShapeFn = async (j) => {
      jobs.push(j);
      // the crop starts 16% of the balloon's box left of and above it
      const x0 = BUBBLE.x1 - Math.round(0.16 * 2 * RX), y0 = BUBBLE.y1 - Math.round(0.16 * 2 * RY);
      return Uint8Array.from({ length: j.crop.w * j.crop.h }, (_, p) => +(out(x0 + (p % j.crop.w), y0 + Math.floor(p / j.crop.w)) < 0.95));
    };
    // one balloon the detector boxed twice, lettering in each box
    await run([{ ...BUBBLE, x2: 160 }, { ...BUBBLE, x1: 140 }], [{ x1: 90, y1: 110, x2: 130, y2: 150 }, { x1: 170, y1: 110, x2: 210, y2: 150 }], balloon(255, () => 255, { ink: 255 }), stub);
    expect(jobs.map((j) => [j.box.x2 - j.box.x1, j.box.y2 - j.box.y1, j.texts.length >= 2])).toEqual([[2 * RX, 2 * RY, true]]);
    const gradient = () => balloon(255, (x) => 250 - (x - BUBBLE.x1));
    const units = await run([BUBBLE], [TEXT], gradient(), stub);
    expect(units[0]!.interior?.shape).toBe(true);
    expect(Math.max(...units[0]!.interior!.spans.map(([a, b]) => b - a))).toBeGreaterThan(1.7 * RX); // the mask's width, not the lettering's 60 px
    expect((await run([BUBBLE], [TEXT], gradient()))[0]!.interior).toBeUndefined();
    // a net that fails leaves the balloon without an interior, and the page is not cached: a later visit asks again
    expect(notFinal).toBe(0);
    expect((await run([BUBBLE], [TEXT], gradient(), async () => { throw new Error("worker gone"); })).length).toBe(1);
    expect(notFinal).toBe(1);
  } finally { globalThis.fetch = realFetch; }
});

test("the packaged net, fed through the contract, finds a drawn balloon's inside", async () => {
  const net = await createBubbleNet(await Bun.file(`${import.meta.dir}/../models/bubble-net.onnx`).bytes(), `${import.meta.dir}/../node_modules/onnxruntime-web/dist/`);
  const found = (await balloonInside(balloon(128, () => 255), BUBBLE, [TEXT], net))!;
  let both = 0, either = 0;
  for (let p = 0; p < W * H; p++) {
    const x = (p % W) - found.x, y = Math.floor(p / W) - found.y, a = x >= 0 && y >= 0 && x < found.w && y < found.h && !!found.m[y * found.w + x], b = !!inside.m[p];
    both += +(a && b); either += +(a || b);
  }
  expect(both / either).toBeGreaterThan(0.93);
});

// A strip's balloon on the join of two images: the image is analysed with the other's rows, and the net sees the whole balloon.
test("a balloon on a strip join gets its mask from the joined pixels", async () => {
  const data = new Uint8ClampedArray(720 * 720 * 4).fill(255), paint = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.fill(v, (y * 720 + x) * 4, (y * 720 + x) * 4 + 3); };
  paint(260, 250, 460, 450, 0); paint(264, 254, 456, 446, 255); paint(320, 320, 400, 380, 8); // a balloon over row 360, the join, its lettering a block of dark grey
  // the outline is the balloon, the grey block its text
  const detect: Env["detect"] = async (chw, w, h) => {
    const boxes: number[] = [], labels: number[] = [];
    for (const [ink, cls] of [[0, 0], [8 / 255, 1]] as const) {
      let x1 = 640, y1 = 640, x2 = 0, y2 = 0;
      for (let y = 0, i = 0; y < 640; y++) for (let x = 0; x < 640; x++, i++) if (Math.abs(chw[i]! - ink) < 0.001) { x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x + 1); y2 = Math.max(y2, y + 1); }
      if (x2) { boxes.push(x1 * w / 640, y1 * h / 640, x2 * w / 640, y2 * h / 640); labels.push(cls); }
    }
    return { labels, boxes, scores: labels.map(() => 0.9) };
  };
  const heights: number[] = [];
  const env: Env = { settings: DEFAULTS, lang: "japanese", log() {}, patch: async () => "AA==", ocr: async () => ({ text: "そもそも", ruby: [] }), detect, shape: async (j) => { heights.push(j.box.y2 - j.box.y1); return new Uint8Array(j.crop.w * j.crop.h).fill(1); } };
  for (const own of [[0, 360], [360, 720]] as [number, number][]) {
    const a = await analyzeImage(env, { data, width: 720, height: 720 }, { page: own, own }), before = heights.length;
    expect(before).toBe(own[0] ? 1 : 0); // no balloon is looked at before the page is translated: a window dropped before that needs none
    await a.translate({ previous: [], glossary: {} }).catch(() => undefined);
  }
  expect(heights).toHaveLength(1); // the image that holds the lettering's centre letters it
  expect(Math.abs(heights[0]! - 200)).toBeLessThan(8); // the whole balloon, not the half on the image's own rows
});

test("a drawing the mask leaves out does not pass for shading: the paper round it is still painted flat", () => {
  const img = balloon(128, () => 255), hole = (x: number, y: number) => x >= 165 && x < 225 && y >= 165 && y < 195 && out(x, y) < 0.9, m = inside.m.slice();
  for (let p = 0; p < W * H; p++) if (hole(p % W, Math.floor(p / W)) || (p % W >= 75 && p % W < 118 && Math.floor(p / W) >= 85 && Math.floor(p / W) < 175 && out(p % W, Math.floor(p / W)) < 0.85)) m[p] = 0;
  const found = interior(img, { ...inside, m })!;
  expect(found.shape).toBeUndefined();
  expect(found.color).toEqual([255, 255, 255]);
});

test("a balloon net that fails for a balloon left as drawn does not keep the page out of the cache; for a lettered one it does", async () => {
  const real = globalThis.fetch, settings: Settings = { ...DEFAULTS, provider: "clinepass", fallback: false, providers: { ...DEFAULTS.providers, clinepass: { ...DEFAULTS.providers.clinepass, key: "x" } } };
  const run = async (kind: string) => {
    let partial = 0;
    globalThis.fetch = (async () => Response.json({ choices: [{ message: { content: JSON.stringify({ items: [{ id: 1, kind, en: "Line", same_as: null }], glossary_add: {} }) } }] })) as unknown as typeof fetch;
    const env: Env = { settings, log() {}, partial: () => { partial++; }, patch: async () => "AA==", ocr: async () => ({ text: "안녕하세요.", ruby: [] }), detect: async () => ({ labels: [0, 1], boxes: [BUBBLE.x1, BUBBLE.y1, BUBBLE.x2, BUBBLE.y2, TEXT.x1, TEXT.y1, TEXT.x2, TEXT.y2], scores: [0.9, 0.9] }), shape: async () => { throw new Error("no net"); } };
    await (await analyzeImage(env, balloon(128, () => 255))).translate({ previous: [], glossary: {} });
    await Bun.sleep(10);
    return partial;
  };
  try { expect([await run("credit"), await run("speech")]).toEqual([0, 1]); } finally { globalThis.fetch = real; }
});

test.skipIf(!existsSync(`${import.meta.dir}/../models/detector.onnx`))("a balloon net that could not be loaded is loaded again for the next balloon", async () => {
  const root = `${import.meta.dir}/..`, g = globalThis as any, kept = { self: g.self, post: g.postMessage, fetch: g.fetch }, said: any[] = [];
  let tries = 0;
  try {
    g.self = { location: { href: "https://extension.test/detector-worker.js" } };
    g.postMessage = (m: any) => { said.push(m); };
    g.fetch = async () => { if (!tries++) throw new Error("no file"); return new Response(Bun.file(`${root}/models/bubble-net.onnx`)); };
    await import("../src/detector-worker");
    const crop = () => { const { data, width, height } = balloon(128, () => 255); return { d: data, w: width, h: height }; };
    void g.self.onmessage({ data: { model: await Bun.file(`${root}/models/detector.onnx`).bytes(), wasmPaths: `${root}/node_modules/onnxruntime-web/dist/`, ocrBase: `file://${root}/models/ocr/` } });
    for (const id of [1, 2]) await g.self.onmessage({ data: { id, balloon: { crop: crop(), box: BUBBLE, texts: [TEXT] } } });
    expect(said.filter((m) => m.id).map((m) => [m.id, !!m.error, m.out?.length])).toEqual([[1, true, undefined], [2, false, W * H]]);
  } finally { g.self = kept.self; g.postMessage = kept.post; g.fetch = kept.fetch; }
});

// The net's mask is as coarse as its 256 px grid: in a large balloon it can end some px short of the outline, and a letter set close to it is cut.
test("lettering between the end of a coarse mask and the outline is painted with the balloon", () => {
  const w = 1100, h = 420, data = new Uint8ClampedArray(w * h * 4).fill(255), rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) data.fill(v, (y * w + x1) * 4, (y * w + x2) * 4); };
  rect(0, 0, w, h, 120); rect(40, 30, 1060, 390, 0); rect(44, 34, 1056, 386, 255);
  for (let x = 46; x < 600; x += 40) rect(x, 180, x + 8, 230, 0); // the first letter stands 2 px off the outline, the mask cuts it
  const mask: Mask = { x: 0, y: 0, w, h, m: Uint8Array.from({ length: w * h }, (_, p) => +(p % w >= 48 && p % w < 1052 && p >= 38 * w && p < 382 * w)) };
  const found = bubbleInterior(data, w, h, { x1: 40, y1: 30, x2: 1060, y2: 390 }, [{ x1: 45, y1: 176, x2: 580, y2: 234 }], mask)!, at = (x: number, y: number) => found.mask.m[(y - found.mask.y) * found.mask.w + x - found.mask.x];
  expect(found.shape).toBeUndefined();
  expect([at(47, 200), at(41, 200), at(1058, 200)]).toEqual([1, 0, 0]); // the letter; the outline on both sides
});

test("a partial balloon mask recovers lettering joined to a closed frame, never the outline or an open panel", () => {
  const data = new Uint8ClampedArray(W * H * 4).fill(255);
  const ink = (x: number, y: number) => data.fill(0, (y * W + x) * 4, (y * W + x) * 4 + 3);
  const m = new Uint8Array(W * H);
  for (let y = 54; y <= 206; y++) for (let x = 66; x <= 234; x++) {
    if (x === 66 || x === 234 || y === 54 || y === 206 || (x < 107 && y % 24 < 6)) ink(x, y);
    if (x >= 150 && x < 210 && y > 65 && y < 190) m[y * W + x] = 1;
  }
  const text = { x1: 67, x2: 213, y1: 60, y2: 199 };
  const read = () => bubbleInterior(data, W, H, BUBBLE, [text, { ...text, x1: 70 }], { x: 0, y: 0, w: W, h: H, m });
  const found = read()!;
  expect(found.shape).toBeUndefined();
  const s = found.mask, at = (x: number) => s.m[(97 - s.y) * s.w + x - s.x];
  expect([at(66), at(68), at(105), at(234)]).toEqual([0, 1, 1, 0]);
  for (let y = 80; y < 180; y++) data.fill(255, (y * W + 234) * 4, (y * W + 235) * 4);
  expect(read()?.shape).toBe(true);
});

test("a caption frame is found although its lettering box pokes out over it on both sides of the frame's line", () => {
  const w = 240, h = 180, data = new Uint8ClampedArray(w * h * 4).fill(255), rect = (x1: number, y1: number, x2: number, y2: number, v: number) => { for (let y = y1; y < y2; y++) data.fill(v, (y * w + x1) * 4, (y * w + x2) * 4); };
  rect(40, 40, 180, 120, 0); rect(43, 43, 177, 117, 255);
  for (const x of [60, 80, 100, 120]) rect(x, 65, x + 6, 95, 0);
  const area = flatCaption(data, w, h, { x1: 35, y1: 60, x2: 130, y2: 100 })?.area;
  expect(area && [area.x1 >= 40, area.x2 <= 180, area.x2 - area.x1 > 120]).toEqual([true, true, true]);
});
