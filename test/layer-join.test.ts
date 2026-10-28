import { beforeAll, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import type { Unit } from "../src/pipeline";
import { DEFAULTS, FONT_IDS, fontSpec } from "../src/settings";

// The content script's overlay (`newLayer`, `show`, `lettering`) run as built, over a small fake DOM: the page's images, observers
// and timers are not needed to see which erase patches and lettering end up in a layer.
type Child = El;
class El {
  localName: string; className = ""; textContent = ""; hidden = false; title = ""; parent?: El; children: Child[] = [];
  style: Record<string, unknown> & { setProperty(k: string, v: string): void } = { setProperty(k: string, v: string) { this[k] = v; } };
  dataset: Record<string, string> = {};
  classList = { toggle() {}, add() {}, remove() {} };
  constructor(tag: string) { this.localName = tag; }
  append(...nodes: Child[]) { for (const n of nodes) { if (typeof n === "string") continue; n.remove(); n.parent = this; this.children.push(n); } }
  insertBefore(n: Child, ref: Child | null) { n.remove(); n.parent = this; this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, n); }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = undefined; } }
  withClass(c: string) { return this.className.split(" ").includes(c); }
  querySelectorAll(sel: string) { return this.children.filter((c) => c.withClass(sel.slice(1))); }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  setAttribute() {}
  addEventListener() {}
  replaceChildren() { this.children = []; }
  getContext() { return { font: "", measureText(s: string) { return { width: s.length * 50 }; } }; } // half an em a glyph, as the typeset tests
  toDataURL() { return ""; }
}
let changed: (c: Record<string, { newValue?: unknown }>, area: string) => void;
type Hook = { newLayer(img: object, units: Unit[]): El; show(layer: El, units: [number, string | undefined][]): Promise<boolean>; lettering(layer: El): void };
let hook: Hook;
beforeAll(async () => {
  const file = new URL("../src/content.ts", import.meta.url).pathname;
  const built = await Bun.build({
    entrypoints: [file], target: "browser", format: "iife",
    plugins: [{ name: "expose-layer", setup(b) {
      b.onLoad({ filter: /\/content\.ts$/ }, async () => ({ loader: "ts", contents: `${await Bun.file(file).text()}\n;globalThis.__layer = { newLayer, show, lettering };` }));
    } }],
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const nothing = () => {};
  class Observer { observe() {} unobserve() {} }
  // an image "decodes" unless its patch URL says it does not
  class Image { src = ""; decode() { return this.src.startsWith("bad:") ? Promise.reject(new Error("decode")) : Promise.resolve(); } }
  const sandbox: Record<string, unknown> = {
    console, Promise, URL, setTimeout, clearTimeout, setInterval: () => 0, fetch: async () => { throw new Error("no network"); },
    Image, FontFace: class { load() { return Promise.reject(new Error("no fonts")); } }, ResizeObserver: Observer, MutationObserver: Observer,
    location: { href: "https://reader.test/1" }, sessionStorage: { getItem: () => null, setItem: nothing, removeItem: nothing }, innerHeight: 800, addEventListener: nothing,
    document: { createElement: (tag: string) => new El(tag), createElementNS: (_ns: string, tag: string) => new El(tag), addEventListener: nothing, hidden: false, fonts: { add: nothing }, documentElement: { clientWidth: 800, append: nothing }, querySelectorAll: () => [], images: [] },
    browser: { runtime: { getURL: (p: string) => p, sendMessage: async () => ({}) }, storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: (fn: typeof changed) => { changed = fn; } } } },
  };
  sandbox.globalThis = sandbox.self = sandbox; // the hyphenator looks for Promise on `self`
  runInNewContext(await built.outputs[0]!.text(), sandbox);
  hook = sandbox.__layer as Hook;
});

const W = 800, H = 1200;
const img = { naturalWidth: W, naturalHeight: H, offsetLeft: 0, offsetTop: 0, offsetWidth: W, offsetHeight: H, after() {} };
const disc = (cx: number, cy: number, r: number, step = 4): Unit["interior"] => ({ y0: cy - r, step, spans: Array.from({ length: (2 * r) / step }, (_, i): [number, number] => { const h = Math.sqrt(Math.max(0, r * r - (r - (i + 0.5) * step) ** 2)); return [Math.round(cx - h), Math.round(cx + h)]; }) });
const unit = (cx: number, cy: number, en: string, interior?: Unit["interior"]): Unit => ({
  box: { x1: cx - 50, y1: cy - 50, x2: cx + 50, y2: cy + 50 }, area: { x1: cx - 100, y1: cy - 100, x2: cx + 100, y2: cy + 100 }, bg: [255, 255, 255], fg: [0, 0, 0],
  en, src: "あああ", kind: "speech", chat: false, glyphH: 30, ...(interior && { interior }),
});

