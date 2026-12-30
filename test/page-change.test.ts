import { beforeAll, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import type { Unit } from "../src/pipeline";

// The content script as built, over a small fake DOM, driven through its own `tick`/`sync`: what a page does when its image
// nodes leave and return, and when the reader moves on to another series without a reload. (layer-join.test.ts runs the overlay code in the same way.)
class El {
  localName: string; className = ""; textContent = ""; hidden = false; title = ""; parent?: El; children: El[] = []; width = 0; height = 0;
  draws: unknown[][] = [];
  style: Record<string, unknown> & { setProperty(k: string, v: string): void } = { setProperty(k: string, v: string) { this[k] = v; } };
  dataset: Record<string, string> = {};
  classList = { toggle() {}, add() {}, remove() {} };
  constructor(tag: string) { this.localName = tag; }
  append(...nodes: (El | string)[]) { for (const n of nodes) { if (typeof n === "string") continue; n.remove(); n.parent = this; this.children.push(n); } }
  insertBefore(n: El, ref: El | null) { n.remove(); n.parent = this; this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, n); }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = undefined; } }
  withClass(c: string) { return this.className.split(" ").includes(c); }
  querySelectorAll(sel: string) { return this.children.filter((c) => c.withClass(sel.slice(1))); }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  setAttribute() {}
  addEventListener() {}
  replaceChildren() { this.children = []; }
  get isConnected() { return !!this.parent; }
  after(n: El) { this.parent?.append(n); }
  cloneNode(): El { const copy = Object.assign(new El(this.localName), { className: this.className, textContent: this.textContent }); Object.assign(copy.style, this.style); copy.append(...this.children.map((c) => c.cloneNode())); return copy; }
  get childElementCount() { return this.children.length; }
  closest() { return null; }
  getContext() { return { font: "", measureText(s: string) { return { width: s.length * 50 }; }, clearRect: () => { this.draws = []; }, drawImage: (...args: unknown[]) => { this.draws.push(args); } }; }
  toDataURL() {
    const from = this.draws.map((args) => args[0] instanceof El ? args[0].draws.length : "x").join(".");
    return this.localName === "canvas" && this.draws.length ? `data:image/png;base64,${this.width}x${this.height}:${this.draws.length}${from ? `:${from}` : ""}` : "";
  }
  toBlob(cb: (b: { arrayBuffer(): Promise<ArrayBuffer> } | null) => void) { cb({ arrayBuffer: async () => new Uint8Array([this.width & 255, this.height & 255, this.draws.length]).buffer }); }
}
type Hook = { work(img: object, again?: boolean): Promise<void>; tick(): void; sync(): void; renames: [string, string][]; respell(units: Unit[]): boolean; glossary: { panel: El }; layOut(units: Unit[], W: number, H: number, font: string): { tilt: number; q: number }[]; srcOf(el: object): string; canvasRows(el: object, side: "above" | "below"): string | undefined; neighbour(img: object, side: "above" | "below"): { el: object; src: string; rows?: string } | undefined };
let hook: Hook, early: (m: { type: "early"; ask: string; unit?: Unit }) => void;
const beside = new El("body"); // what the script puts next to the images
const sent: { type: string; src?: string; ask?: string; again?: true; above?: string; below?: string; aboveRows?: string; belowRows?: string; after?: string[] }[] = [], held: PromiseWithResolvers<void>[] = [], created: El[] = [];
const world = { open: undefined as string[] | undefined, page: "https://reader.test/g/1/5", images: [] as Img[], extra: [] as El[], holdReplies: false, fails: false, units: undefined as Unit[] | undefined, patchGate: undefined as Promise<void> | undefined, decodeGate: undefined as Promise<void> | undefined, now: 0 };
const leftovers = new El("body"), oldLayer = new El("div"); // what a dead script of the version before an update left in the page
oldLayer.className = "tl-layer"; leftovers.append(oldLayer);
type Img = ReturnType<typeof image>;
let changed: (changes: { stretch: { newValue: boolean } }, area: string) => void;
const image = (src: string) => ({
  localName: "img", naturalWidth: 800, naturalHeight: 1200, clientWidth: 800, offsetLeft: 0, offsetTop: 0, offsetWidth: 800, offsetHeight: 1200, complete: true,
  src, currentSrc: src, srcset: "", dataset: {}, parentElement: null, isConnected: true, loading: "", after(_layer: El) {}, addEventListener() {},
  getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 1200 }),
});
const unit: Unit = { box: { x1: 100, y1: 100, x2: 200, y2: 200 }, area: { x1: 50, y1: 50, x2: 250, y2: 250 }, bg: [255, 255, 255], fg: [0, 0, 0], en: "Hello there friend", src: "あああ", kind: "speech", chat: false, glyphH: 30 };

