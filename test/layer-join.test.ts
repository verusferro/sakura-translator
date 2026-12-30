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
/** `work`, `candidates`: the script's own (the pages and the background's replies are the test's: `site.els`, `site.reply`). */
type Hook = { newLayer(img: object, units: Unit[], near?: object, open?: string[]): El; addUnits(layer: El, units: Unit[]): void; show(layer: El, units: [number, string | undefined][]): Promise<boolean>; lettering(layer: El): void; work(img: object): Promise<void>; candidates(): object[]; state(): WeakMap<object, string> };
let hook: Hook;
const site: { els: object[]; reply: (m: Record<string, unknown>) => Promise<unknown> } = { els: [], reply: async () => ({}) };
beforeAll(async () => {
  const file = new URL("../src/content.ts", import.meta.url).pathname;
  const built = await Bun.build({
    entrypoints: [file], target: "browser", format: "iife",
    plugins: [{ name: "expose-layer", setup(b) {
      b.onLoad({ filter: /\/content\.ts$/ }, async () => ({ loader: "ts", contents: `${await Bun.file(file).text()}\n;globalThis.__layer = { newLayer, addUnits, show, lettering, work, candidates, state: () => state };` }));
    } }],
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const nothing = () => {};
  class Observer { observe() {} unobserve() {} }
  // an image "decodes" unless its patch URL says it does not
  class Image { src = ""; decode() { return this.src.startsWith("bad:") ? Promise.reject(new Error("decode")) : Promise.resolve(); } }
  const sandbox: Record<string, unknown> = {
    console, Promise, URL, performance, setTimeout, clearTimeout, setInterval: () => 0, fetch: async () => { throw new Error("no network"); },
    Image, FontFace: class { load() { return Promise.reject(new Error("no fonts")); } }, ResizeObserver: Observer, MutationObserver: Observer,
    location: { href: "https://reader.test/1" }, sessionStorage: { getItem: () => null, setItem: nothing, removeItem: nothing }, innerHeight: 800, addEventListener: nothing,
    document: { createElement: (tag: string) => new El(tag), createElementNS: (_ns: string, tag: string) => new El(tag), addEventListener: nothing, hidden: false, fonts: { add: nothing }, documentElement: { clientWidth: 800, append: nothing }, querySelectorAll: (sel: string) => sel.startsWith("img") ? site.els : [], images: [] },
    browser: { runtime: { getURL: (p: string) => p, onMessage: { addListener: nothing }, sendMessage: (m: Record<string, unknown>) => site.reply(m) }, storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: (fn: typeof changed) => { changed = fn; } } } },
  };
  sandbox.globalThis = sandbox.self = sandbox; // the hyphenator looks for Promise on `self`
  runInNewContext(await built.outputs[0]!.text(), sandbox);
  hook = sandbox.__layer as Hook;
});

const W = 800, H = 1200;
// what the script reads of an image it was given (`sync` goes through every layer's image on each tick)
const img = { naturalWidth: W, naturalHeight: H, offsetLeft: 0, offsetTop: 0, offsetWidth: W, offsetHeight: H, after() {}, dataset: {}, src: "", currentSrc: "", srcset: "", parentElement: null, isConnected: true };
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

test("a list's row with no readable size for its English keeps its original: no lettering, no erase", async () => {
  const cramped = (en: string, row?: true): Unit => ({ ...unit(400, 300, en), area: { x1: 390, y1: 296, x2: 410, y2: 304 }, kind: "sign", ...(row && { row }) });
  const shown = async (u: Unit) => { const layer = hook.newLayer(img, [unit(200, 700, "Nice to see you again"), u]); await hook.show(layer, ok(0, 1)); return { texts: texts(layer).length, patches: patches(layer) }; };
  expect(await shown(cramped("Mercenary's twin blades", true))).toEqual({ texts: 1, patches: [0] });
  expect(await shown(cramped("Mercenary's twin blades"))).toEqual({ texts: 2, patches: [0, 1] }); // any other text is lettered as small as it must be
});

test("rows of one list share the largest readable size and keep the original left edge", async () => {
  const rowOf = { x1: 80, y1: 100, x2: 420, y2: 300 };
  const row = (en: string, x1: number, x2: number, y: number, h = 30): Unit => ({
    ...unit(250, y, en), kind: "sign", row: true, rowOf, rowBox: { x1, y1: y - h / 2, x2, y2: y + h / 2 },
    box: { x1, y1: y - h / 2, x2, y2: y + h / 2 }, area: { x1: 80, y1: y - h / 2, x2: 420, y2: y + h / 2 },
  });
  const short = row("NONE", 100, 150, 140), long = row("Mercenary's Twin Blades", 100, 340, 170);
  const layer = hook.newLayer(img, [short, long]);
  await hook.show(layer, ok(0, 1));
  const els = layer.querySelectorAll(".tl-text");
  expect(els).toHaveLength(2);
  expect(String(els[0]!.style["--s"])).toBe(String(els[1]!.style["--s"])); // one size for the list
  expect(els.every((e) => e.style.textAlign === "left")).toBe(true);
  // the cramped row does not make the list unreadable: it stays drawn, the other keeps the readable minimum
  const tiny = row("A long label that cannot fit in this sliver of a row at any readable size", 100, 380, 200, 6);
  const layer2 = hook.newLayer(img, [row("NONE", 100, 150, 140), tiny]);
  await hook.show(layer2, ok(0, 1));
  expect(layer2.querySelectorAll(".tl-text")).toHaveLength(1);
  expect(patches(layer2)).toEqual([0]);
});

