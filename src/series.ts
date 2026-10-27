/** Stable work/chapter key across single-page reader navigation; retain query parameters identifying the work. Not reader.ts chapter(): the chapters of a work all share this key, and `p` stays. */
export function series(page: string): string {
  const u = new URL(page), segments = u.pathname.split("/").filter(Boolean);
  // gallery site gallery landing pages and MangaDex chapter landing pages must match their numbered reader pages.
  if (segments.length >= 3 && /^(?:\d+|page-?\d+|p\d+)$/i.test(segments.at(-1)!)) segments.pop();
  if (segments.length >= 3 && /^(?:chapter|ch|episode|ep)[-_]?\d+/i.test(segments.at(-1)!)) segments.pop();
  // `p` is also a post/work id (`?p=10`): keep it. Sharing context across one chapter's pages is a convenience, mixing two works' glossaries is a bug.
  for (const k of [...u.searchParams.keys()]) if (/^(?:page|pg|page_no|pageNumber)$/i.test(k)) u.searchParams.delete(k);
  u.searchParams.sort();
  return u.origin + "/" + segments.join("/") + (u.searchParams.size ? "?" + u.searchParams : "");
}
