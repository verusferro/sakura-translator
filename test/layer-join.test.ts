import { beforeAll, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import type { Unit } from "../src/pipeline";
import { DEFAULTS, FONT_IDS } from "../src/settings";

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

// Three roomy single balloons, then one oval balloon of two units: a short text beside a long one, which `arrange` letters as one block.
const NO = "No!", LONG = "And in a position where you reach so deep already, I can feel every inch of it";
const page = () => [unit(200, 200, "Hello there friend"), unit(600, 300, "Come over here now"), unit(200, 700, "Nice to see you again"),
  unit(300, 1000, NO, disc(300, 1000, 120)), unit(380, 1000, LONG, disc(380, 1000, 120))];
const OTHERS = [0, 1, 2], PAIR = [3, 4];
const ok = (...is: number[]): [number, string][] => is.map((i) => [i, `ok:${i}`]);
const texts = (layer: El) => layer.querySelectorAll(".tl-text").map((t) => t.textContent.replace(/\n/g, " "));
const patches = (layer: El) => layer.querySelectorAll(".tl-patch").map((p) => Number(String(p.style.backgroundImage).match(/ok:(\d+)/)![1])).sort();
/** The texts with the short unit's English: the joined block is the only one. */
const block = (layer: El) => texts(layer).filter((t) => t.includes(NO));

test("a balloon lettered as one block appears once, with the last of its erases, whichever unit's erase comes last", async () => {
  for (const order of [PAIR, [...PAIR].reverse()]) {
    const layer = hook.newLayer(img, page());
    await hook.show(layer, ok(...OTHERS));
    expect(await hook.show(layer, ok(order[0]!))).toBe(false);
    expect(block(layer)).toEqual([]); // the first erase alone must not show the block, nor leave that unit blank
    expect(patches(layer)).toEqual(OTHERS);
    expect(await hook.show(layer, ok(order[1]!))).toBe(false);
    expect(block(layer)).toHaveLength(1);
    expect(block(layer)[0]).toContain("every");
    expect(texts(layer).filter((t) => t.includes("every"))).toHaveLength(1);
    expect(texts(layer)).toHaveLength(OTHERS.length + 1);
    expect(patches(layer)).toEqual([...OTHERS, ...PAIR]);
  }
});

test("both erases in one batch also give one block", async () => {
  const layer = hook.newLayer(img, page());
  await hook.show(layer, ok(0, 1, 2, 3, 4));
  expect(block(layer)).toHaveLength(1);
  expect(texts(layer)).toHaveLength(4);
  expect(patches(layer)).toEqual([0, 1, 2, 3, 4]);
});

test("a unit of the balloon without a usable erase keeps every original of it: no erased unit is left blank, in either order, batch or failure kind", async () => {
  const cases: { name: string; steps: [number, string | undefined][][] }[] = [
    { name: "missing first", steps: [[[3, undefined]], [[4, "ok:4"]]] },
    { name: "missing last", steps: [[[3, "ok:3"]], [[4, undefined]]] },
    { name: "undecodable last", steps: [[[4, "ok:4"]], [[3, "bad:3"]]] },
    { name: "undecodable first, one batch", steps: [[[3, "bad:3"], [4, "ok:4"]]] },
  ];
  for (const { name, steps } of cases) {
    const layer = hook.newLayer(img, page());
    expect(await hook.show(layer, ok(...OTHERS)), name).toBe(false);
    for (const step of steps) await hook.show(layer, step);
    expect(patches(layer), name).toEqual(OTHERS);
    expect(texts(layer).filter((t) => t.includes(NO) || t.includes("every")), name).toEqual([]);
    expect(texts(layer), name).toHaveLength(OTHERS.length);
    hook.lettering(layer); // a font change or a respelling letters the page afresh
    expect(patches(layer), name).toEqual(OTHERS);
    expect(texts(layer), name).toHaveLength(OTHERS.length);
    expect(texts(layer).filter((t) => t.includes(NO) || t.includes("every")), name).toEqual([]);
  }
  // the failure is reported (the page's `unsafe`), also where the other unit had an erase
  const layer = hook.newLayer(img, page());
  await hook.show(layer, ok(4));
  expect(await hook.show(layer, [[3, undefined]])).toBe(true);
});

test("lettering the page afresh keeps one block: every erase once, no duplicate or missing text, also with a unit still pending", async () => {
  const layer = hook.newLayer(img, page());
  await hook.show(layer, ok(...OTHERS, 3));
  hook.lettering(layer); // the balloon's other unit has no erase yet
  expect(patches(layer)).toEqual(OTHERS);
  expect(block(layer)).toEqual([]);
  expect(texts(layer)).toHaveLength(OTHERS.length);
  await hook.show(layer, ok(4));
  expect(patches(layer)).toEqual([...OTHERS, ...PAIR]);
  expect(block(layer)).toHaveLength(1);
  const before = texts(layer).sort();
  hook.lettering(layer);
  hook.lettering(layer);
  expect(texts(layer).sort()).toEqual(before);
  expect(patches(layer)).toEqual([...OTHERS, ...PAIR]);
});

test("a font change letters the page afresh with each erase and each block once", async () => {
  const layer = hook.newLayer(img, page());
  await hook.show(layer, ok(0, 1, 2, 3, 4));
  const old = layer.querySelectorAll(".tl-text");
  changed({ font: { newValue: FONT_IDS.find((id) => id !== DEFAULTS.font) } }, "local");
  for (let i = 0; i < 100 && layer.querySelectorAll(".tl-text").some((t) => old.includes(t)); i++) { // the texts are made afresh once the fonts settle
    const next = Promise.withResolvers<void>();
    setImmediate(next.resolve);
    await next.promise;
  }
  expect(layer.querySelectorAll(".tl-text").some((t) => old.includes(t))).toBe(false);
  expect(patches(layer)).toEqual([0, 1, 2, 3, 4]);
  expect(texts(layer).filter((t) => t.includes(NO))).toHaveLength(1);
  expect(texts(layer).filter((t) => t.includes("every"))).toHaveLength(1);
  changed({ font: { newValue: DEFAULTS.font } }, "local"); // the script's font is module state: put it back
});