test("a skipped row keeps its original under neighbouring patches, also when patches arrive one at a time", async () => {
  const rowOf = { x1: 80, y1: 100, x2: 420, y2: 300 };
  const row = (en: string, y: number, h: number): Unit => ({
    ...unit(250, y, en), kind: "sign", row: true, rowOf, rowBox: { x1: 100, y1: y - h / 2, x2: 340, y2: y + h / 2 },
    box: { x1: 100, y1: y - h / 2, x2: 340, y2: y + h / 2 }, area: { x1: 80, y1: y - h / 2, x2: 420, y2: y + h / 2 },
  });
  const top = row("Mercenary's Twin Blades", 160, 48), tiny = row("A long label that cannot fit in this sliver of a row at any readable size", 176, 6);
  const bottom = row("Mercenary's Twin Blades", 230, 30);
  const layer = hook.newLayer(img, [top, tiny, bottom]);
  const patchOf = (i: number) => layer.querySelectorAll(".tl-patch").find((p) => String(p.style.backgroundImage).includes(`ok:${i}`));
  await hook.show(layer, ok(0)); // top patch first, before the skipped row's own patch arrives
  // the top patch's box overlaps the skipped row's original: it is cut around it
  const y = (v: number) => `${((v - 136) / 48) * 100}%`, clip = String(patchOf(0)!.style.clipPath);
  expect(clip).toContain(`polygon(evenodd, 0% 0%, 100% 0%, 100% 100%, 0% 100%, 0% 0%, 0% ${y(173)}, 100% ${y(173)}, 100% ${y(179)}, 0% ${y(179)}, 0% ${y(173)}, 0% 0%)`);
  await hook.show(layer, ok(1)); // the skipped row's patch arrives too, hidden
  expect(patches(layer)).toEqual([0]);
  expect(String(patchOf(0)!.style.clipPath)).toBe(clip);
  await hook.show(layer, ok(2));
  expect(patches(layer)).toEqual([0, 2]);
  expect(patchOf(2)!.style.clipPath).toBeFalsy(); // no overlap with the skipped row
  const els = layer.querySelectorAll(".tl-text");
  expect(els).toHaveLength(2);
  expect(els.every((e) => e.style.textAlign === "left")).toBe(true);
  expect(els[0]!.style.left).toBe(els[1]!.style.left); // the visible rows stay aligned to their column
  expect(String(els[0]!.style["--s"])).toBe(String(els[1]!.style["--s"]));
});

test("a balloon that starts to wait for the page above loses its erase with its English, and a neighbouring patch is cut around it", async () => {
  const rect = (top: number) => () => ({ left: 0, top, right: W, bottom: top + H, width: W, height: H }), blank = { textContent: "", classList: { contains: () => false }, querySelectorAll: () => [], previousElementSibling: null, getBoundingClientRect: rect(0) };
  const page = { ...img, getBoundingClientRect: rect(H), previousElementSibling: null as object | null };
  const edge = { ...unit(250, 40, "Cut above"), box: { x1: 200, y1: 0, x2: 300, y2: 90 } }, next = { ...unit(250, 110, "Next one"), box: { x1: 200, y1: 60, x2: 300, y2: 160 } };
  const layer = hook.newLayer(page, [edge, next], {}, ["above"]);
  await hook.show(layer, [...ok(0), ...ok(1)]);
  expect(patches(layer)).toEqual([0, 1]);
  page.previousElementSibling = blank; // the reader makes room for the page above
  hook.addUnits(layer, [unit(250, 600, "Later part")]);
  expect(patches(layer)).toEqual([1]);
  expect(String(layer.querySelectorAll(".tl-patch")[0]!.style.clipPath)).toContain("evenodd");
});

test("a weak label on a table row shares its size and stays in its column", async () => {
  const left = [["Vitality 30", 140], ["Stamina 20", 170], ["Strength 10", 200], ["Dexterity 15", 230], ["Endurance 3", 260]] as const;
  const right = [["Magic 10", 140, true], ["Agility 10", 200, false], ["Skill 15", 230, false], ["Luck 30", 260, false]] as const;
  const cell = (en: string, x: number, y: number, label = false): Unit => ({
    ...unit(x, y, en), kind: "sign", box: { x1: x - 60, y1: y - 12, x2: x + 60, y2: y + 12 }, area: { x1: x - 70, y1: y - 12, x2: x + 70, y2: y + 12 },
    text: { x1: x - 50, y1: y - 10, x2: x + 50, y2: y + 10 }, ...(label ? { label: true as const } : { row: true as const, rowOf: { x1: x - 70, y1: 120, x2: x + 70, y2: 280 }, rowBox: { x1: x - 50, y1: y - 10, x2: x + 50, y2: y + 10 } }),
  });
  const units = [...left.map(([en, y]) => cell(en, 220, y)), ...right.map(([en, y, label]) => cell(en, 480, y, label))];
  const layer = hook.newLayer(img, units);
  await hook.show(layer, ok(...units.map((_, i) => i)));
  const els = layer.querySelectorAll(".tl-text");
  expect(els).toHaveLength(units.length);
  expect(new Set(els.map((e) => String(e.style["--s"]))).size).toBe(1); // one size for the whole table, weak label included
  expect(els.every((e) => e.style.textAlign === "left")).toBe(true);
  const mag = els.find((e) => e.textContent === "Magic 10")!;
  const skill = els.find((e) => e.textContent === "Skill 15")!;
  expect(mag.style.left).toBe(skill.style.left); // same length and column edge, not the left column's place
});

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

// Firefox's page translation ("Translated from Spanish to English") rewrote the lettering after layout: "LET'S AND HURRY GET THERE."
test("the overlay is marked as not to be translated by the browser", () => {
  expect((hook.newLayer(img, page()) as El & { translate?: boolean }).translate).toBe(false);
});