// Three roomy single balloons, then one oval balloon holding two utterances: a short text beside a long one. It is one unit
// (the pipeline decides the balloon once), lettered as one block in the whole oval.
const NO = "No!", LONG = "And in a position where you reach so deep already, I can feel every inch of it";
const balloon = (): Unit => unit(340, 1000, `${NO} ${LONG}`, disc(340, 1000, 120));
const page = () => [unit(200, 200, "Hello there friend"), unit(600, 300, "Come over here now"), unit(200, 700, "Nice to see you again"), balloon()];
const OTHERS = [0, 1, 2], BALLOON = 3;
const ok = (...is: number[]): [number, string][] => is.map((i) => [i, `ok:${i}`]);
const texts = (layer: El) => layer.querySelectorAll(".tl-text").map((t) => t.textContent.replace(/\n/g, " "));
const patches = (layer: El) => layer.querySelectorAll(".tl-patch").map((p) => Number(String(p.style.backgroundImage).match(/ok:(\d+)/)![1])).sort();
/** The texts with the balloon's English: one block holds both utterances. */
const block = (layer: El) => texts(layer).filter((t) => t.includes("inch"));

test("two utterances of one balloon are one block in its room, shown with the balloon's erase", async () => {
  const layer = hook.newLayer(img, page());
  await hook.show(layer, ok(...OTHERS));
  expect(block(layer)).toEqual([]);
  expect(await hook.show(layer, ok(BALLOON))).toBe(false);
  expect(block(layer)).toHaveLength(1);
  expect(block(layer)[0]).toContain("No!");
  expect(block(layer)[0]!.indexOf("No!")).toBeLessThan(block(layer)[0]!.indexOf("inch")); // reading order
  expect(texts(layer)).toHaveLength(OTHERS.length + 1);
  expect(patches(layer)).toEqual([...OTHERS, BALLOON]);
});

test("a balloon without a usable erase keeps its original: no patch, no lettering, also after lettering the page afresh", async () => {
  for (const step of [[[BALLOON, undefined]], [[BALLOON, "bad:3"]]] as [number, string | undefined][][]) {
    const layer = hook.newLayer(img, page());
    await hook.show(layer, ok(...OTHERS));
    expect(await hook.show(layer, step)).toBe(true);
    hook.lettering(layer);
    expect(patches(layer)).toEqual(OTHERS);
    expect(texts(layer)).toHaveLength(OTHERS.length);
  }
});

test("lettering the page afresh keeps one block and every erase once", async () => {
  const layer = hook.newLayer(img, page());
  await hook.show(layer, ok(0, 1, 2, 3));
  const before = texts(layer).sort();
  hook.lettering(layer);
  hook.lettering(layer);
  expect(texts(layer).sort()).toEqual(before);
  expect(patches(layer)).toEqual([0, 1, 2, 3]);
});

test("a font change letters the page afresh with each erase and the block once", async () => {
  const layer = hook.newLayer(img, page());
  await hook.show(layer, ok(0, 1, 2, 3));
  const old = layer.querySelectorAll(".tl-text");
  changed({ font: { newValue: FONT_IDS.find((id) => id !== DEFAULTS.font) } }, "local");
  for (let i = 0; i < 100 && layer.querySelectorAll(".tl-text").some((t) => old.includes(t)); i++) { // the texts are made afresh once the fonts settle
    const next = Promise.withResolvers<void>();
    setImmediate(next.resolve);
    await next.promise;
  }
  expect(layer.querySelectorAll(".tl-text").some((t) => old.includes(t))).toBe(false);
  expect(patches(layer)).toEqual([0, 1, 2, 3]);
  expect(block(layer)).toHaveLength(1);
  changed({ font: { newValue: DEFAULTS.font } }, "local"); // the script's font is module state: put it back
});

