// Only explicit, same-chapter reader navigation; never guess page numbers or crawl a gallery.
/** Opaque id of one page's pretranslation owner. `crypto.randomUUID` exists only in secure contexts, so it threw on plain-http reader sites; `getRandomValues` does not. */
export const newOwner = (): string => crypto.getRandomValues(new Uint32Array(4)).join("-");
// Not series(): there another chapter of the work is the same series, here it is another chapter (no next-page link into it), and `p` is a page number (pinned in reader.test.ts).
function chapter(url: URL): string {
  const u = new URL(url);
  u.hash = "";
  if (u.pathname.split("/").filter(Boolean).length >= 3) u.pathname = u.pathname.replace(/\/(?:\d+|page-?\d+|p\d+)\/?$/i, "/");
  // Firefox content-script Xrays do not expose an iterable searchParams.keys() result.
  const pageKeys: string[] = [];
  u.searchParams.forEach((_value, key) => { if (/^(page|p|pg|page_no|pageNumber)$/i.test(key)) pageKeys.push(key); });
  for (const key of pageKeys) u.searchParams.delete(key);
  u.searchParams.sort();
  return u.href;
}
export function nextReader(doc: Document, page: string): string | undefined {
  const current = new URL(page), links = new Set<string>();
  // A reader image is required on both sides: rel=next on an index is not permission to translate covers.
  current.hash = "";
  if (!readerImage(doc, page)) return;
  for (const el of doc.querySelectorAll<HTMLAnchorElement>('a[rel~="next"], link[rel~="next"], a.next')) {
    try {
      const u = new URL(el.getAttribute("href") || "", page);
      u.hash = "";
      const boundary = chapter(u);
      if (/^https?:$/.test(u.protocol) && u.origin === current.origin && u.href !== current.href && boundary !== u.href && boundary === chapter(current)) links.add(u.href);
    } catch { /* malformed link */ }
  }
  return links.size === 1 ? [...links][0] : undefined;
}
export function readerImage(doc: Document, page: string): string | undefined {
  const images = doc.querySelectorAll<HTMLImageElement>('img#image, #reader img, #image-container img');
  if (images.length !== 1) return;
  const img = images[0]!;
  try {
    const u = new URL(img.getAttribute("src") || img.getAttribute("data-src") || "", page);
    if (/^https?:$/.test(u.protocol) && (img.getAttribute("src") || img.getAttribute("data-src"))) return u.href;
  } catch { /* malformed image */ }
}

/**
 * Pages a reader has already loaded but keeps hidden while it shows one (a single-page reader that flips by toggling display).
 * Structure only: images after `shown` (document order) that sit in its page box (same parent, or sibling wrappers of the same
 * tag and class), are not rendered, are loaded, show an image the content script can read (an http(s) URL, or a blob:/data: one: readers that decode pages themselves, see `sourceKind`), at least 400 px wide, within 2x of the shown width, not landscape banners and not
 * links (carousels and cover grids link away, pages do not). A reader keeps many pages hidden, so fewer than two such images in the
 * box (a lone lightbox, ad or preload) is not a page list. At most `limit` come back, the next ones in order: a hidden image still
 * loading ends the list (an unknown page is never skipped to reach a later one).
 * ponytail: an unlinked slideshow of big portrait images is structurally a reader; its slides cost one speculative analysis each.
 */
export function hiddenAhead(shown: HTMLImageElement, images: Iterable<HTMLImageElement>, limit = 3): HTMLImageElement[] {
  const box = shown.parentElement, wrapper = (i: HTMLImageElement) => i.parentElement;
  const sameBox = (i: HTMLImageElement) => wrapper(i) === box || (!!box && !!wrapper(i) && box.parentElement === wrapper(i)!.parentElement && box.localName === wrapper(i)!.localName && box.className === wrapper(i)!.className);
  const page = (i: HTMLImageElement) => i.complete && !!sourceKind("img", i.currentSrc || i.src) && i.naturalWidth >= 400 && i.naturalWidth >= shown.naturalWidth / 2
    && i.naturalWidth <= shown.naturalWidth * 2 && i.naturalHeight >= i.naturalWidth * 0.6 && !i.closest("a[href]");
  const all = [...images], from = all.indexOf(shown), hidden = all.filter((i) => i !== shown && sameBox(i) && !i.clientWidth && !i.clientHeight);
  const ahead: HTMLImageElement[] = [];
  if (from < 0 || limit <= 0 || hidden.filter(page).length < 2) return ahead;
  for (const i of hidden.filter((h) => all.indexOf(h) > from)) {
    if (!i.complete) break;
    if (page(i)) ahead.push(i);
    if (ahead.length === limit) break;
  }
  return ahead;
}

