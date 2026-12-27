import { expect, test } from "bun:test";
import { hiddenAhead, newOwner, nextReader, pagesAhead, pagesLabel, pagesReached, readerImage, readingDirection, readingOrder, sourceKind, type Box, type Page } from "../src/reader";
import { queue } from "../src/queue";

const doc = (links: string[], images = ["https://images.example/2.png"]) => ({
  querySelectorAll(selector: string) {
    return (selector.startsWith("img") ? images : links).map((value) => ({ getAttribute: (key: string) => key === "href" || key === "src" ? value : null }));
  },
}) as unknown as Document;

test("explicit reader links stay in the same gallery/chapter and reject ambiguous/index pages", () => {
  const page = "https://reader.example/g/678954/1/";
  expect(nextReader(doc(["../2/", "../2/#bottom"]), page)).toBe("https://reader.example/g/678954/2/");
  for (const link of ["https://other.example/g/678954/2/", "/g/678955/2/", "/g/678954/", "javascript:alert(1)", "#same"]) expect(nextReader(doc([link]), page)).toBeUndefined();
  expect(nextReader(doc(["../2/", "../3/"]), page)).toBeUndefined();
  expect(nextReader(doc(["../2/"], []), page)).toBeUndefined();
  expect(nextReader(doc(["/work/chapter-2/1"]), "https://reader.example/work/chapter-1/1")).toBeUndefined();
  expect(nextReader(doc(["?chapter=2&page=2"]), "https://reader.example/read?chapter=1&page=1")).toBeUndefined();
  expect(nextReader(doc(["/work/2"]), "https://reader.example/work/1")).toBeUndefined(); // ambiguous numeric chapters
  expect(nextReader(doc(["?chapter=1&page=2"]), "https://reader.example/read?chapter=1&page=1")).toBe("https://reader.example/read?chapter=1&page=2");
  expect(nextReader(doc(["?chapter=1&page=2&p=2"]), "https://reader.example/read?chapter=1&page=1&p=1")).toBe("https://reader.example/read?chapter=1&page=2&p=2");
  expect(readerImage(doc([], ["../page.png"]), page)).toBe("https://reader.example/g/678954/page.png");
  expect(readerImage(doc([], ["a.png", "cover.png"]), page)).toBeUndefined();
  expect(readerImage(doc([], ["data:image/png;base64,AAAA"]), page)).toBeUndefined();
});

test("queued foreground and promoted navigation win over speculative local analyses; stale work never starts", async () => {
  const run = queue(1), first = Promise.withResolvers<void>(), events: string[] = [];
  const active = run(async () => { events.push("active"); await first.promise; });
  let promoted = false;
  const ahead = run(async () => { events.push("ahead"); }, () => true);
  const stale = run(async () => { events.push("stale"); }, () => true, () => true).catch((e: Error) => e.message);
  const navigation = run(async () => { events.push("navigation"); }, () => !promoted);
  const foreground = run(async () => { events.push("visible"); });
  promoted = true;
  first.resolve();
  await Promise.all([active, ahead, navigation, foreground]);
  expect(await stale).toBe("Prefetch cancelled");
  expect(events).toEqual(["active", "navigation", "visible", "ahead"]);
});

test("local analysis overlaps earlier provider waits but provider concurrency stays bounded", async () => {
  const images = queue(4), analyses = queue(1), release = Promise.withResolvers<void>();
  let active = 0, peak = 0, local = 0, localPeak = 0;
  const reached = Promise.withResolvers<void>(), order: number[] = [];
  const jobs = Array.from({ length: 7 }, (_, i) => images(async () => {
    peak = Math.max(peak, ++active);
    await analyses(async () => { localPeak = Math.max(localPeak, ++local); order.push(i); local--; });
    if (order.length === 4) reached.resolve();
    await release.promise;
    active--;
  }, () => i !== 0));
  await reached.promise;
  expect(order).toEqual([0, 1, 2, 3]); // four analyses finish while all four providers still wait
  expect(peak).toBe(4);
  expect(localPeak).toBe(1);
  release.resolve();
  await Promise.all(jobs);
  expect(order).toHaveLength(7);
});