// Two utterances without lobes: one part each in the room its source had, unless the parts cannot clear each other at the readable minimum.
const box = (x1: number, y1: number, x2: number, y2: number) => ({ x1, y1, x2, y2 });
const strip = (x1: number, x2: number, y1: number, y2: number): Unit["interior"] => ({ y0: y1, step: 4, spans: Array.from({ length: (y2 - y1) / 4 }, (): [number, number] => [x1, x2]) });
const A = "Why would you ever say a thing like that to me", B = "I really thought that you were on my side again";
const half = (r: NonNullable<Unit["interior"]>, from: number, to: number) => ({ ...r, spans: r.spans.map(([l, x], i): [number, number] => { const y = r.y0 + i * r.step; return y >= from && y < to ? [l, x] : [0, 0]; }) });
const columns = (x2: number, boxes = [box((100 + x2) / 2 + 30, 300, x2 - 40, 700), box(110, 300, (100 + x2) / 2 - 30, 700)]): Unit => ({ ...unit(250, 500, `${A} ${B}`, strip(100, x2, 200, 800)), text: box(150, 300, x2 - 50, 700), rooms: [{ en: A, src: "あ", box: boxes[0]!, room: strip((100 + x2) / 2, x2, 200, 800)! }, { en: B, src: "あ", box: boxes[1]!, room: strip(100, (100 + x2) / 2, 200, 800)! }] });
/** The lettering of each text element: size, its horizontal extent (the canvas of this test gives every glyph half an em) and the row it stands on. */
const extents = (layer: El) => layer.querySelectorAll(".tl-text").map((t) => { const lines = t.textContent.split("\n"), size = Number(t.style["--s"]), w = Math.max(...lines.map((x) => x.length)) * 0.5 * size, cx = (parseFloat(String(t.style.left)) / 100) * W, cy = (parseFloat(String(t.style.top)) / 100) * H, h = lines.length * size * fontSpec(DEFAULTS.font, [], false).lh; return { size, x1: cx - w / 2, x2: cx + w / 2, y1: cy - h / 2, y2: cy + h / 2, cy }; });

test("a balloon of two utterances is lettered as parts, each in the column of its source", async () => {
  const layer = hook.newLayer(img, [columns(400)]);
  await hook.show(layer, ok(0));
  const [first, second] = extents(layer);
  expect(first!.x1).toBeGreaterThan(second!.x2); // right-to-left: the first utterance stands on the right
});

test("a balloon whose text boxes overlap in both axes is lettered as parts too, where they fit", async () => {
  const layer = hook.newLayer(img, [columns(400, [box(250, 300, 380, 600), box(150, 500, 300, 700)])]);
  await hook.show(layer, ok(0));
  expect(texts(layer)).toHaveLength(2);
});

test("the parts of a balloon stand in their own rooms: one room high on the right and one low on the left give a staggered pair", async () => {
  const u = columns(400, [box(250, 220, 360, 520), box(110, 420, 220, 720)]);
  u.rooms![0]!.room = half(strip(100, 400, 200, 800)!, 200, 520); // the right utterance's room: the upper part
  u.rooms![1]!.room = half(strip(100, 400, 200, 800)!, 480, 800); // the left one's: the lower part
  const layer = hook.newLayer(img, [u]);
  await hook.show(layer, ok(0));
  const [high, low] = extents(layer);
  expect(extents(layer)).toHaveLength(2);
  expect(low!.cy - high!.cy).toBeGreaterThan(50);
});

test("a balloon is one block only where its parts cannot both reach the readable minimum", async () => {
  const roomy = hook.newLayer(img, [columns(340)]);
  await hook.show(roomy, ok(0));
  expect(extents(roomy)).toHaveLength(2);
  expect(Math.min(...extents(roomy).map((e) => e.size))).toBeGreaterThanOrEqual(Math.max(6, W * 0.011) - 0.01);
  const narrow = hook.newLayer(img, [columns(128)]); // a room 28 wide: not even "would" fits a part at the minimum
  await hook.show(narrow, ok(0));
  expect(texts(narrow)).toHaveLength(1);
});

// The same two utterances ("No!" and a long one) in an open oval, side by side, and in two lobes joined by a neck: each in the room of its own half.
const sphere = (cy: number, r: number) => (y: number) => Math.sqrt(Math.max(0, r * r - (y - cy) ** 2));
const lobes = (half: (y: number) => number, neck?: [number, number]): NonNullable<Unit["interior"]> => ({ y0: 300, step: 4, spans: Array.from({ length: 125 }, (_, i): [number, number] => { const y = 300 + (i + 0.5) * 4, h = half(y); return neck && y > neck[0] && y < neck[1] ? [280, 320] : h > 0 ? [Math.round(300 - h), Math.round(300 + h)] : [0, 0]; }) });
const pair = (interior: NonNullable<Unit["interior"]>, first: Unit["box"], second: Unit["box"], cut: number): Unit => ({ ...unit(300, 550, `No! ${LONG}`, interior), text: box(250, 350, 350, 750), rooms: [{ en: "No!", src: "あ", box: first, room: half(interior, 0, cut) }, { en: LONG, src: "あ", box: second, room: half(interior, cut, 9999) }] });
const ratio = (layer: El) => { const s = extents(layer).map((e) => e.size); return Math.max(...s) / Math.min(...s); };

