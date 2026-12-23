import { beforeAll, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import type { Unit } from "../src/pipeline";

// The content script as built, over a small fake DOM, driven through its own `tick`/`sync`: what a page does when its image
// nodes leave and return, and when the reader moves on to another series without a reload. (layer-join.test.ts runs the overlay code in the same way.)
class El {
  localName: string; className = ""; textContent = ""; hidden = false; title = ""; parent?: El; children: El[] = [];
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
  getContext() { return { font: "", measureText(s: string) { return { width: s.length * 50 }; } }; }
  toDataURL() { return ""; }
}
type Hook = { tick(): void; sync(): void; renames: [string, string][]; respell(units: Unit[]): boolean; glossary: { panel: El } };
let hook: Hook, early: (m: { type: "early"; ask: string; unit?: Unit }) => void;
const sent: { type: string; src?: string; ask?: string; again?: true }[] = [], held: PromiseWithResolvers<void>[] = [], created: El[] = [];
const world = { page: "https://reader.test/g/1/5", images: [] as Img[], holdReplies: false, fails: false, units: undefined as Unit[] | undefined, patchGate: undefined as Promise<void> | undefined, decodeGate: undefined as Promise<void> | undefined };
const leftovers = new El("body"), oldLayer = new El("div"); // what a dead script of the version before an update left in the page
oldLayer.className = "tl-layer"; leftovers.append(oldLayer);
type Img = ReturnType<typeof image>;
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
      b.onLoad({ filter: /\/content\.ts$/ }, async () => ({ loader: "ts", contents: `${await Bun.file(file).text()}\n;globalThis.__content = { tick, sync, renames, respell, glossary };` }));
    } }],
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const nothing = () => {};
  class Observer { observe() {} unobserve() {} }
  class Picture { src = ""; decode() { return world.decodeGate ?? Promise.resolve(); } }
  // Firefox content scripts see the page's URL through Xrays: searchParams.keys() there returns an iterator that is not iterable (spreading it throws).
  class XrayURL extends URL { constructor(url: string | URL, base?: string | URL) { super(url, base); const sp = this.searchParams, keys = sp.keys.bind(sp); Object.defineProperty(sp, "keys", { value: () => { const it = keys(); return { next: () => it.next() }; } }); } }
  const sandbox: Record<string, unknown> = {
    console, Promise, URL: XrayURL, setTimeout, clearTimeout, setInterval: () => 0, fetch: async () => { throw new Error("no network"); },
    Image: Picture, FontFace: class { load() { return Promise.reject(new Error("no fonts")); } }, ResizeObserver: Observer, MutationObserver: Observer,
    get location() { return { href: world.page }; }, sessionStorage: { getItem: () => null, setItem: nothing, removeItem: nothing }, innerHeight: 800, addEventListener: nothing,
    document: { createElement: (tag: string) => { const e = new El(tag); created.push(e); return e; }, createElementNS: (_ns: string, tag: string) => new El(tag), addEventListener: nothing, hidden: false, fonts: { add: nothing }, documentElement: { clientWidth: 800, append: nothing }, querySelectorAll: (sel: string) => sel.startsWith("img") ? world.images.filter((i) => i.isConnected) : leftovers.querySelectorAll(sel.slice(0, sel.indexOf("["))), images: [] },
    browser: {
      runtime: { getURL: (p: string) => p, onMessage: { addListener: (fn: typeof early) => { early = fn; } }, sendMessage: async (m: { type: string; src?: string }) => {
        sent.push(m);
        if (m.type === "patches") { await world.patchGate; return { patches: Object.fromEntries((world.units ?? []).flatMap((u, i) => u.pending ? [[i, "data:image/png;base64,AA"]] : [])) }; }
        if (m.type !== "translate") return {};
        if (world.holdReplies) { const gate = Promise.withResolvers<void>(); held.push(gate); await gate.promise; }
        return world.fails ? { error: "no usable reply" } : { units: structuredClone(world.units ?? [unit]), key: "tl:k" };
      } },
      storage: { local: { get: async (keys: string | string[]) => Object.fromEntries([keys].flat().map((k) => [k, k.startsWith("site:") || k === "editGlossary" ? true : undefined])), set: async () => {} }, onChanged: { addListener: nothing } },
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
  expect(sent.some((m) => m.type === "abandon" && m.src === running.src)).toBe(true);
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