beforeAll(async () => {
  const file = new URL("../src/content.ts", import.meta.url).pathname;
  const built = await Bun.build({
    entrypoints: [file], target: "browser", format: "iife",
    plugins: [{ name: "expose-content", setup(b) {
      b.onLoad({ filter: /\/content\.ts$/ }, async () => ({ loader: "ts", contents: `${await Bun.file(file).text()}\n;globalThis.__content = { work, tick, sync, renames, respell, glossary, layOut, srcOf, canvasRows, neighbour };` }));
    } }],
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const nothing = () => {};
  class Observer { observe() {} unobserve() {} }
  class Picture { _src = ""; naturalWidth = 800; naturalHeight = 1200; onload?: () => void; get src() { return this._src; } set src(v: string) { this._src = v; queueMicrotask(() => this.onload?.()); } decode() { return world.decodeGate ?? Promise.resolve(); } }
  // Firefox content scripts see the page's URL through Xrays: searchParams.keys() there returns an iterator that is not iterable (spreading it throws).
  class XrayURL extends URL { constructor(url: string | URL, base?: string | URL) { super(url, base); const sp = this.searchParams, keys = sp.keys.bind(sp); Object.defineProperty(sp, "keys", { value: () => { const it = keys(); return { next: () => it.next() }; } }); } }
  const sandbox: Record<string, unknown> = {
    console, crypto, performance: { now: () => world.now }, Promise, URL: XrayURL, setTimeout, clearTimeout, setInterval: () => 0, fetch: async () => { throw new Error("no network"); },
    Image: Picture, FontFace: class { load() { return Promise.reject(new Error("no fonts")); } }, ResizeObserver: Observer, MutationObserver: Observer,
    get location() { return { href: world.page }; }, sessionStorage: { getItem: () => null, setItem: nothing, removeItem: nothing }, innerHeight: 800, addEventListener: nothing,
    document: { createElement: (tag: string) => { const e = new El(tag); created.push(e); return e; }, createElementNS: (_ns: string, tag: string) => new El(tag), addEventListener: nothing, hidden: false, fonts: { add: nothing }, documentElement: { clientWidth: 800, append: nothing }, querySelectorAll: (sel: string) => sel.includes("background-image") ? [...world.images, ...world.extra].filter((e) => e.isConnected) : sel.startsWith("img") ? world.images.filter((i) => i.isConnected) : leftovers.querySelectorAll(sel.slice(0, sel.indexOf("["))), get images() { return world.images.filter((i) => i.isConnected); } },
    browser: {
      runtime: { getURL: (p: string) => p, onMessage: { addListener: (fn: typeof early) => { early = fn; } }, sendMessage: async (m: { type: string; src?: string }) => {
        sent.push(m);
        if (m.type === "patches") { await world.patchGate; return { patches: Object.fromEntries((world.units ?? []).flatMap((u, i) => u.pending ? [[i, "data:image/png;base64,AA"]] : [])) }; }
        if (m.type !== "translate") return {};
        if (world.holdReplies) { const gate = Promise.withResolvers<void>(); held.push(gate); await gate.promise; }
        return world.fails ? { error: "no usable reply" } : { units: structuredClone(world.units ?? [unit]), key: "tl:k", ...(world.open && { open: world.open }) };
      } },
      storage: { local: { get: async (keys: string | string[]) => Object.fromEntries([keys].flat().map((k) => [k, k.startsWith("site:") || k === "editGlossary" ? true : undefined])), set: async () => {} }, onChanged: { addListener: (fn: typeof changed) => { changed = fn; } } },
    },
  };
  sandbox.globalThis = sandbox.self = sandbox;
  runInNewContext(await built.outputs[0]!.text(), sandbox);
  hook = sandbox.__content as Hook;
});

async function flush(times = 10) {
  for (let i = 0; i < times; i++) { const next = Promise.withResolvers<void>(); setImmediate(next.resolve); await next.promise; }
}
const translations = (src: string) => sent.filter((m) => m.type === "translate" && m.src === src).length;

test("the overlay a previous version left in an open page is taken down", () => {
  expect(leftovers.children).toEqual([]);
});

test("an image that leaves the page and is put back with the same source is translated again, whether its translation was done or still running", async () => {
  const done = image("https://img.test/done.jpg"), running = image("https://img.test/running.jpg");
  world.images = [done];
  hook.tick();
  await flush();
  expect(translations(done.src)).toBe(1);
  done.isConnected = false; // the reader's re-render drops the node ...
  hook.sync();
  done.isConnected = true; // ... and puts the same node back
  hook.tick();
  await flush();
  expect(translations(done.src)).toBe(2);

  world.holdReplies = true;
  world.images = [running];
  hook.tick();
  await flush();
  expect(translations(running.src)).toBe(1); // its reply is still awaited
  running.isConnected = false;
  hook.sync();
  expect(sent.findLast((m) => m.type === "abandon")!.ask).toBe(sent.findLast((m) => m.type === "translate" && m.src === running.src)!.ask);
  running.isConnected = true;
  hook.tick();
  await flush();
  expect(translations(running.src)).toBe(2);
  world.holdReplies = false;
  for (const gate of held.splice(0)) gate.resolve();
  await flush();
});

test("spelling fixes and the glossary panel belong to the series on screen: kept across pages of it, dropped when the page moves to another", async () => {
  world.images = [];
  world.page = "https://reader.test/g/1/5";
  hook.tick();
  hook.renames.push(["Vegunaria", "Vignaria"]);
  hook.glossary.panel.hidden = false;
  const english = () => { const u = structuredClone(unit); u.en = "Vegunaria"; hook.respell([u]); return u.en; };
  expect(english()).toBe("Vignaria");
  world.page = "https://reader.test/g/1/6"; // the next page of the same series
  hook.tick();
  expect(english()).toBe("Vignaria");
  expect(hook.glossary.panel.hidden).toBe(false);
  world.page = "https://reader.test/g/2/1"; // another series, no reload
  hook.tick();
  expect(english()).toBe("Vegunaria");
  expect(hook.renames).toHaveLength(0);
  expect(hook.glossary.panel.hidden).toBe(true); // the rows it shows are the old series' and a save would be refused
});

test("a lazy image that names its page only in data-src is lettered once the reader gives it its source", async () => {
  const src = "https://img.test/datasrc.jpg", loaded: (() => void)[] = [], img = Object.assign(image(""), { naturalWidth: 0, dataset: { src }, addEventListener: (type: string, f: () => void) => { if (type === "load") loaded.push(f); } });
  world.page = "https://reader.test/g/8/1"; world.images = [img];
  const before = created.filter((e) => e.withClass("tl-layer")).length, layers = () => created.filter((e) => e.withClass("tl-layer")).length - before;
  hook.tick(); hook.tick();
  await flush(50);
  expect([translations(src), layers()]).toEqual([1, 0]); // translated ahead, and waiting for the image
  img.src = img.currentSrc = src; img.naturalWidth = 800;
  for (const f of loaded) f();
  await flush(50);
  expect([translations(src), layers()]).toEqual([1, 1]);
});
test("text over art follows when it is erased; the bubbles on plain ground do not wait for it", async () => {
  const gate = Promise.withResolvers<void>();
  world.units = [{ ...unit, patch: "data:image/png;base64,AA" }, { ...unit, box: { x1: 300, y1: 600, x2: 400, y2: 700 }, area: { x1: 250, y1: 550, x2: 450, y2: 750 }, pending: true }];
  world.patchGate = gate.promise;
  const lettered = () => created.filter((e) => e.className.split(" ").includes("tl-text") && e.parent).length;
  world.page = "https://reader.test/g/3/1";
  world.images = [image("https://img.test/whole.jpg")];
  hook.tick(); // the new page
  hook.tick();
  await flush(50);
  expect(translations("https://img.test/whole.jpg")).toBe(1);
  expect(lettered()).toBe(1);
  gate.resolve();
  await flush(50);
  expect(lettered()).toBe(2);
  world.units = world.patchGate = undefined;
});
const layers = new Set<El>(), drawn: Unit = { ...unit, patch: "data:image/png;base64,AA" };
const shownLines = () => created.filter((e) => e.withClass("tl-text") && e.parent && layers.has(e.parent)).length;
/** Opens `page` with one image, its overlays counted in `layers`; the `ask` its translation went out with. */
async function openPage(page: string, src: string) {
  layers.clear();
  world.page = page;
  const img = Object.assign(image(src), { after: (layer: El) => { const gone = layer.remove.bind(layer); layers.add(layer); layer.remove = () => { layers.delete(layer); gone(); }; } });
  world.images = [img];
  hook.tick(); hook.tick();
  await flush(20);
  return { img, ask: sent.findLast((m) => m.type === "translate" && m.src === src)!.ask! };
}
test("a balloon whose English comes before the page's reply is shown at once, and the page takes its place without a gap; balloons of a failed attempt or reply come down", async () => {
  world.holdReplies = true;
  world.units = [drawn, { ...drawn, box: { x1: 300, y1: 600, x2: 400, y2: 700 }, area: { x1: 250, y1: 550, x2: 450, y2: 750 } }];
  const { ask } = await openPage("https://reader.test/g/4/1", "https://img.test/early.jpg");
  early({ type: "early", ask: "another page's", unit: drawn });
  await flush(20);
  expect(shownLines()).toBe(0);
  early({ type: "early", ask, unit: drawn });
  await flush(20);
  expect([shownLines(), layers.size]).toEqual([1, 1]);
  early({ type: "early", ask }); // that attempt failed
  await flush(20);
  expect([shownLines(), layers.size]).toEqual([0, 0]);
  const slow = Promise.withResolvers<void>();
  world.decodeGate = slow.promise;
  early({ type: "early", ask, unit: drawn });
  await flush(20);
  early({ type: "early", ask }); // taken back while its patch still decodes
  world.decodeGate = undefined;
  slow.resolve();
  await flush(20);
  expect([shownLines(), layers.size]).toEqual([0, 0]);
  early({ type: "early", ask, unit: drawn });
  await flush(20);
  held.pop()!.resolve();
  let least = Infinity;
  for (let i = 0; i < 50; i++) { await flush(1); least = Math.min(least, shownLines()); }
  expect(least).toBeGreaterThan(0);
  expect([shownLines(), layers.size]).toEqual([2, 1]);
  early({ type: "early", ask, unit: drawn }); // too late: the page is whole
  await flush(20);
  expect([shownLines(), layers.size]).toEqual([2, 1]);
  world.fails = true;
  const failed = await openPage("https://reader.test/g/4/2", "https://img.test/early2.jpg");
  early({ type: "early", ask: failed.ask, unit: drawn });
  await flush(20);
  expect(shownLines()).toBe(1);
  held.pop()!.resolve();
  await flush(50);
  expect(layers.size).toBe(0);
  world.units = undefined; world.holdReplies = world.fails = false;
});
test("the early balloons go with their page when the reader turns it while the reply's patches still decode", async () => {
  world.holdReplies = true;
  const { img, ask } = await openPage("https://reader.test/g/5/1", "https://img.test/turned.jpg"), gate = Promise.withResolvers<void>();
  early({ type: "early", ask, unit: drawn });
  await flush(20);
  world.units = [drawn]; world.decodeGate = gate.promise;
  held.pop()!.resolve();
  await flush(20);
  expect([shownLines(), layers.size]).toEqual([1, 1]);
  img.src = img.currentSrc = "https://img.test/turned2.jpg"; // the same element shows the next page
  hook.sync();
  expect(layers.size).toBe(0);
  world.decodeGate = undefined;
  gate.resolve();
  await flush(50);
  expect(shownLines()).toBe(0); // the reply was for the page before
  held.pop()?.resolve();
  await flush(50);
  world.units = undefined; world.holdReplies = false;
});

// A long list is one address with all its pages in the document; a reader may open it in the middle.
test("a long list asks for nothing above the screen until it is there, and names the pages after each one, also those the viewer has since dropped", async () => {
  let at = 5;
  const src = (n: number) => `https://img.test/long/${n}.jpg`;
  const list = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => Object.assign(image(src(n)), { getBoundingClientRect: () => ({ left: 0, top: (n - at) * 1300, right: 800, bottom: (n - at) * 1300 + 1200 }) }));
  const asked = () => sent.filter((m) => m.type === "translate" && m.src!.includes("/long/"));
  const settle = async () => { for (let i = 0; i < 4; i++) { hook.tick(); await flush(20); } };
  world.page = "https://reader.test/g/20/1";
  world.images = list;
  await settle();
  expect(asked().map((m) => m.src)).toContain(src(6)); // the pages below are translated ahead
  expect([1, 2, 3, 4].map((n) => translations(src(n)))).toEqual([0, 0, 0, 0]);
  at = 4;
  await settle();
  expect(asked().find((m) => m.src === src(4))!.after).toEqual([5, 6, 7, 8, 9].map(src));
  for (const img of list.slice(5)) img.isConnected = false; // the viewer drops the pages far below
  at = 3;
  await settle();
  expect(asked().find((m) => m.src === src(3))!.after).toEqual([4, 5, 6, 7, 8, 9].map(src));
});

test("a reader that shows one page at a time on one address names no pages after it, forward or back", async () => {
  const img = image("https://img.test/single/1.jpg");
  world.page = "https://reader.test/g/21/1";
  world.images = [img];
  for (const n of [1, 2, 1]) {
    img.src = img.currentSrc = `https://img.test/single/${n}.jpg`;
    hook.sync();
    hook.tick();
    await flush(20);
  }
  const asked = sent.filter((m) => m.type === "translate" && m.src!.includes("/single/"));
  expect(asked.length).toBeGreaterThanOrEqual(2);
  expect(asked.filter((m) => m.after)).toEqual([]);
});

// A strip the site sliced into images: the image shown right above and below a page is sent with it, so a balloon cut by the join is read whole.
const slice = (src: string, top: number, { left = 0, width = 800, height = 1200, complete = true } = {}) => Object.assign(image(src), {
  offsetTop: top, offsetLeft: left, offsetWidth: width, offsetHeight: height, clientWidth: width, complete, getAttribute: () => src, after: (n: El) => beside.append(n),
  getBoundingClientRect: () => ({ left, top, right: left + width, bottom: top + height, width, height }),
});
const sentFor = (src: string) => sent.findLast((m) => m.type === "translate" && m.src === src);
async function read(page: string, images: Img[]) {
  world.page = page;
  world.images = images;
  hook.tick(); // the new page
  for (let i = 0; i < 4; i++) { hook.tick(); await flush(50); }
}

test("turned lettering outside a balloon stays turned, whatever kind the translator calls it", () => {
  const turned = (kind: string) => hook.layOut([{ ...unit, kind, tilt: 0.15 }], 800, 1200, "scanlation")[0]!.tilt;
  expect([turned("narration"), turned("speech"), turned("shout")]).toEqual([0.15, 0.15, 0.15]);
});

test("a canvas or CSS-background page touching an image is a neighbour; a canvas sends only its cropped edge rows", async () => {
  const top = slice("https://img.test/join/top.jpg", 0, { width: 720, height: 1200 });
  const cv = new El("canvas");
  Object.assign(cv, { width: 720, height: 2800, clientWidth: 720, offsetWidth: 720, offsetHeight: 2800,
    getBoundingClientRect: () => ({ left: 0, top: 1200, right: 720, bottom: 4000, width: 720, height: 2800 }) });
  beside.append(cv);
  world.images = [top]; world.extra = [cv];
  hook.neighbour(top, "below"); // first look starts encoding the canvas pixels
  await flush(20);
  const next = hook.neighbour(top, "below");
  expect(next).toMatchObject({ el: cv, src: expect.stringMatching(/^px:720x2800:/) });
  expect(next?.rows).toMatch(/^data:image\/png;base64,/);
  const cropBelow = created.filter((e) => e.localName === "canvas").at(-1)!;
  expect([cropBelow.width, cropBelow.height]).toEqual([720, 360]); // half a page width, never the 2800 px strip
  expect(cropBelow.draws[0]).toEqual([cv, 0, 0, 720, 360, 0, 0, 720, 360]);
  const before = created.length;
  const above = hook.canvasRows(cv, "above");
  expect(above).toMatch(/^data:image\/png;base64,/);
  expect(created.length).toBe(before + 1);
  const cropAbove = created.at(-1)!;
  expect([cropAbove.width, cropAbove.height]).toEqual([720, 360]);
  expect(cropAbove.draws[0]).toEqual([cv, 0, 2440, 720, 360, 0, 0, 720, 360]);
  expect(hook.canvasRows(cv, "above")).toBe(above); // cropped once per side and pixel version
  expect(created.length).toBe(before + 1); // cached, not cropped again
  cv.remove();
  expect(hook.neighbour(top, "below")).toBeUndefined(); // an unmounted canvas is not a neighbour
  beside.append(cv);
  expect(hook.neighbour(top, "below")).toMatchObject({ el: cv, src: expect.stringMatching(/^px:720x2800:/) });
  cv.remove();

  const top2 = slice("https://img.test/join/top2.jpg", 5000, { width: 720, height: 1200 });
  const bg = new El("div");
  bg.style.backgroundImage = 'url("https://img.test/join/bg.png")';
  Object.assign(bg, { clientWidth: 720, offsetWidth: 720, offsetHeight: 1200,
    getBoundingClientRect: () => ({ left: 0, top: 6200, right: 720, bottom: 7400, width: 720, height: 1200 }) });
  beside.append(bg);
  world.images = [top2]; world.extra = [bg];
  hook.neighbour(top2, "below"); // first look starts loading the background image's size
  await flush(20);
  expect(hook.neighbour(top2, "below")).toEqual({ el: bg, src: "https://img.test/join/bg.png" });
  bg.remove();
  world.images = []; world.extra = [];
});

test("a balloon taller than its English needs is lettered narrower, a wide one and a short line keep their width", () => {
  const balloon = (en: string, w: number, h: number): Unit => ({ ...unit, en, box: { x1: 100, y1: 100, x2: 100 + w, y2: 100 + h }, area: { x1: 100, y1: 100, x2: 100 + w, y2: 100 + h }, glyphH: 30, interior: { y0: 100, step: 4, spans: Array.from({ length: h / 4 }, (): [number, number] => [100, 100 + w]) } });
  const q = (u: Unit) => hook.layOut([u], 800, 1200, "scanlation")[0]!.q;
  const tall = balloon("I never said anything like that", 100, 400);
  expect(q(tall)).toBe(1);
  changed({ stretch: { newValue: true } }, "local");
  try {
    expect(q(tall)).toBeLessThan(1);
    expect(q(balloon("I never said anything like that", 600, 200))).toBe(1);
    expect(q(balloon("Huh, what?", 100, 400))).toBe(1);
  } finally {
    changed({ stretch: { newValue: false } }, "local");
  }
  expect(q(tall)).toBe(1);
});

test("only the images that touch a page are sent as its neighbours", async () => {
  const u = (n: string) => `https://img.test/strip/${n}.jpg`;
  await read("https://reader.test/g/4/1", [slice(u("a"), 0), slice(u("b"), 1201), slice(u("spaced"), 2425), slice(u("aside"), 1201, { left: 800 }), slice(u("narrow"), 3625, { width: 700 })]);
  expect(sentFor(u("a"))).toMatchObject({ below: u("b") });
  expect(sentFor(u("a"))!.above).toBeUndefined();
  expect(sentFor(u("b"))).toMatchObject({ above: u("a") });
  expect(sentFor(u("b"))!.below).toBeUndefined(); // 24 px of space
  expect(sentFor(u("spaced"))).toBeDefined();
  expect([sentFor(u("spaced"))!.above, sentFor(u("spaced"))!.below]).toEqual([undefined, undefined]); // and the next one is narrower
});

test("an image off screen waits for the one under it to load, so it is read with it", async () => {
  const u = (n: string) => `https://img.test/lazy/${n}.jpg`, next = slice(u("next"), 2400, { height: 0, complete: false });
  await read("https://reader.test/g/5/1", [slice(u("shown"), 0), slice(u("ahead"), 1200), next]);
  expect(sentFor(u("shown"))).toMatchObject({ below: u("ahead") });
  expect(sentFor(u("ahead"))).toBeUndefined();
  expect(next.loading).toBe("eager");
  world.images[2] = slice(u("next"), 2400);
  hook.tick();
  await flush(50);
  expect(sentFor(u("ahead"))).toMatchObject({ above: u("shown"), below: u("next") });
});

test("a balloon past the join is shown over the neighbour too, until the neighbour shows another image", async () => {
  const below = slice("https://img.test/join/2.jpg", 1201);
  world.units = [{ ...unit, box: { x1: 100, y1: 1150, x2: 300, y2: 1260 }, area: { x1: 100, y1: 1150, x2: 300, y2: 1260 }, patch: "data:image/png;base64,AA" }];
  const copies = () => beside.children.filter((c) => c.style.clipPath);
  await read("https://reader.test/g/6/1", [slice("https://img.test/join/1.jpg", 0), below]);
  // the second image's balloon reaches past its own bottom edge too, but nothing is under it
  expect(copies()).toHaveLength(1);
  expect(copies()[0]!.style).toMatchObject({ top: "1px", left: "0px", clipPath: "inset(100% 0 -1200px 0)" }); // where the first would stand if they met exactly, cut to the second
  expect(copies()[0]!.children.map((c) => c.className)).toEqual(["tl-patch", "tl-text"]);
  below.src = below.currentSrc = "https://img.test/join/other.jpg";
  hook.tick();
  expect(copies()).toHaveLength(0);
  world.units = undefined;
});

const atJoin: Unit = { ...unit, box: { x1: 100, y1: 1150, x2: 300, y2: 1260 }, area: { x1: 100, y1: 1150, x2: 300, y2: 1260 }, patch: "data:image/png;base64,AA" };
const copies = () => beside.children.filter((c) => c.style.clipPath), overlays = () => beside.children.filter((c) => c.withClass("tl-layer") && !c.style.clipPath);

test("a balloon both pages hold is lettered over the join by the upper page alone", async () => {
  // every page is answered alike: a balloon over its lower edge and one over its upper edge, which at the join of the two pages are one balloon
  const over = (x: number) => { const box = { x1: x, y1: -50, x2: x + 200, y2: 60 }; return { ...atJoin, box, area: box }; };
  world.units = [atJoin, over(100)];
  await read("https://reader.test/g/15/1", [slice("https://img.test/both/1.jpg", 0), slice("https://img.test/both/2.jpg", 1201)]);
  expect(copies().map((c) => c.style.clipPath)).toEqual(["inset(100% 0 -1200px 0)"]); // the upper one's, over the lower
  world.units = [atJoin, over(500)]; // two balloons: each page letters its own
  await read("https://reader.test/g/15/2", [slice("https://img.test/two/1.jpg", 0), slice("https://img.test/two/2.jpg", 1201)]);
  expect(copies()).toHaveLength(2);
  const short = { x1: 100, y1: 1100, x2: 300, y2: 1200 }; // the upper page holds only its own part: the lower one letters the balloon over the join
  world.units = [{ ...atJoin, box: short, area: short }, { ...over(100), box: { x1: 100, y1: -110, x2: 300, y2: 60 }, area: { x1: 100, y1: -110, x2: 300, y2: 60 } }];
  await read("https://reader.test/g/15/3", [slice("https://img.test/part/1.jpg", 0), slice("https://img.test/part/2.jpg", 1201)]);
  expect(copies().map((c) => c.style.clipPath)).toEqual(["inset(-1200px 0 100% 0)"]);
  world.units = undefined;
});

test("the lower page letters the balloon over the join itself while the upper one is hidden behind a replacement not translated yet", async () => {
  const box = { x1: 100, y1: -50, x2: 300, y2: 60 }, upper = slice("https://img.test/swap/1.jpg", 0), lower = slice("https://img.test/swap/2.jpg", 1201);
  world.units = [atJoin, { ...atJoin, box, area: box }];
  await read("https://reader.test/g/16/1", [upper, lower]);
  expect(copies().map((c) => c.style.clipPath)).toEqual(["inset(100% 0 -1200px 0)"]);
  upper.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }); // display: none
  world.images = [upper, slice("https://img.test/swap/1.jpg", 0, { complete: false }), lower];
  hook.tick();
  expect(copies().map((c) => c.style.clipPath)).toEqual(["inset(-1200px 0 100% 0)"]);
  world.units = undefined;
});

