/** Stable work/chapter key across single-page reader navigation; retain query parameters identifying the work. Not reader.ts chapter(): the chapters of a work all share this key, and `p` stays. */
export function series(page: string): string {
  const u = new URL(page), segments = u.pathname.split("/").filter(Boolean);
  // gallery site gallery landing pages and MangaDex chapter landing pages must match their numbered reader pages.
  if (segments.length >= 3 && /^(?:\d+|page-?\d+|p\d+)$/i.test(segments.at(-1)!)) segments.pop();
  // A chapter segment ("chapter-12", "capitulo-120", "episode_3"): the chapters of a work share one key. The percent-encoded path is decoded first ("cap%C3%ADtulo-12").
  // Not stripped: a bare word ("…/chapter", the route prefix of every chapter: harmless, all chapters still share it) and a volume ("vol-3": stripping it risks merging two works; keeping it only splits one work's volumes).
  const chapter = (s: string) => { try { s = decodeURIComponent(s); } catch { /* keep the raw segment */ } return /^(?:chapter|chap|chapitre|ch|cap(?:[ií]tulo|itolo)?|kapitel|episode|episodio|ep)[-_]?\d+/i.test(s); };
  if (segments.length >= 3 && chapter(segments.at(-1)!)) segments.pop();
  // `p` is also a post/work id (`?p=10`): keep it. Sharing context across one chapter's pages is a convenience, mixing two works' glossaries is a bug.
  // forEach, not keys(): the content script calls this too, and Firefox's content-script Xrays give a keys() result that is not iterable (every page turn threw).
  const pageKeys: string[] = [];
  u.searchParams.forEach((_value, k) => { if (/^(?:page|pg|page_no|pageNumber)$/i.test(k)) pageKeys.push(k); });
  for (const k of pageKeys) u.searchParams.delete(k);
  u.searchParams.sort();
  return u.origin + "/" + segments.join("/") + (u.searchParams.size ? "?" + u.searchParams : "");
}
