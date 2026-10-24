// Only explicit, same-chapter reader navigation; never guess page numbers or crawl a gallery.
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