test("an erase that arrives for an overlay already taken down leaves no copy on the neighbour", async () => {
  const gate = Promise.withResolvers<void>(), above = slice("https://img.test/late/1.jpg", 0);
  world.units = [{ ...atJoin, patch: undefined, pending: true }];
  world.patchGate = gate.promise;
  await read("https://reader.test/g/7/1", [above, slice("https://img.test/late/2.jpg", 1201)]);
  above.src = above.currentSrc = "https://img.test/late/other.jpg"; // the element shows something else before the inpainting is done,
  above.clientWidth = 100; // and no page at that
  hook.sync();
  gate.resolve();
  await flush(50);
  expect(copies()).toHaveLength(0);
  world.units = world.patchGate = undefined;
});

test("an overlay keeps the neighbour it was made with while the page is translated again", async () => {
  const above = slice("https://img.test/again/1.jpg", 0), below = slice("https://img.test/again/2.jpg", 1201);
  world.units = [atJoin];
  await read("https://reader.test/g/8/1", [above, below]);
  expect(copies()).toHaveLength(1);
  below.isConnected = false; // out of the page for a moment, as readers do around the screen
  world.holdReplies = true;
  void hook.work(above, true);
  below.isConnected = true;
  above.offsetWidth = 799; // a resize: copies are made afresh
  hook.tick();
  expect(copies()).toHaveLength(1);
  world.holdReplies = false;
  for (const g of held.splice(0)) g.resolve();
  await flush(50);
  world.units = undefined;
});