// A list (`Unit.chat`: rows, left-aligned) in a balloon with a narrow tip and tail: its rows are lettered in the width the band of rows they take has, not the narrowest row of the whole balloon
// (zero there, so no row layout fitted at any size and `plan` read the size of nothing: the whole page's overlay failed).
test("a list in a balloon with a narrow tip and tail is lettered one item per row", async () => {
  const widths = [...Array(8).fill(6), ...Array(40).fill(260), ...Array(8).fill(6)] as number[];
  const interior: Unit["interior"] = { y0: 900, step: 4, spans: widths.map((w): [number, number] => [340 - w / 2, 340 + w / 2]) };
  const items = ["• Pads ×4", "• Clip (small)", "• Electrode"];
  const list = { ...unit(340, 996, items.join("\n"), interior), chat: true };
  const layer = hook.newLayer(img, [list]);
  await hook.show(layer, ok(0));
  const blocks = layer.querySelectorAll(".tl-text");
  expect(blocks).toHaveLength(1);
  const rows = blocks[0]!.textContent.split("\n"); // an item wraps only inside itself
  expect(rows.filter((r) => r.startsWith("•"))).toHaveLength(items.length);
  expect(rows.filter((r) => r.includes("•", 1))).toHaveLength(0);
  expect(rows.join(" ")).toBe(items.join(" "));
  expect(blocks[0]!.className).toContain("tl-chat");
});