// A fake <img> carrying only what hiddenAhead reads. `box` is the parent (same object = same parent); `wrap` makes sibling wrappers.
type Fake = { parentElement: Fake | null; localName: string; className: string; clientWidth: number; clientHeight: number; complete: boolean; currentSrc: string; src: string; naturalWidth: number; naturalHeight: number; closest(sel: string): unknown };
const el = (over: Partial<Fake> = {}, parent: Fake | null = null): Fake => ({ parentElement: parent, localName: "div", className: "", clientWidth: 0, clientHeight: 0, complete: true, currentSrc: "", src: "", naturalWidth: 0, naturalHeight: 0, closest: () => null, ...over });
const page = (box: Fake, n: number, over: Partial<Fake> = {}) => el({ localName: "img", src: `https://cdn.example/${n}.png`, currentSrc: `https://cdn.example/${n}.png`, naturalWidth: 1200, naturalHeight: 1700, ...over }, box);
const shownOf = (box: Fake) => page(box, 1, { clientWidth: 900, clientHeight: 1200 });
const urls = (shown: Fake, all: Fake[], limit?: number) => hiddenAhead(shown as unknown as HTMLImageElement, all as unknown as HTMLImageElement[], limit).map((i) => i.src.split("/").pop());

test("a reader's loaded but hidden pages after the shown one are its look-ahead, three at most, in document order", () => {
  const box = el(), shown = shownOf(box), rest = [2, 3, 4, 5, 6].map((n) => page(box, n));
  expect(urls(shown, [shown, ...rest])).toEqual(["2.png", "3.png", "4.png"]);
  expect(urls(shown, [shown, ...rest], 2)).toEqual(["2.png", "3.png"]);
  const later = shownOf(box); // flipped on to page 5: earlier pages are hidden again but only later ones count
  expect(urls(later, [...rest.slice(0, 3), later, rest[3]!, rest[4]!])).toEqual(["5.png", "6.png"]);
  expect(urls(rest[4]!, [shown, ...rest])).toEqual([]);
});

test("hidden images that are not the reader's pages are not look-ahead", () => {
  const box = el(), shown = shownOf(box), good = [2, 3].map((n) => page(box, n));
  const run = (bad: Fake[], keep = good) => urls(shown, [shown, ...bad, ...keep]);
  expect(run([])).toEqual(["2.png", "3.png"]);
  // a lone hidden image (lightbox, ad, preload) is no page list
  expect(urls(shown, [shown, page(box, 2)])).toEqual([]);
  // too small, a landscape banner, far from the shown size, a source nothing can read (not http(s), blob: or data:), or already rendered (a still-loading image ends the list: see the order test below)
  for (const bad of [{ naturalWidth: 300, naturalHeight: 450 }, { naturalWidth: 1200, naturalHeight: 300 }, { naturalWidth: 3000, naturalHeight: 4200 }, { naturalWidth: 400, naturalHeight: 560 }, { src: "file:///c/1.png", currentSrc: "file:///c/1.png" }, { clientWidth: 100, clientHeight: 140 }]) {
    expect(urls(shown, [shown, page(box, 8, bad), page(box, 9, bad)])).toEqual([]);
    expect(run([page(box, 8, bad)])).toEqual(["2.png", "3.png"]);
  }
  // linked slides (carousels, cover grids)
  const linked = [4, 5].map((n) => page(box, n, { closest: () => ({}) }));
  expect(run(linked)).toEqual(["2.png", "3.png"]);
  expect(urls(shown, [shown, ...linked])).toEqual([]);
});

test("a reader that decodes its pages itself (blob: or data: images, as on MangaDex) has look-ahead too", () => {
  const root = el(), wrap = () => el({ className: "md--page" }, root), blob = (n: number, over: Partial<Fake> = {}) => page(wrap(), n, { src: `blob:https://reader.example/${n}`, currentSrc: `blob:https://reader.example/${n}`, ...over });
  const shown = blob(1, { clientWidth: 900, clientHeight: 1200 }), rest = [2, 3, 4].map((n) => blob(n));
  expect(urls(shown, [shown, ...rest])).toEqual(["2", "3", "4"]);
  const data = [5, 6].map((n) => blob(n, { src: "data:image/png;base64,AA", currentSrc: "data:image/png;base64,AA" }));
  expect(urls(shown, [shown, ...data]).length).toBe(2);
  expect(urls(shown, [shown, blob(2)])).toEqual([]); // still no look-ahead from a lone preload
});

test("only pages in the shown image's own box count: a modal or menu elsewhere in the document does not", () => {
  const box = el({ className: "reader" }), shown = shownOf(box);
  const modal = el({ className: "modal" }), menu = el({ className: "menu" });
  expect(urls(shown, [shown, ...[2, 3, 4].map((n) => page(modal, n)), ...[5, 6].map((n) => page(menu, n))])).toEqual([]);
  // sibling wrappers of the same tag and class under one parent are one box (a reader that wraps each page)
  const root = el(), wrap = () => el({ className: "page" }, root), wrapped = [2, 3, 4].map((n) => page(wrap(), n));
  const first = page(wrap(), 1, { clientWidth: 900, clientHeight: 1200 });
  expect(urls(first, [first, ...wrapped])).toEqual(["2.png", "3.png", "4.png"]);
  const odd = [2, 3].map((n) => page(el({ className: "slide" }, root), n)); // other class under the same parent: not the page box
  expect(urls(first, [first, ...odd])).toEqual([]);
  // the shown image absent from the list: nothing
  expect(urls(shown, [page(box, 2), page(box, 3)])).toEqual([]);
});