test("a balloon cut by the join stays as drawn while the page below is still to come, and is lettered when none comes", async () => {
  const first = slice("https://img.test/wait/1.jpg", 0), box = (textContent: string, height = 1200) => ({ textContent, classList: { contains: () => false }, querySelectorAll: () => [], nextElementSibling: null, getBoundingClientRect: () => ({ left: 0, top: 1200, right: 800, bottom: 1200 + height, width: 800, height }) });
  const texts = () => overlays().at(-1)!.children.filter((c) => c.className.includes("tl-text")).length;
  world.units = [{ ...atJoin }];
  world.open = ["below"];
  Object.assign(first, { nextElementSibling: box("") }); // the reader's empty box for its next page
  await read("https://reader.test/g/12/1", [first]);
  expect(texts()).toBe(0);
  Object.assign(first, { nextElementSibling: null }); // it is gone: nothing comes
  hook.tick();
  await flush(20);
  expect(texts()).toBeGreaterThan(0);
  for (const [n, below] of [box("Comments (12)"), box("", 90), { ...box(""), localName: "img", complete: true, naturalWidth: 800 }].entries()) { // a page's end, a thin bar, a picture that is there and cannot be joined: no page to wait for
    const last = Object.assign(slice(`https://img.test/wait/${n + 2}.jpg`, 0), { nextElementSibling: below });
    await read(`https://reader.test/g/12/${n + 2}`, [last]);
    expect(texts()).toBeGreaterThan(0);
  }
  // an empty box that never becomes a page holds the balloon 10 s, counted from when the reader sees it
  const low = Object.assign(slice("https://img.test/wait/9.jpg", 0, { height: 700 }), { nextElementSibling: { ...box(""), getBoundingClientRect: () => ({ left: 0, top: 700, right: 800, bottom: 1900, width: 800, height: 1200 }) } });
  await read("https://reader.test/g/12/9", [low]);
  hook.tick();
  world.now += 9_000;
  hook.tick();
  expect(texts()).toBe(0);
  world.now += 2_000;
  hook.tick();
  expect(texts()).toBeGreaterThan(0);
  // the empty box above goes and one below comes: the balloon above is lettered, and what is lettered below stays
  const both = Object.assign(slice("https://img.test/wait/10.jpg", 1200), { previousElementSibling: { ...box(""), previousElementSibling: null, getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200 }) } as object | null, nextElementSibling: null as object | null });
  world.units = [{ ...atJoin, box: { x1: 100, y1: 0, x2: 300, y2: 90 } }, { ...atJoin }]; world.open = ["above", "below"];
  await read("https://reader.test/g/12/10", [both]);
  const one = texts();
  both.previousElementSibling = null;
  both.nextElementSibling = { ...box(""), getBoundingClientRect: () => ({ left: 0, top: 2400, right: 800, bottom: 3600, width: 800, height: 1200 }) };
  hook.tick();
  expect(texts()).toBeGreaterThan(one);
  world.units = undefined; world.open = undefined; world.now = 0;
});

