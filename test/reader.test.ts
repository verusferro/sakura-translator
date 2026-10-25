import { expect, test } from "bun:test";
import { aheadLabel, hiddenAhead, newOwner, nextReader, readerImage } from "../src/reader";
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
  // too small, a landscape banner, far from the shown size, not http(s), or already rendered (a still-loading image ends the list: see the order test below)
  for (const bad of [{ naturalWidth: 300, naturalHeight: 450 }, { naturalWidth: 1200, naturalHeight: 300 }, { naturalWidth: 3000, naturalHeight: 4200 }, { naturalWidth: 400, naturalHeight: 560 }, { src: "data:image/png;base64,AA", currentSrc: "data:image/png;base64,AA" }, { clientWidth: 100, clientHeight: 140 }]) {
    expect(urls(shown, [shown, page(box, 8, bad), page(box, 9, bad)])).toEqual([]);
    expect(run([page(box, 8, bad)])).toEqual(["2.png", "3.png"]);
  }
  // linked slides (carousels, cover grids)
  const linked = [4, 5].map((n) => page(box, n, { closest: () => ({}) }));
  expect(run(linked)).toEqual(["2.png", "3.png"]);
  expect(urls(shown, [shown, ...linked])).toEqual([]);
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
    return aheadLabel(ahead.filter((s) => replied.has(s)).length, ahead.length);
  };
  expect(pill(0)).toBe("(0)");
  for (const n of [2, 3, 4]) replied.add(`https://cdn.example/${n}.png`);
  expect(pill(0)).toBe("(3)");
  expect(pill(1)).toBe("(2)"); // page 2 is shown: 3 and 4 are ready, 5 is not
  replied.add("https://cdn.example/5.png");
  expect(pill(1)).toBe("(3)");
  expect(pill(4)).toBe("(0)"); // only page 6 is left ahead and it is not translated yet
  expect(pill(5)).toBe(""); // the last page: nothing ahead, no bracket
});

test("owner ids work on plain-http pages, where crypto.randomUUID does not exist (secure contexts only)", () => {
  const real = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", { value: { getRandomValues: real.getRandomValues.bind(real) }, configurable: true });
  try {
    const a = newOwner(), b = newOwner();
    expect(a).toMatch(/^\d+(-\d+){3}$/);
    expect(a).not.toBe(b);
  } finally { Object.defineProperty(globalThis, "crypto", { value: real, configurable: true }); }
});

test("the 'Pre-translate ahead' limit bounds look-ahead: 0 sends nothing and shows no bracket, 1 and 10 follow the setting", () => {
  const box = el(), shown = shownOf(box), rest = Array.from({ length: 12 }, (_, i) => page(box, i + 2));
  const all = [shown, ...rest];
  expect(urls(shown, all, 0)).toEqual([]);
  expect(urls(shown, all, 1)).toEqual(["2.png"]);
  expect(urls(shown, all, 10)).toEqual(["2.png", "3.png", "4.png", "5.png", "6.png", "7.png", "8.png", "9.png", "10.png", "11.png"]);
  expect(urls(shown, all.slice(0, 4), 10)).toEqual(["2.png", "3.png", "4.png"]); // fewer pages than the limit: all of them
  const label = (limit: number) => { const ahead = urls(shown, all, limit); return aheadLabel(ahead.length, ahead.length); };
  expect(label(0)).toBe("");
  expect(label(1)).toBe("(1)");
  expect(label(10)).toBe("(10)");
});