test("look-ahead keeps page order: a hidden page still loading ends the list instead of being skipped", () => {
  const box = el(), shown = shownOf(box), p = (n: number, loaded = true) => page(box, n, { complete: loaded });
  expect(urls(shown, [shown, p(2), p(3, false), p(4), p(5)])).toEqual(["2.png"]);
  expect(urls(shown, [shown, p(2, false), p(3), p(4), p(5)])).toEqual([]);
  expect(urls(shown, [shown, p(2), p(3), p(4, false), p(5)])).toEqual(["2.png", "3.png"]);
  expect(urls(shown, [shown, p(2), p(3), p(4), p(5, false)])).toEqual(["2.png", "3.png", "4.png"]);
});

test("the pill's look-ahead count drops by one when the reader turns a page and recovers once the newly needed page is translated", () => {
  const box = el(), pages = [1, 2, 3, 4, 5, 6].map((n) => page(box, n, n === 1 ? { clientWidth: 900, clientHeight: 1200 } : {}));
  const replied = new Set<string>();
  const pill = (at: number) => { // page `at` is the shown one: the others are hidden, as on a reader that flips by toggling display
    pages.forEach((p, i) => { p.clientWidth = p.clientHeight = i === at ? 900 : 0; });
    const ahead = hiddenAhead(pages[at] as unknown as HTMLImageElement, pages as unknown as HTMLImageElement[]).map((i) => i.src);
    return pagesLabel(at + 1, ahead.filter((s) => replied.has(s)).length, ahead.length);
  };
  expect(pill(0)).toBe("1 page · 0 ahead");
  for (const n of [2, 3, 4]) replied.add(`https://cdn.example/${n}.png`);
  expect(pill(0)).toBe("1 page · 3 ahead");
  expect(pill(1)).toBe("2 pages · 2 ahead"); // page 2 is shown: 3 and 4 are ready, 5 is not
  replied.add("https://cdn.example/5.png");
  expect(pill(1)).toBe("2 pages · 3 ahead");
  expect(pill(4)).toBe("5 pages · 0 ahead"); // only page 6 is left ahead and it is not translated yet
  expect(pill(5)).toBe("6 pages"); // the last page: nothing ahead, not said
});

test("the pill counts the translated pages up to where the reader is, each once, not the ones translated ahead", () => {
  const view = { width: 400, height: 800 }, at = (scroll: number) => Array.from({ length: 10 }, (_, i) => ({ el: `p${i + 1}`, box: { left: 0, right: 400, top: i * 900 - scroll, bottom: i * 900 + 880 - scroll } }));
  const translated = new Set(["p1", "p2", "p3", "p4", "p5", "p6", "p7"]);
  expect(pagesReached(translated, at(1850), view)).toBe(3); // on the third page, four more translated below
  expect(pagesReached(translated, at(0), view)).toBe(1); // scrolled back up
  expect(pagesReached(translated, at(6 * 900), view)).toBe(7);
  expect(pagesReached(translated, at(0).slice(0, 1).map((p) => ({ ...p, el: "p7" })), view)).toBe(7); // one page at a time in the same place: those turned past count
});

test("owner ids work on plain-http pages, where crypto.randomUUID does not exist (secure contexts only)", () => {
  const real = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", { value: { getRandomValues: real.getRandomValues.bind(real) }, configurable: true });
  try {
    const a = newOwner(), b = newOwner();
    expect(a.length).toBeGreaterThan(0);
    expect(a).not.toBe(b);
  } finally { Object.defineProperty(globalThis, "crypto", { value: real, configurable: true }); }
});

test("the 'Pre-translate ahead' limit bounds look-ahead: 0 sends nothing and says nothing of pages ahead, 1 and 10 follow the setting", () => {
  const box = el(), shown = shownOf(box), rest = Array.from({ length: 12 }, (_, i) => page(box, i + 2));
  const all = [shown, ...rest];
  expect(urls(shown, all, 0)).toEqual([]);
  expect(urls(shown, all, 1)).toEqual(["2.png"]);
  expect(urls(shown, all, 10)).toEqual(["2.png", "3.png", "4.png", "5.png", "6.png", "7.png", "8.png", "9.png", "10.png", "11.png"]);
  expect(urls(shown, all.slice(0, 4), 10)).toEqual(["2.png", "3.png", "4.png"]); // fewer pages than the limit: all of them
  const label = (limit: number) => { const ahead = urls(shown, all, limit); return pagesLabel(0, ahead.length, ahead.length); };
  expect(label(0)).toBe("0 pages");
  expect(label(1)).toBe("0 pages · 1 ahead");
  expect(label(10)).toBe("0 pages · 10 ahead");
});