test("neighbours that both change while a joined reading runs are asked for again as they are, not with the one that is gone", async () => {
  const at = (n: string, top: number) => slice(`https://img.test/pair/${n}.jpg`, top), page = at("page", 1200);
  const asked = () => sent.filter((m) => m.type === "translate" && m.src === page.src);
  world.units = [{ ...atJoin }]; world.open = ["above", "below"];
  const a = at("a1", 0), b = at("b1", 2400), show = (el: Img, n: string) => Object.assign(el, { src: `https://img.test/pair/${n}.jpg`, currentSrc: `https://img.test/pair/${n}.jpg` });
  await read("https://reader.test/g/13/1", [a, page, b]);
  expect(asked().at(-1)).toMatchObject({ above: "https://img.test/pair/a1.jpg", below: "https://img.test/pair/b1.jpg" });
  world.holdReplies = true;
  show(a, "a2"); show(b, "b2");
  hook.tick();
  await flush(20);
  show(a, "a3"); // it changes again meanwhile
  world.holdReplies = false;
  for (const g of held.splice(0)) g.resolve();
  await flush(50);
  for (let i = 0; i < 3; i++) { hook.tick(); await flush(20); }
  expect(asked().at(-1)).toMatchObject({ above: "https://img.test/pair/a3.jpg", below: "https://img.test/pair/b2.jpg" });
  const n = asked().length;
  for (let i = 0; i < 3; i++) { hook.tick(); await flush(20); }
  expect(asked()).toHaveLength(n);
  // read alone, then with both; the one above is taken away while that runs: asked again with the one that stays
  const last = at("last", 1200), c = at("c", 0), d = at("d", 2400);
  await read("https://reader.test/g/13/2", [last]);
  world.holdReplies = true; world.images = [c, last, d];
  hook.tick();
  await flush(20);
  show(c, "gone"); world.images = [last, d];
  world.holdReplies = false;
  for (const g of held.splice(0)) g.resolve();
  await flush(50);
  for (let i = 0; i < 3; i++) { hook.tick(); await flush(20); }
  const final = sent.filter((m) => m.type === "translate" && m.src === last.src).at(-1)!;
  expect(final.below).toBe(d.src);
  expect(final.above).toBeUndefined();
  // read with one above; the reader then uses that element for another page elsewhere, and one below comes: it is joined
  const p3 = at("p3", 1200), used = at("e", 0), f = at("f", 2400);
  await read("https://reader.test/g/13/3", [used, p3]);
  show(used, "elsewhere"); Object.assign(used, { getBoundingClientRect: () => ({ left: 0, top: 9000, right: 800, bottom: 10200, width: 800, height: 1200 }) });
  world.images = [p3, f, used];
  for (let i = 0; i < 3; i++) { hook.tick(); await flush(20); }
  expect(sent.filter((m) => m.type === "translate" && m.src === p3.src).at(-1)!.below).toBe(f.src);
  // the one above turns into a picture that cannot be joined, in its place: one below is joined after 10 s, not never
  const p4 = at("p4", 1200), top = at("g", 0), h = at("h", 2400), below = () => sent.filter((m) => m.type === "translate" && m.src === p4.src).at(-1)!.below;
  await read("https://reader.test/g/13/4", [top, p4]);
  show(top, "x"); Object.assign(top, { src: "data:image/gif;base64,x", currentSrc: "data:image/gif;base64,x", naturalWidth: 1 });
  world.images = [p4, h];
  hook.tick(); await flush(20);
  expect(below()).toBeUndefined();
  world.now += 11_000;
  for (let i = 0; i < 3; i++) { hook.tick(); await flush(20); }
  expect(below()).toBe(h.src);
  world.now = 0;
  world.images = []; world.units = undefined; world.open = undefined;
});

