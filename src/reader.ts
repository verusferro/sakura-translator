// Only explicit, same-chapter reader navigation; never guess page numbers or crawl a gallery.
/** Opaque id of one page's pretranslation owner. `crypto.randomUUID` exists only in secure contexts, so it threw on plain-http reader sites; `getRandomValues` does not. */
export const newOwner = (): string => crypto.getRandomValues(new Uint32Array(4)).join("-");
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
 * tag and class), are not rendered, are loaded, at least 400 px wide, within 2x of the shown width, not landscape banners and not
 * links (carousels and cover grids link away, pages do not). A reader keeps many pages hidden, so fewer than two such images in the
 * box (a lone lightbox, ad or preload) is not a page list. At most `limit` come back, the next ones in order: a hidden image still
 * loading ends the list (an unknown page is never skipped to reach a later one).
 * ponytail: an unlinked slideshow of big portrait images is structurally a reader; its slides cost one speculative analysis each.
 */
export function hiddenAhead(shown: HTMLImageElement, images: Iterable<HTMLImageElement>, limit = 3): HTMLImageElement[] {
  const box = shown.parentElement, wrapper = (i: HTMLImageElement) => i.parentElement;
  const sameBox = (i: HTMLImageElement) => wrapper(i) === box || (!!box && !!wrapper(i) && box.parentElement === wrapper(i)!.parentElement && box.localName === wrapper(i)!.localName && box.className === wrapper(i)!.className);
  const page = (i: HTMLImageElement) => i.complete && /^https?:/.test(i.currentSrc || i.src) && i.naturalWidth >= 400 && i.naturalWidth >= shown.naturalWidth / 2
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
/** The pill's look-ahead part: `(ready)` pages ahead already have a translation reply; no page ahead (target 0), no bracket. */
export const aheadLabel = (ready: number, target: number) => (target ? `(${ready})` : "");