test("page sources: http(s) images are fetched by URL, canvases and blob:/data: images are read as pixels, everything else is no page", () => {
  expect(sourceKind("img", "https://cdn.example/1.png")).toBe("url");
  expect(sourceKind("img", "http://cdn.example/1.png")).toBe("url");
  expect(sourceKind("img", "blob:https://reader.example/0f1e")).toBe("pixels");
  expect(sourceKind("img", "data:image/webp;base64,AAAA")).toBe("pixels");
  expect(sourceKind("canvas", "")).toBe("pixels");
  expect(sourceKind("img", "")).toBeUndefined();
  expect(sourceKind("img", "javascript:alert(1)")).toBeUndefined();
  expect(sourceKind("video", "https://cdn.example/1.mp4")).toBeUndefined();
});

// page boxes of a 538 x 765 page at the given left/top
const box = (left: number, top = 0): Box => ({ left, top, right: left + 538, bottom: top + 765 });
const at = (...lefts: number[]): Page<number>[] => lefts.map((left, el) => ({ el, box: box(left) }));
const view = { width: 1280, height: 900 };

test("reading direction comes from where the next page lies: leftward is right-to-left whatever `dir` says, a column is down", () => {
  expect(readingDirection([box(96), box(-634), box(-1172)])).toBe("rtl");
  expect(readingDirection([box(96), box(634), box(1172)])).toBe("ltr");
  expect(readingDirection([0, 800, 1600].map((top) => box(0, top)))).toBe("down");
  expect(readingDirection([box(96)])).toBe("down"); // a lone page: the strip default
  expect(readingDirection([box(0, 0), box(0, 780), box(-538, 780), box(0, 1560)])).toBe("down"); // a stray sideways step does not outvote the column
  expect(readingDirection([box(1364), box(634), box(96), box(-634), box(-1172)])).toBe("rtl"); // a spread and the pages around it
  const thumb = { left: 16, top: 960, right: 384, bottom: 1190 }; // a differently sized image further down the document is no step of the reader's
  expect(readingDirection([box(0), box(-538), thumb])).toBe("rtl");
  expect(readingDirection([box(0), box(538), thumb, { ...thumb, top: 1200, bottom: 1430 }])).toBe("ltr");
});

test("reading order follows the layout direction, so nodes a viewer recycles out of order still read in order", () => {
  const order = (pages: Page<number>[]) => readingOrder(pages).map((p) => p.el);
  expect(order(at(1364, 634, 96, -634))).toEqual([0, 1, 2, 3]); // right-to-left in document order
  expect(order(at(634, 96, -634, 1364))).toEqual([3, 0, 1, 2]); // a node recycled to the end of the document sorts back in front
  expect(order(at(0, 538, 1076))).toEqual([0, 1, 2]);
  expect(order([2, 0, 1].map((n) => ({ el: n, box: box(0, n * 800) })))).toEqual([0, 1, 2]);
});

test("pages ahead are the ones beyond the viewport in the reading direction, nearest first: leftward in a right-to-left viewer", () => {
  // a spread on screen (634, 96); pages 0 and 1 behind it to the right, 4.. ahead to the left
  const rtl = at(1902, 1364, 634, 96, -634, -1172, -1710, -2248);
  expect(pagesAhead(rtl, view, 3)).toEqual([4, 5, 6]);
  expect(pagesAhead(rtl, view, 0)).toEqual([]);
  expect(pagesAhead(rtl, view, 10)).toEqual([4, 5, 6, 7]);
  expect(pagesAhead(at(634, 96, -634, 1902, 1364, -1172), view, 2)).toEqual([2, 5]); // recycled nodes: still the nearest ones on the left first
  expect(pagesAhead(at(96, -634, -1172), view, 3)).toEqual([1, 2]); // the first page alone on screen: both others are ahead, none behind
  expect(pagesAhead(at(96, 634, 1172, 1710, 2248), view, 2)).toEqual([3, 4]); // left-to-right: to the right
  const strip = [0, 700, 1400, 2100, 20000].map((top, el) => ({ el, box: box(0, top) }));
  expect(pagesAhead(strip, view, 3)).toEqual([2, 3]); // a strip: below the screen, not as far as 8 screens, none above
  expect(pagesAhead(at(96, -634, -1172), view, 3).includes(0)).toBe(false); // the shown page is never ahead of itself
});