test("a canvas cleared and drawn again with the same picture gets its lettering back", async () => {
  const cv = new El("canvas");
  Object.assign(cv, { width: 720, height: 1100, clientWidth: 720, offsetWidth: 720, offsetHeight: 1100, getBoundingClientRect: () => ({ left: 0, top: 0, right: 720, bottom: 1100, width: 720, height: 1100 }) });
  beside.append(cv);
  world.extra = [cv]; world.units = [{ ...unit }];
  cv.draws.push(["page"]);
  const settle = async () => { for (let i = 0; i < 4; i++) { world.now += 400; hook.tick(); await flush(20); } };
  await read("https://reader.test/g/14/1", []);
  await settle();
  expect(overlays()).toHaveLength(1);
  cv.width = 0; // cleared: nothing on it
  await settle();
  expect(overlays()).toHaveLength(0);
  cv.width = 720;
  await settle();
  expect(overlays()).toHaveLength(1);
  cv.remove();
  world.extra = []; world.units = undefined; world.now = 0;
});

test("a neighbour that shows up later has a page with something at that edge read again with it, once, the old lettering up meanwhile", async () => {
  const first = slice("https://img.test/later/1.jpg", 0), next = slice("https://img.test/later/2.jpg", 1201, { height: 0, complete: false });
  const asked = () => sent.filter((m) => m.type === "translate" && m.src === first.src);
  world.units = [{ ...atJoin }];
  world.open = ["below"];
  await read("https://reader.test/g/9/1", [first]);
  expect(asked()).toHaveLength(1);
  const old = overlays()[0]!;
  world.holdReplies = true;
  world.images = [first, slice(next.src, 1201)];
  hook.tick();
  await flush(20);
  expect(asked().at(-1)).toMatchObject({ below: next.src });
  expect(asked().at(-1)).not.toHaveProperty("again");
  expect(old.parent).toBe(beside); // still up
  world.holdReplies = false;
  for (const g of held.splice(0)) g.resolve();
  await flush(50);
  for (let i = 0; i < 3; i++) { hook.tick(); await flush(20); }
  expect(old.parent).toBeUndefined();
  expect(asked()).toHaveLength(2);
  expect(copies()).toHaveLength(1);
  // nothing at the edge: the neighbour changes nothing
  world.open = undefined;
  const alone = slice("https://img.test/later/3.jpg", 0);
  await read("https://reader.test/g/9/2", [alone]);
  world.images = [alone, slice("https://img.test/later/4.jpg", 1201)];
  hook.tick();
  await flush(20);
  expect(translations(alone.src)).toBe(1);
  world.units = undefined;
});

