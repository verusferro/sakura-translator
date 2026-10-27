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

// One of several utterances without lobes is lettered as one block or a part per utterance, whichever comes out larger.
test("a balloon of two utterances is one block in an oval and one part each in two stacked rooms that no block can span", async () => {
  const A = "Why would you ever say a thing like that to me", B = "I really thought that you were on my side again";
  const rows = (top: boolean) => ({ y0: 800, step: 4, spans: Array.from({ length: 30 }, (_, i): [number, number] => ((i < 10) === top && i !== 10 && (i < 10 || i >= 20) ? [100, 500] : [0, 0])) });
  const stacked = { ...unit(300, 860, `${A} ${B}`, { y0: 800, step: 4, spans: Array.from({ length: 30 }, (_, i): [number, number] => (i < 10 || i >= 20 ? [100, 500] : [0, 0])) }), rooms: [{ en: A, room: rows(true) }, { en: B, room: rows(false) }] };
  const whole = disc(300, 1000, 120)!, half = (left: boolean) => ({ ...whole, spans: whole.spans.map(([l, x]): [number, number] => (left ? [l, 300] : [300, x])) });
  const oval = { ...unit(300, 1000, `No! ${LONG}`, whole), rooms: [{ en: "No!", room: half(false) }, { en: LONG, room: half(true) }] }; // the long text is squeezed into its half
  const one = hook.newLayer(img, [oval]);
  await hook.show(one, ok(0));
  expect(texts(one)).toHaveLength(1);
  const two = hook.newLayer(img, [stacked]);
  await hook.show(two, ok(0));
  expect(texts(two)).toHaveLength(2);
});