// A list in a balloon as thin everywhere as its tips still gets lettering (a size of nothing is never read), and the page's other units stay.
test("a list in a very thin balloon does not fail the page", async () => {
  const interior: Unit["interior"] = { y0: 900, step: 4, spans: Array.from({ length: 48 }, (): [number, number] => [339, 341]) };
  const list = { ...unit(340, 996, "• Pads ×4\n• Clip", interior), chat: true };
  const layer = hook.newLayer(img, [list, unit(200, 200, "Hello there friend")]);
  await hook.show(layer, ok(0, 1));
  expect(texts(layer)).toContain("Hello there friend");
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
const A = "Why would you ever say a thing like that to me after all the years we spent together", B = "I really thought that you were on my side again and that nothing would ever change that";
const half = (r: NonNullable<Unit["interior"]>, from: number, to: number) => ({ ...r, spans: r.spans.map(([l, x], i): [number, number] => { const y = r.y0 + i * r.step; return y >= from && y < to ? [l, x] : [0, 0]; }) });
const columns = (x2: number, boxes = [box((100 + x2) / 2 + 30, 300, x2 - 40, 700), box(110, 300, (100 + x2) / 2 - 30, 700)]): Unit => ({ ...unit(250, 500, `${A} ${B}`, strip(100, x2, 200, 800)), text: box(150, 300, x2 - 50, 700), rooms: [{ en: A, src: "あ", box: boxes[0]!, room: strip((100 + x2) / 2, x2, 200, 800)! }, { en: B, src: "あ", box: boxes[1]!, room: strip(100, (100 + x2) / 2, 200, 800)! }] });
/** The lettering of each text element: size, its horizontal extent (the canvas of this test gives every glyph half an em; a squeeze narrows it) and the row it stands on. */
const extents = (layer: El) => layer.querySelectorAll(".tl-text").map((t) => { const lines = t.textContent.split("\n"), size = Number(t.style["--s"]), q = Number(/scaleX\(([\d.]+)\)/.exec(String(t.style.transform))?.[1] ?? 1), w = Math.max(...lines.map((x) => x.length)) * 0.5 * size * q, cx = (parseFloat(String(t.style.left)) / 100) * W, cy = (parseFloat(String(t.style.top)) / 100) * H, h = lines.length * size * fontSpec(DEFAULTS.font, []).lh; return { size, x1: cx - w / 2, x2: cx + w / 2, y1: cy - h / 2, y2: cy + h / 2, cy }; });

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

test("the union of a balloon's text boxes is no lettering that stood past its room: the balloon stays parts", async () => {
  const layer = hook.newLayer(img, [{ ...columns(400), text: box(40, 300, 460, 700) }]);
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
  const roomy = hook.newLayer(img, [columns(400)]);
  await hook.show(roomy, ok(0));
  expect(extents(roomy)).toHaveLength(2);
  expect(Math.min(...extents(roomy).map((e) => e.size))).toBeGreaterThanOrEqual(Math.max(6, W * 0.011) - 0.01);
  const narrow = hook.newLayer(img, [columns(128)]); // a room 28 wide: not even "would" fits a part at the minimum
  await hook.show(narrow, ok(0));
  expect(texts(narrow)).toHaveLength(1);
});

test("a balloon stays parts, each at its own place, where one block would letter far bigger", async () => {
  // the right utterance has a column 50 wide for a long text, so both parts are held to its size; the balloon as a whole is 300 wide
  const u = columns(400);
  u.rooms![0]!.room = strip(350, 400, 200, 800)!;
  u.rooms![1]!.room = strip(100, 350, 200, 800)!;
  const layer = hook.newLayer(img, [u]);
  await hook.show(layer, ok(0));
  const [first, second] = extents(layer);
  expect(extents(layer)).toHaveLength(2);
  expect(first!.x1).toBeGreaterThan(second!.x2); // the first utterance on the right, as in the original
  expect(Math.min(first!.size, second!.size)).toBeGreaterThanOrEqual(Math.max(6, W * 0.011) - 0.01);
});

// Three utterances in two touching balloons (a drawn sound effect on the edge of one, in a sliver of paper, and a long text in each balloon): the balloons are lettered as parts at their
// own sizes, not held to the fragment's size (the parts of es-8 p7 were 12.7, 28.6 and 33.2 px on their own and 12.7, 15.2 and 15.2 shared), and not one block bigger than the fragment.
test("a fragment in a sliver of paper does not hold the other parts of its balloon to its size", async () => {
  const rooms = [
    { en: "HAA Aah…", src: "あ", box: box(105, 212, 150, 232), room: half(strip(100, 156, 200, 800)!, 210, 234) },
    { en: A, src: "あ", box: box(120, 300, 380, 500), room: half(strip(100, 400, 200, 800)!, 280, 520) },
    { en: B, src: "あ", box: box(120, 560, 380, 760), room: half(strip(100, 400, 200, 800)!, 540, 800) },
  ];
  const u: Unit = { ...unit(250, 500, `HAA Aah… ${A} ${B}`, strip(100, 400, 200, 800)), text: box(105, 210, 380, 760), rooms };
  const layer = hook.newLayer(img, [u]);
  await hook.show(layer, ok(0));
  const sizes = extents(layer).map((e) => e.size);
  expect(sizes).toHaveLength(3);
  expect(Math.min(...sizes.slice(1))).toBeGreaterThan(1.5 * sizes[0]!);
});

// The same two utterances ("No!" and a long one) in an open oval, side by side, and in two lobes joined by a neck: each in the room of its own half.
const sphere = (cy: number, r: number) => (y: number) => Math.sqrt(Math.max(0, r * r - (y - cy) ** 2));
const lobes = (half: (y: number) => number, neck?: [number, number]): NonNullable<Unit["interior"]> => ({ y0: 300, step: 4, spans: Array.from({ length: 125 }, (_, i): [number, number] => { const y = 300 + (i + 0.5) * 4, h = half(y); return neck && y > neck[0] && y < neck[1] ? [280, 320] : h > 0 ? [Math.round(300 - h), Math.round(300 + h)] : [0, 0]; }) });
const pair = (interior: NonNullable<Unit["interior"]>, first: Unit["box"], second: Unit["box"], cut: number, said = "No!"): Unit => ({ ...unit(300, 550, `${said} ${LONG}`, interior), text: box(250, 350, 350, 750), rooms: [{ en: said, src: "あ", box: first, room: half(interior, 0, cut) }, { en: LONG, src: "あ", box: second, room: half(interior, cut, 9999) }] });
const ratio = (layer: El) => { const s = extents(layer).map((e) => e.size); return Math.max(...s) / Math.min(...s); };

test("the parts of a balloon share a size, also those of two lobes joined by a neck", async () => {
  const open = hook.newLayer(img, [pair(lobes(sphere(550, 200)), box(220, 400, 380, 480), box(220, 620, 380, 700), 550, "No way, you can not mean that")]);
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
  const u: Unit = { ...unit(250, 500, `${A} ${B}`, strip(100, 400, 200, 800)), text: box(120, 300, 380, 700), rooms: [{ en: B, src: "あ", box: box(120, 300, 200, 700), room: strip(100, 340, 200, 800)! }, { en: "Wait", src: "あ", box: box(340, 300, 400, 700), room: strip(340, 400, 200, 800)! }] };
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
  // parts or, where they cannot clear each other, one block: either way nothing falls under the minimum
  expect(Math.min(...extents(layer).map((e) => e.size))).toBeGreaterThanOrEqual(Math.max(6, W * 0.011) - 0.01);
});

// Free text the translator calls a thought, over art, read from a narrow vertical column: no outline is known, so the English may run past the column.
const column = (contained: boolean): Unit => ({ ...unit(400, 400, "Why am I doing something like this", undefined), box: box(340, 250, 460, 550), area: box(342, 200, 458, 600), text: box(345, 255, 455, 545), ...(contained && { contained: true as const }) });

test("free text without a container may run past its narrow source column, a validated container bounds it", async () => {
  const free = hook.newLayer({ ...img }, [column(false)]), held = hook.newLayer({ ...img }, [column(true)]);
  await hook.show(free, ok(0));
  await hook.show(held, ok(0));
  expect(sizeOf(free)[0]!.size).toBeGreaterThan(1.1 * sizeOf(held)[0]!.size);
  expect(sizeOf(free)[0]!.text).not.toContain("-");
});

// A tall bubble, lettered in vertical Japanese: a room `x1..x2` wide holding one unit whose text box is 30 px across.
const bar = (x1: number, x2: number, y1 = 200, y2 = 440): Unit["interior"] => ({ y0: y1, step: 4, spans: Array.from({ length: (y2 - y1) / 4 }, (): [number, number] => [x1, x2]) });
const tallUnit = (en: string, x1: number, x2: number, text = { x1: 120, y1: 280, x2: 150, y2: 360 }): Unit => ({ ...unit(135, 320, en, bar(x1, x2)), text });
const sizeOf = (layer: El) => layer.querySelectorAll(".tl-text").map((t) => ({ size: Number(t.style["--s"]), text: t.textContent.replace(/\n/g, "|") }));

test("lettering that ran over the art beside its room lets the English run as wide as that lettering stood", async () => {
  // a shout drawn 240 px wide over a strip of paper 60 px wide: the strip is no wall (the lettering crossed it)
  const shout = (text: Unit["text"]): Unit => ({ ...tallUnit("Got it!", 105, 165, text), kind: "speech" });
  const held = hook.newLayer({ ...img }, [shout({ x1: 120, y1: 280, x2: 150, y2: 360 })]), over = hook.newLayer({ ...img }, [shout({ x1: 15, y1: 280, x2: 255, y2: 360 })]);
  await hook.show(held, ok(0));
  await hook.show(over, ok(0));
  expect(sizeOf(over)[0]!.size).toBeGreaterThan(1.3 * sizeOf(held)[0]!.size);
});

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
const meal = (x2: number, text = { x1: 102, y1: 300, x2: 122, y2: 400 }) => ({ ...unit(115, 290, "Prepare my meal", bar(100, x2, 200, 380)), src: "ああ", glyphH: 20, text });

test("a word is cut only where whole words reach under 1.16 times the readable minimum, however much a cut would gain", async () => {
  const wide = hook.newLayer(img, [meal(240)]);
  await hook.show(wide, ok(0));
  expect(sizeOf(wide)[0]!.text).not.toContain("-");
  expect(sizeOf(wide)[0]!.size).toBeGreaterThan(30);
  // a room 24 wide: whole "Prepare" is under the minimum (8.8 px) there, "Pre-pare" fits it
  const narrow = hook.newLayer(img, [meal(124)]);
  await hook.show(narrow, ok(0));
  expect(sizeOf(narrow)[0]!.text).toContain("Pre-");
  // "Masturbation now": whole words fit a room 62 wide (plus the overflow past its outline) at about 1.19 times the minimum, 54 wide at about 1.06, where the cut reaches 27 px
  const masturbation = (x2: number) => ({ ...unit(135, 320, "Masturbation now", bar(100, x2, 200, 520)), text: { x1: 120, y1: 280, x2: 150, y2: 360 } }) as Unit;
  const whole = hook.newLayer(img, [masturbation(162)]);
  await hook.show(whole, ok(0));
  expect(sizeOf(whole)[0]!.text).toBe("Masturbation|now");
  const cut = hook.newLayer(img, [masturbation(154)]);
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

test("a glow is drawn as a grown copy of the lettering under the blur, and a glow has no surface ring over it", async () => {
  const shadows = async (extra: Partial<Unit>) => {
    const layer = hook.newLayer(img, [{ ...unit(200, 200, "Hello there friend"), ...extra }]);
    await hook.show(layer, ok(0));
    return String(layer.querySelector(".tl-text")!.style["text-shadow"]).split(/,(?![^(]*\))/).map((s) => s.trim());
  };
  const glow = { color: [252, 183, 131] as [number, number, number], radius: 15, strength: 0.8 };
  const lit = await shadows({ stroke: true, style: { fill: [255, 250, 234], glow } });
  // 12 copies shifted outward, half the strength each, and the plain blur at the full strength; nothing else (no ring in the surface colour)
  expect(lit).toHaveLength(13);
  expect(lit.slice(0, 12).every((s) => !s.startsWith("0.0000em 0.0000em") && s.endsWith("rgba(252,183,131,0.4)"))).toBe(true);
  expect(lit[12]).toContain("rgba(252,183,131,0.8)");
  // a unit with no glow and a rebuilt surface keeps its ring
  expect((await shadows({ stroke: true })).length).toBeGreaterThan(13);
});

test("free lettering with a glow is centred on the rows of its face, not on the erased box that holds the glow", async () => {
  // the box (and area) is 100 px tall round y 500, the face only its upper 30 px (a glow reaching far below the glyphs)
  const glowing = (ink?: Unit["box"]) => ({ ...unit(300, 500, "Hello"), glyphH: 30, area: { x1: 200, y1: 450, x2: 400, y2: 550 }, ...(ink && { style: { fill: [255, 250, 234] as [number, number, number], glow: { color: [252, 183, 131] as [number, number, number], radius: 10, strength: 0.8 }, ink } }) });
  const mid = async (u: Unit) => { const layer = hook.newLayer(img, [u]); await hook.show(layer, ok(0)); const [e] = extents(layer); return (e!.y1 + e!.y2) / 2; };
  expect(Math.abs((await mid(glowing())) - 500)).toBeLessThan(3);
  expect(Math.abs((await mid(glowing({ x1: 250, y1: 455, x2: 350, y2: 485 }))) - 470)).toBeLessThan(3);
});

test("a word is cut when no whole-word layout reaches the readable minimum, and the larger layout wins even below it", async () => {
  // a room 14 wide: the hyphenated word fits at 7.5 px (under the 8.8 minimum), whole 'Masturbation' only at 2 px
  const u = { ...unit(135, 320, "Masturbation", bar(100, 114, 200, 520)), text: { x1: 120, y1: 280, x2: 150, y2: 360 } } as Unit;
  const layer = hook.newLayer(img, [u]);
  await hook.show(layer, ok(0));
  expect(sizeOf(layer)[0]!.text).toContain("-");
  expect(sizeOf(layer)[0]!.size).toBeGreaterThan(7);
});

test("two title lines on one sign keep a like size: the larger gives way, not always the later", async () => {
  const line = (en: string, x1: number, y1: number, x2: number, y2: number): Unit => ({ box: { x1, y1, x2, y2 }, area: { x1, y1, x2, y2 }, text: { x1: x1 + 12, y1: y1 + 10, x2: x2 - 12, y2: y2 - 27 }, bg: [255, 230, 120], fg: [0, 0, 0], en, src: "市場の日", kind: "sign", chat: false, glyphH: 21, patch: "data:image/png;base64,AA" });
  const layer = hook.newLayer({ ...img }, [line("Komona City:", 85, 26, 254, 98), line("Market Day", 173, 39, 314, 111)]);
  await hook.show(layer, ok(0, 1));
  const [a, b] = sizeOf(layer);
  expect(Math.max(a!.size, b!.size) / Math.min(a!.size, b!.size)).toBeLessThan(1.25);
});

test("an overprint that clears at exactly the readable minimum is resolved there, not left because the next 8% step would cross it", async () => {
  const mk = (cy: number, en: string): Unit => ({ ...unit(300, cy, en), interior: undefined, glyphH: 10, box: { x1: 250, y1: cy - 5, x2: 350, y2: cy + 5 }, area: { x1: 200, y1: cy - 12, x2: 400, y2: cy + 12 } });
  const layer = hook.newLayer(img, [mk(600, "Hello there my friend"), mk(610, "Not much and you friend")]);
  await hook.show(layer, ok(0, 1));
  const sizes = layer.querySelectorAll(".tl-text").map((t) => Number(t.style["--s"]));
  expect(sizes[1]).toBeCloseTo(Math.max(6, W * 0.011), 2); // 13.2 shrinks 8% at a time: 9.45, then the minimum 8.8 (the step would be 8.69)
});

test("a unit whose whole words fit at the readable minimum is not filled below it", async () => {
  // 'Katsuragi' is a name (no break): whole words fit a room 39 wide (plus the overflow past its outline) at about the minimum (8.8 px), and 95% of that would be under it
  const u = { ...unit(135, 320, "Stop Katsuragi", bar(100, 139, 200, 520)), text: { x1: 120, y1: 280, x2: 150, y2: 360 } } as Unit;
  const layer = hook.newLayer(img, [u]);
  await hook.show(layer, ok(0));
  expect(sizeOf(layer)[0]!.text).toBe("Stop|Katsuragi");
  expect(sizeOf(layer)[0]!.size).toBeGreaterThanOrEqual(Math.max(6, W * 0.011) - 0.01);
});

// A unit lettered much larger than the page's usual (a title in 400 px type among 30 px dialogue) is sized from its own glyphs: its size ceiling (W * 0.08)
// grows with them, instead of holding a title that spans the page to the size of a quiet bubble.
test("lettering far larger than the page's usual may pass the page's size ceiling", async () => {
  const title = (glyphH: number): Unit => ({ ...unit(400, 600, "Night Shift Security guard"), kind: "sign", glyphH, src: "야간경비원", interior: undefined, contained: true, box: { x1: 50, y1: 300, x2: 750, y2: 900 }, area: { x1: 50, y1: 300, x2: 750, y2: 900 }, text: { x1: 100, y1: 350, x2: 700, y2: 850 } });
  const sizeAt = async (glyphH: number) => {
    const layer = hook.newLayer(img, [unit(200, 100, "Hello there friend"), unit(600, 100, "Come over here now"), title(glyphH)]);
    await hook.show(layer, ok(0, 1, 2));
    return Number(layer.querySelectorAll(".tl-text")[2]!.style["--s"]);
  };
  expect(await sizeAt(30)).toBeLessThanOrEqual(W * 0.08); // as big as the quiet bubbles: the page ceiling holds
  expect(await sizeAt(300)).toBeGreaterThan(W * 0.08); // 64 px ceiling
});

// A loud unit's ceiling grows from the page's size ceiling (W * 0.08), not from its own glyphs, so a unit only 2 times the page's usual could reach 3 times its own
// size. English is held to the source's lettering: caps as tall as the source's (a capitals face's letter is about 0.79 em). Japanese and Chinese lettering (book pages) keeps the old ceiling.
test("a loud Latin-source unit is lettered no larger than its source, a Japanese one keeps the page ceiling's growth", async () => {
  const title = (src: string): Unit => ({ ...unit(400, 600, "Night Shift Security guard"), kind: "sign", glyphH: 60, src, interior: undefined, contained: true, box: { x1: 50, y1: 300, x2: 750, y2: 900 }, area: { x1: 50, y1: 300, x2: 750, y2: 900 }, text: { x1: 100, y1: 350, x2: 700, y2: 850 } });
  const sizeOf2 = async (src: string) => {
    const layer = hook.newLayer(img, [unit(200, 100, "Hello there friend"), unit(600, 100, "Come over here now"), title(src)]);
    await hook.show(layer, ok(0, 1, 2));
    return Number(layer.querySelectorAll(".tl-text")[2]!.style["--s"]);
  };
  expect(await sizeOf2("GUARDIA DE SEGURIDAD")).toBeLessThanOrEqual(60 * 1.27); // the source's caps: 76 px
  expect(await sizeOf2("警備員")).toBeGreaterThan(60 * 1.27 * 1.05);
  expect(await sizeOf2("警備員A")).toBeGreaterThan(60 * 1.27 * 1.05); // a Latin letter in a Japanese line (an acronym, a name, 'w') does not make it a Latin source
  expect(await sizeOf2("マジかよw")).toBeGreaterThan(60 * 1.27 * 1.05);
});

test("a block widened for a narrow column keeps its centre when a neighbour holds one side: the free side's outline keeps its margin", async () => {
  const run = async (at: ReturnType<typeof box> | null) => {
    const units = [column(false), ...(at ? [{ ...unit(at.x1 + 60, (at.y1 + at.y2) / 2, "Hello there"), box: at, area: at }] : [])], layer = hook.newLayer(img, units);
    await hook.show(layer, ok(...units.map((_, i) => i)));
    return extents(layer)[0]!;
  };
  const alone = await run(null), held = await run(box(458, 380, 560, 420)); // a box touching the column's right edge, on the rows of the block
  const centre = (e: { x1: number; x2: number }) => (e.x1 + e.x2) / 2;
  expect(alone.size).toBeGreaterThan(held.size); // the neighbour holds the widening
  expect(centre(held)).toBeCloseTo(centre(alone), 6); // and the free left side does not take the room: the block stays centred
  expect(held.x2).toBeLessThanOrEqual(458 + 1e-6);
});

// ---- a tall strip arrives part by part (`TranslateReply.more`, the `units` message): `work` adds each part to the one overlay
const settle = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) { const next = Promise.withResolvers<void>(); setImmediate(next.resolve); await next.promise; } expect(done()).toBe(true); };
/** A page element the script can work on: `layer` is the overlay it was given, `top`/`height` its place in the viewport (800 px high). */
const pageEl = (src: string, top = 0, height = H) => Object.assign(new El("img"), {
  src, currentSrc: src, srcset: "", complete: true, naturalWidth: W, naturalHeight: H, clientWidth: W, parentElement: null, isConnected: true, offsetLeft: 0, offsetTop: 0, offsetWidth: W, offsetHeight: height, layer: undefined as El | undefined,
  after(n: El) { this.layer = n; }, getBoundingClientRect: () => ({ left: 0, top, right: W, bottom: top + height }),
});
const shown = (u: Unit, patch: string): Unit => ({ ...u, patch });
const U0 = shown(unit(200, 200, "Hello there friend"), "ok:0"), U1 = shown(unit(600, 300, "Come over here now"), "ok:1");
const U2: Unit = { ...unit(200, 700, "Nice to see you again"), pending: true }, U3 = shown(unit(600, 900, "See you soon"), "ok:3");
const KEY = "tl67:fixture:https://images.test/strip", JOB = 7; // the strip job its `translate` reply names: every later message carries it
/** The background's answers: `first` for `translate`, `later[n]` (a promise: the part is out when it settles) for part n, `patches` for the inpainting of a part; every message is kept. */
function background(first: object, later: Promise<object>[], patches: Record<number, Record<number, string>> = {}) {
  const sent: Record<string, unknown>[] = [];
  site.reply = async (m) => {
    sent.push(m);
    if (m.type === "translate") return first;
    if (m.type === "units") return later[(m.part as number) - 1];
    if (m.type === "patches") return { patches: patches[m.part as number] ?? {} };
    return {};
  };
  return { sent, asked: (type: string) => sent.filter((m) => m.type === type) };
}

test("a later part adds its units to the overlay without taking down what is shown", async () => {
  const layer = hook.newLayer(img, [U0, U1]);
  await hook.show(layer, ok(0, 1));
  const patchEls = layer.querySelectorAll(".tl-patch"), before = texts(layer).sort();
  hook.addUnits(layer, [unit(200, 700, "Nice to see you again")]);
  expect(layer.querySelectorAll(".tl-patch").every((p, i) => p === patchEls[i])).toBe(true); // the erase patches stay the same elements
  expect(layer.querySelectorAll(".tl-patch")).toHaveLength(2);
  expect(texts(layer).sort()).toEqual(before); // the new unit is not up without its erase
  await hook.show(layer, ok(2));
  expect(texts(layer)).toHaveLength(3);
  expect(patches(layer)).toEqual([0, 1, 2]);
  const order = layer.children.map((c) => c.withClass("tl-patch"));
  expect(order.lastIndexOf(true)).toBeLessThan(order.indexOf(false)); // every patch below every text
});

test("a strip's later parts join the overlay in order; the page is done, counted and marked only after the last part", async () => {
  const el = pageEl("https://images.test/strip"), part1 = Promise.withResolvers<object>(), part2 = Promise.withResolvers<object>();
  const bg = background({ units: [U0, U1], key: KEY, more: true, job: JOB }, [part1.promise, part2.promise], { 1: { 2: "ok:2" } });
  const working = hook.work(el);
  await settle(() => bg.asked("units").length === 1);
  expect(bg.asked("units")[0]).toMatchObject({ key: KEY, job: JOB, part: 1, from: 2 }); // asked once the first part is up, holding two units
  expect(patches(el.layer!)).toEqual([0, 1]);
  expect(el.layer!.dataset.done).toBeUndefined();
  expect(hook.state().get(el)).toBe("working");
  part1.resolve({ units: [U2], more: true });
  await settle(() => bg.asked("units").length === 2);
  expect(bg.asked("units")[1]).toMatchObject({ job: JOB, part: 2, from: 3 });
  expect(bg.asked("patches")).toEqual([{ type: "patches", key: KEY, part: 1, job: JOB }]); // the inpainting of the part with text over art, by its part
  await settle(() => patches(el.layer!).length === 3); // U2 is up with its erase
  expect(patches(el.layer!)).toEqual([0, 1, 2]);
  expect(el.layer!.dataset.done).toBeUndefined(); // one part is still to come
  part2.resolve({ units: [U3] });
  await working;
  await settle(() => el.layer!.dataset.done === "1");
  expect(hook.state().get(el)).toBe("done");
  expect(texts(el.layer!)).toHaveLength(4);
  expect(patches(el.layer!)).toEqual([0, 1, 2, 3]);
  expect(bg.asked("units")).toHaveLength(2); // nothing asked after the last part
});

test("a page swapped between two parts asks for no more and stays unfinished", async () => {
  const el = pageEl("https://images.test/strip"), part1 = Promise.withResolvers<object>();
  const bg = background({ units: [U0, U1], key: KEY, more: true, job: JOB }, [part1.promise]);
  const working = hook.work(el);
  await settle(() => bg.asked("units").length === 1);
  el.src = el.currentSrc = "https://images.test/another"; // the reader showed another page in this <img>
  part1.resolve({ units: [U3], more: true });
  await working;
  expect(bg.asked("units")).toHaveLength(1);
  expect(el.layer!.dataset.done).toBeUndefined();
  expect(patches(el.layer!)).toEqual([0, 1]); // the late part is not added
});

test("a window that failed after the first part leaves the parts shown, marks the page failed and finishes nothing", async () => {
  const el = pageEl("https://images.test/strip");
  const bg = background({ units: [U0, U1], key: KEY, more: true, job: JOB }, [Promise.resolve({ error: "provider down" })]);
  await hook.work(el);
  expect(bg.asked("units")).toHaveLength(1);
  expect(el.layer!.dataset.error).toBe("1");
  expect(el.layer!.dataset.done).toBeUndefined();
  expect(hook.state().get(el)).toBe("error");
  expect(patches(el.layer!)).toEqual([0, 1]);
});

test("a page of one part is done at once: no later part is asked for", async () => {
  const el = pageEl("https://images.test/book");
  const bg = background({ units: [U0, U1], key: KEY }, []);
  await hook.work(el);
  expect(bg.asked("units")).toEqual([]);
  expect(el.layer!.dataset.done).toBe("1");
  expect(hook.state().get(el)).toBe("done");
});

// ---- the pages of a webtoon are strips of ten screens: the next one is picked up as soon as its source is ready (a canvas has none until its PNG is encoded)
test("the next strip is a candidate however far down it starts, once it has a source; the one after it waits", () => {
  const strip = (src: string, top: number) => pageEl(src, top, 8000);
  const first = strip("https://images.test/1", 0), second = strip("https://images.test/2", 8000), third = strip("https://images.test/3", 16000);
  site.els = [first, second, third];
  expect(hook.candidates()).toEqual([first, second]); // a 10-screen strip is one page ahead, so the next strip is picked up
  second.src = second.currentSrc = ""; // its canvas is not encoded yet: no source, no page
  site.els = [first, second];
  expect(hook.candidates()).toEqual([first]);
  second.src = second.currentSrc = "https://images.test/2"; // encoded: the next tick takes it
  expect(hook.candidates()).toEqual([first, second]);
  site.els = [];
});

test("each line is set in its voice's font: the one that goes with the speech font, or the one picked for that voice", async () => {
  const layer = hook.newLayer({ ...img }, [{ ...unit(200, 200, "Hey!!!"), kind: "shout" }, { ...unit(600, 300, "Get out"), kind: "speech", emphasis: true }, { ...unit(200, 700, "Dear son"), kind: "thought" }]);
  await hook.show(layer, ok(0, 1, 2));
  const first = () => layer.querySelectorAll(".tl-text").map((t) => String(t.style["--ff"]).split(",")[0]);
  expect(first()).toEqual(["TLCN", "TLGS", "TLCNI"]);
  changed({ font: { newValue: "patrick" } }, "local");
  hook.lettering(layer);
  expect(first()).toEqual(["TLPH", "TLPH", "TLPH"]);
  changed({ font: { newValue: "scanlation" } }, "local");
  changed({ voices: { newValue: { shout: "boogaloo", thought: "user:0123456789abcdef", narration: "comicItalic" } } }, "local");
  hook.lettering(layer);
  expect(first()).toEqual(["TLCN", "TLBO", "TLCNI"]); // the thought's font is not on this device: the default one
  changed({ voices: { newValue: undefined } }, "local");
});

test("a crying, monster or typed line is set in its own face, only while More voices is on", async () => {
  changed({ pictures: { newValue: true } }, "local");
  const layer = hook.newLayer({ ...img }, [
    { ...unit(200, 200, "Wah!"), kind: "speech", voice: "cry" },
    { ...unit(600, 300, "Grr!"), kind: "speech", voice: "monster" },
    { ...unit(200, 500, "Level 12: +5 STR"), kind: "sign", voice: "typed" },
  ]);
  await hook.show(layer, ok(0, 1, 2));
  const faces = () => layer.querySelectorAll(".tl-text").map((t) => String(t.style["--ff"]).split(",")[0]);
  expect(faces()).toEqual(["TLSH", "TLAL", "TLCP"]);
  changed({ pictures: { newValue: false } }, "local"); // a stored page keeps its voices, the switch decides
  await hook.show(layer, ok(0, 1, 2));
  expect(faces().filter((f) => /TLSH|TLAL|TLCP/.test(f!))).toEqual([]);
  changed({ pictures: { newValue: true } }, "local");
});

test("a list and a chat keep their rows in the typed face", async () => {
  const interior: Unit["interior"] = { y0: 900, step: 4, spans: Array.from({ length: 48 }, (): [number, number] => [100, 600]) };
  const list = { ...unit(340, 996, "• Pads ×4\n• Clip (small)\n• Electrode", interior), kind: "sign", chat: true, voice: "typed" as const };
  const chat = { ...unit(340, 996, "Fuze: hello\nHibana: no way", interior), kind: "chat", chat: true, voice: "typed" as const };
  for (const [u, count] of [[list, 3], [chat, 2]] as const) {
    const layer = hook.newLayer({ ...img }, [u]);
    await hook.show(layer, ok(0));
    const blocks = layer.querySelectorAll(".tl-text");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.textContent.split("\n")).toHaveLength(count);
    expect(blocks[0]!.className).toContain("tl-chat");
    expect(String(blocks[0]!.style["--ff"]).split(",")[0]).toBe("TLCP");
    expect(blocks[0]!.className).not.toContain("tl-caps");
  }
});

test("a unit that reaches past the image's edge (read with the neighbour's rows) is lettered where it is, not squeezed inside", () => {
  const caption: Unit = { box: { x1: 200, y1: 1150, x2: 600, y2: 1330 }, area: { x1: 200, y1: 1150, x2: 600, y2: 1330 }, bg: [255, 255, 255], fg: [0, 0, 0], en: "Meanwhile, far away", src: "一方その頃", kind: "narration", chat: false, glyphH: 30, patch: "data:image/png;base64,AA" };
  const layer = hook.newLayer({ ...img }, [caption]);
  return hook.show(layer, [[0, caption.patch]]).then(() => {
    const text = layer.querySelector(".tl-text")!;
    expect(parseFloat(text.style.top as string)).toBeCloseTo((1240 / H) * 100, 0); // the middle of the caption, past the edge
  });
});