test("a page read again with its late neighbour keeps the old lettering when the new one lost an erase, or when the neighbour is another image by then, which is tried in its turn", async () => {
  const run = async (n: number, during: (next: Img) => void, units: Unit[]) => {
    const first = slice(`https://img.test/kept${n}/1.jpg`, 0), next = slice(`https://img.test/kept${n}/2.jpg`, 1201);
    world.units = [{ ...atJoin }]; world.open = ["below"];
    await read(`https://reader.test/g/1${n}/1`, [first]);
    const old = overlays().at(-1)!;
    world.holdReplies = true; world.images = [first, next];
    hook.tick(); await flush(20);
    world.units = units; world.holdReplies = false;
    during(next);
    for (const g of held.splice(0)) g.resolve();
    await flush(50);
    return { up: old.parent === beside, asked: () => sent.filter((m) => m.type === "translate" && m.src === first.src).map((m) => m.below) };
  };
  const lost = await run(1, () => {}, [{ ...atJoin, patch: undefined }]);
  expect(lost.up).toBe(true);
  const other = "https://img.test/kept2/other.jpg", swapped = await run(2, (next) => { next.src = next.currentSrc = other; }, [{ ...atJoin }]);
  expect(swapped.up).toBe(false); // by now read again with the image that took its place
  for (let i = 0; i < 3; i++) { hook.tick(); await flush(50); }
  expect(swapped.asked()).toEqual([undefined, "https://img.test/kept2/2.jpg", other]);
  world.units = undefined; world.open = undefined;
});