test("the parts of a balloon share a size, also those of two lobes joined by a neck", async () => {
  const open = hook.newLayer(img, [pair(lobes(sphere(550, 200)), box(220, 400, 380, 480), box(220, 620, 380, 700), 550)]);
  await hook.show(open, ok(0));
  expect(extents(open)).toHaveLength(2);
  expect(ratio(open)).toBeLessThanOrEqual(1.2 + 0.01);
  const pinched = hook.newLayer(img, [pair(lobes((y) => Math.max(sphere(400, 100)(y), sphere(700, 100)(y)), [480, 620]), box(270, 370, 330, 430), box(250, 650, 350, 750), 550)]);
  await hook.show(pinched, ok(0));
  expect(extents(pinched)).toHaveLength(2);
  expect(ratio(pinched)).toBeLessThanOrEqual(1.2 + 0.01); // "No!" would fill its lobe at twice the size of the long text
});

test("each utterance is lettered in the room it measured on its own, not in a cut of the balloon between the box centres", async () => {
  // boxes centred at x 160 and 370: the bisector is at 265, but the left utterance's own room reaches 340
  const u: Unit = { ...unit(250, 500, `${A} ${B}`, strip(100, 400, 200, 800)), text: box(120, 300, 380, 700), rooms: [{ en: B, src: "あ", box: box(120, 300, 200, 700), room: strip(100, 340, 200, 800)! }, { en: A, src: "あ", box: box(340, 300, 400, 700), room: strip(340, 400, 200, 800)! }] };
  const layer = hook.newLayer(img, [u]);
  await hook.show(layer, ok(0));
  expect(extents(layer)).toHaveLength(2);
  expect(extents(layer)[0]!.x2).toBeGreaterThan(285);
});

test("parts that must shrink to clear each other stop on the readable minimum instead of giving up one 8% step short of it", async () => {
  // two rooms stacked in a room 72 high, overlapping by 20 px: they clear at about the minimum, between two 8% steps
  const room = strip(100, 300, 364, 436)!;
  const u: Unit = { ...unit(200, 400, "Hello there my friend how are you today Not much and you my dear old friend today", room), text: box(120, 364, 280, 436), rooms: [{ en: "Hello there my friend how are you today", src: "あ", box: box(120, 364, 280, 400), room: half(room, 0, 420) }, { en: "Not much and you my dear old friend today", src: "あ", box: box(120, 400, 280, 436), room: half(room, 380, 9999) }] };
  const layer = hook.newLayer(img, [u]);
  await hook.show(layer, ok(0));
  expect(extents(layer)).toHaveLength(2);
  expect(Math.min(...extents(layer).map((e) => e.size))).toBeGreaterThanOrEqual(Math.max(6, W * 0.011) - 0.01);
});

// Free text the translator calls a thought, over art, read from a narrow vertical column: no outline is known, so the English may run past the column.
const column = (contained: boolean): Unit => ({ ...unit(400, 400, "Why am I doing something like this", undefined), box: box(340, 250, 460, 550), area: box(342, 200, 458, 600), text: box(345, 255, 455, 545), ...(contained && { contained: true as const }) });

test("free text without a container may run past its narrow source column, a validated container bounds it", async () => {
  const free = hook.newLayer(img, [column(false)]), held = hook.newLayer(img, [column(true)]);
  await hook.show(free, ok(0));
  await hook.show(held, ok(0));
  expect(sizeOf(free)[0]!.size).toBeGreaterThan(1.1 * sizeOf(held)[0]!.size);
  expect(sizeOf(free)[0]!.text).not.toContain("-");
});

// A tall bubble, lettered in vertical Japanese: a room `x1..x2` wide holding one unit whose text box is 30 px across.
const bar = (x1: number, x2: number, y1 = 200, y2 = 440): Unit["interior"] => ({ y0: y1, step: 4, spans: Array.from({ length: (y2 - y1) / 4 }, (): [number, number] => [x1, x2]) });
const tallUnit = (en: string, x1: number, x2: number, text = { x1: 120, y1: 280, x2: 150, y2: 360 }): Unit => ({ ...unit(135, 320, en, bar(x1, x2)), text });
const sizeOf = (layer: El) => layer.querySelectorAll(".tl-text").map((t) => ({ size: Number(t.style["--s"]), text: t.textContent.replace(/\n/g, "|") }));