/** Where a page element's pixels come from: `url` = an http(s) <img> the background fetches; `pixels` = a <canvas> or a blob:/data: <img>, whose pixels only the page can read. */
export function sourceKind(tag: string, src: string): "url" | "pixels" | undefined {
  if (tag === "canvas") return "pixels";
  if (tag !== "img") return;
  return /^https?:/.test(src) ? "url" : /^(?:blob|data):/.test(src) ? "pixels" : undefined;
}

export type Box = { left: number; top: number; right: number; bottom: number };
export type Page<T> = { el: T; box: Box };
export type Direction = "rtl" | "ltr" | "down";
/**
 * Which way reading runs through page boxes given in document order: the commonest step from one page to the next (sideways to the left,
 * to the right, or down). Right-to-left viewers lay their pages out leftward whatever `dir` says (it is `ltr` on all of their ancestors).
 * Only steps between pages of one size count (sideways: width and height, down: width): a thumbnail or banner elsewhere on the page is
 * no step of the reader's. A tie between sideways and down goes sideways: a strip has many down steps, a viewer never has a column of stray ones.
 */
export function readingDirection(boxes: Box[]): Direction {
  const n = { rtl: 0, ltr: 0, down: 0 }, w = (b: Box) => b.right - b.left, h = (b: Box) => b.bottom - b.top;
  for (let i = 1; i < boxes.length; i++) {
    const a = boxes[i - 1]!, b = boxes[i]!, dx = b.left - a.left, dy = b.top - a.top;
    if (Math.abs(w(a) - w(b)) > 2) continue;
    if (Math.abs(dx) > Math.abs(dy)) { if (Math.abs(h(a) - h(b)) <= 2) n[dx < 0 ? "rtl" : "ltr"]++; } else if (dy > 0) n.down++;
  }
  return n.rtl > n.ltr && n.rtl >= n.down ? "rtl" : n.ltr > n.rtl && n.ltr >= n.down ? "ltr" : "down";
}
/** Pages (document order in) in reading order: along the detected direction, so a viewer that recycles nodes out of order still reads in order. */
export function readingOrder<T>(pages: Page<T>[]): Page<T>[] {
  const dir = readingDirection(pages.map((p) => p.box));
  return pages.toSorted((a, b) => dir === "rtl" ? b.box.left - a.box.left : dir === "ltr" ? a.box.left - b.box.left : a.box.top - b.box.top);
}
/**
 * Pages the reader has not reached yet: wholly beyond the viewport in the reading direction (below, or to the left in a right-to-left
 * viewer), within `screens` viewport sizes of it, nearest first, at most `limit`. Pages behind the reader are never ahead.
 */
export function pagesAhead<T>(pages: Page<T>[], view: { width: number; height: number }, limit: number, screens = 8): T[] {
  const dir = readingDirection(pages.map((p) => p.box));
  const beyond = ({ left, top, right }: Box) => dir === "rtl" ? right <= 0 && -right < view.width * screens : dir === "ltr" ? left >= view.width && left < view.width * screens : top >= view.height && top < view.height * screens;
  return readingOrder(pages).filter((p) => beyond(p.box)).slice(0, limit).map((p) => p.el);
}
/** The pill's look-ahead part: `(ready)` pages ahead already have a translation reply; no page ahead (target 0), no bracket. */
export const aheadLabel = (ready: number, target: number) => (target ? `(${ready})` : "");