test("a canvas repaint within the 400 ms id recheck is hashed again before its first edge crop", async () => {
  const top = slice("https://img.test/rehash/top.jpg", 0, { width: 720, height: 1200 });
  const cv = new El("canvas");
  Object.assign(cv, { width: 720, height: 2800, clientWidth: 720, offsetWidth: 720, offsetHeight: 2800,
    getBoundingClientRect: () => ({ left: 0, top: 1200, right: 720, bottom: 4000, width: 720, height: 2800 }) });
  beside.append(cv);
  world.page = "https://reader.test/g/22/1";
  world.images = [top]; world.extra = [cv];
  hook.neighbour(top, "below"); // starts encoding the old pixels
  await flush(20);
  const old = hook.srcOf(cv);
  expect(old).toMatch(/^px:720x2800:/);
  const crops = () => created.filter((e) => e.localName === "canvas").length;
  const before = crops();
  cv.draws.push(["repaint"]); // repaint while performance.now() is still inside the old id's recheck window
  expect(hook.neighbour(top, "below")).toBeUndefined(); // no crop bound to the old id from the new pixels
  expect(crops()).toBe(before);
  await flush(20);
  const next = hook.neighbour(top, "below");
  expect(next).toMatchObject({ el: cv, src: expect.stringMatching(/^px:720x2800:/) });
  expect(next!.src).not.toBe(old);
  expect(crops()).toBe(before + 1); // cropped once, for the hashed new pixels
  cv.remove();
  world.images = []; world.extra = [];
});

test("a completed join with a canvas is read again when it repaints, once per pixel version", async () => {
  const top = slice("https://img.test/repaint/top.jpg", 0, { width: 720, height: 1200 });
  const cv = new El("canvas");
  Object.assign(cv, { width: 720, height: 2800, clientWidth: 720, offsetWidth: 720, offsetHeight: 2800,
    getBoundingClientRect: () => ({ left: 0, top: 1200, right: 720, bottom: 4000, width: 720, height: 2800 }) });
  beside.append(cv);
  world.extra = [cv]; world.units = [{ ...atJoin }]; world.open = ["below"];
  await read("https://reader.test/g/23/1", [top]);
  const asked = () => sent.filter((m) => m.type === "translate" && m.src === top.src);
  const old = asked().at(-1)!;
  expect(old).toMatchObject({ below: expect.stringMatching(/^px:720x2800:/), belowRows: expect.stringMatching(/^data:image\/png;base64,/) });
  expect(asked()).toHaveLength(2); // alone, then joined with the canvas
  cv.draws.push(["repaint"]);
  world.now += 400;
  for (let i = 0; i < 3; i++) { hook.tick(); await flush(20); }
  expect(asked()).toHaveLength(3); // once for the new pixel version
  const joined = asked().at(-1)!;
  expect(joined.below).not.toBe(old.below);
  expect(joined.belowRows).not.toBe(old.belowRows);
  for (let i = 0; i < 3; i++) { hook.tick(); await flush(20); }
  expect(asked()).toHaveLength(3); // same pixels and open side: no loop
  cv.remove();
  world.images = []; world.extra = []; world.units = undefined; world.open = undefined; world.now = 0;
});