test("a lone word whose source lettering is small stays near that size, however much room its bubble has", async () => {
  const layer = hook.newLayer(img, [tallUnit("is—", 100, 180, { x1: 130, y1: 300, x2: 140, y2: 330 })]);
  await hook.show(layer, ok(0));
  const size = sizeOf(layer)[0]!.size;
  expect(size).toBeGreaterThan(14); // the source's size: 10 px glyphs, 1.4 for English
  expect(size).toBeLessThanOrEqual(1.3 * 14 + 0.01); // not a poster
});

test("an interior whose centroid lies outside it (a C) is lettered on its widest row, not left unplaced", async () => {
  const c = { y0: 400, step: 4, spans: Array.from({ length: 60 }, (_, i): [number, number] => (i >= 20 && i < 40 ? [100, 140] : [100, 400])) };
  const layer = hook.newLayer(img, [{ ...unit(250, 520, "Come over here now", c), kind: "speech" }]);
  await hook.show(layer, ok(0));
  const el = layer.querySelectorAll(".tl-text")[0]!, cy = (parseFloat(String(el.style.top)) / 100) * H;
  expect(Number(el.style["--s"])).toBeGreaterThan(6);
  expect(cy < 480 || cy > 560).toBe(true); // in one of the arms, not in the stem
});

// "Prepare my meal" in a room 140 wide: whole words letter at 33, with the cut "Pre-pare" at 36 (+9%).
const meal = (x2: number, text = { x1: 110, y1: 300, x2: 170, y2: 400 }) => ({ ...unit(115, 290, "Prepare my meal", bar(100, x2, 200, 380)), src: "ああ", glyphH: 20, text });

test("a word is cut only where whole words reach under 1.16 times the readable minimum, however much a cut would gain", async () => {
  const wide = hook.newLayer(img, [meal(240)]);
  await hook.show(wide, ok(0));
  expect(sizeOf(wide)[0]!.text).not.toContain("-");
  expect(sizeOf(wide)[0]!.size).toBeGreaterThan(30);
  // a room 24 wide: whole "Prepare" is under the minimum (8.8 px) there, "Pre-pare" fits it
  const narrow = hook.newLayer(img, [meal(124)]);
  await hook.show(narrow, ok(0));
  expect(sizeOf(narrow)[0]!.text).toContain("Pre-");
  // "Masturbation now": whole words fit a room 56 wide at 10.5 px (1.19 times the minimum), 50 wide at 9.3 (1.06), where the cut reaches 27 px
  const masturbation = (x2: number) => ({ ...unit(135, 320, "Masturbation now", bar(100, x2, 200, 520)), text: { x1: 120, y1: 280, x2: 150, y2: 360 } }) as Unit;
  const whole = hook.newLayer(img, [masturbation(156)]);
  await hook.show(whole, ok(0));
  expect(sizeOf(whole)[0]!.text).toBe("Masturbation|now");
  const cut = hook.newLayer(img, [masturbation(150)]);
  await hook.show(cut, ok(0));
  expect(sizeOf(cut)[0]!.text).toContain("-");
  expect(sizeOf(cut)[0]!.size).toBeGreaterThan(20);
});

test("a unit's hyphenation does not depend on the other units of the page", async () => {
  const solo = hook.newLayer(img, [meal(124)]);
  await hook.show(solo, ok(0));
  const crowd = hook.newLayer(img, [meal(124), unit(500, 300, "Hello there friend", disc(500, 300, 150)), unit(500, 700, "Come over here now", disc(500, 700, 150))]);
  await hook.show(crowd, ok(0, 1, 2));
  expect(sizeOf(crowd)[0]).toEqual(sizeOf(solo)[0]!);
});

test("an overprint is resolved by shrinking the later block; one that cannot clear stops at the readable minimum", async () => {
  const lone = (cy: number, en: string) => ({ ...unit(300, cy, en), interior: undefined });
  // the first block fills its area down to y 681; the second, centred at 700, overprints it until it shrinks under about 18 px (still above the minimum)
  const apartLayer = hook.newLayer(img, [lone(600, "Hello there my friend how are you today"), lone(700, "Not much, and you my dear old friend today")]);
  await hook.show(apartLayer, ok(0, 1));
  const [a, b] = extents(apartLayer);
  expect(b!.size).toBeGreaterThan(Math.max(6, W * 0.011));
  expect(a!.y2 <= b!.y1 || b!.y2 <= a!.y1 || a!.x2 <= b!.x1 || b!.x2 <= a!.x1).toBe(true); // shrunk until the blocks no longer overprint
  const same = hook.newLayer(img, [lone(600, "Hello there my friend how are you today"), lone(600, "Not much, and you my dear old friend today")]);
  await hook.show(same, ok(0, 1));
  const sizes = same.querySelectorAll(".tl-text").map((t) => Number(t.style["--s"]));
  expect(sizes).toHaveLength(2);
  expect(Math.min(...sizes)).toBeGreaterThanOrEqual(Math.max(6, W * 0.011) - 0.01); // same centre: no size clears it, the minimum is the floor
});

test("parts clear each other by 0.3 em beyond their outlines, not just their glyphs", async () => {
  // a narrow balloon (the parts overflow their rooms a little): unpadded, the two columns of 19 and 14 px lettering stand 7.4 px apart,
  // above 0.3 em, but their 0.19 em outlines (8 px of a 42 px em) overlap
  const layer = hook.newLayer(img, [{ ...columns(210), glyphH: 30, style: { fill: [0, 0, 0], outline: { color: [255, 255, 255], width: 8 } } }]);
  await hook.show(layer, ok(0));
  const e = extents(layer), [a, b] = e.map((t) => ({ ...t, pad: (8 / 42) * t.size })); // each block with its outline on every side
  if (e.length === 2) expect(Math.hypot(Math.max(0, a!.x1 - a!.pad - (b!.x2 + b!.pad), b!.x1 - b!.pad - (a!.x2 + a!.pad)), Math.max(0, a!.y1 - a!.pad - (b!.y2 + b!.pad), b!.y1 - b!.pad - (a!.y2 + a!.pad)))).toBeGreaterThanOrEqual(0.3 * Math.max(a!.size, b!.size) - 0.5);
  else expect(e).toHaveLength(1); // or one block
});

test("a word is cut when no whole-word layout reaches the readable minimum, and the larger layout wins even below it", async () => {
  // a room 14 wide: the hyphenated word fits at 7.5 px (under the 8.8 minimum), whole 'Masturbation' only at 2 px
  const u = { ...unit(135, 320, "Masturbation", bar(100, 114, 200, 520)), text: { x1: 120, y1: 280, x2: 150, y2: 360 } } as Unit;
  const layer = hook.newLayer(img, [u]);
  await hook.show(layer, ok(0));
  expect(sizeOf(layer)[0]!.text).toContain("-");
  expect(sizeOf(layer)[0]!.size).toBeGreaterThan(7);
});

test("an overprint that clears at exactly the readable minimum is resolved there, not left because the next 8% step would cross it", async () => {
  const mk = (cy: number, en: string): Unit => ({ ...unit(300, cy, en), interior: undefined, glyphH: 10, box: { x1: 250, y1: cy - 5, x2: 350, y2: cy + 5 }, area: { x1: 200, y1: cy - 12, x2: 400, y2: cy + 12 } });
  const layer = hook.newLayer(img, [mk(600, "Hello there my friend"), mk(610, "Not much and you friend")]);
  await hook.show(layer, ok(0, 1));
  const sizes = layer.querySelectorAll(".tl-text").map((t) => Number(t.style["--s"]));
  expect(sizes[1]).toBeCloseTo(Math.max(6, W * 0.011), 2); // 13.2 shrinks 8% at a time: 9.45, then the minimum 8.8 (the step would be 8.69)
});

test("a unit whose whole words fit at the readable minimum is not filled below it", async () => {
  // 'Katsuragi' is a name (no break): whole words fit a room 36 wide at 8.84 px (minimum 8.8), and 95% of that would be 8.4
  const u = { ...unit(135, 320, "Stop Katsuragi", bar(100, 136, 200, 520)), text: { x1: 120, y1: 280, x2: 150, y2: 360 } } as Unit;
  const layer = hook.newLayer(img, [u]);
  await hook.show(layer, ok(0));
  expect(sizeOf(layer)[0]!.text).toBe("Stop|Katsuragi");
  expect(sizeOf(layer)[0]!.size).toBeGreaterThanOrEqual(Math.max(6, W * 0.011) - 0.01);
});
