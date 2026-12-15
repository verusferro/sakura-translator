// Which storage.local rows are cached page translations. Every other row (settings, font, ahead, the per-series `ctx` story lines,
// the `gloss:` glossaries, jocr/erase status, site switches, ChatGPT tokens) is the user's and is never part of "Clear translated pages".
// `tl<version>:` holds a page's units with their erase patches (data URLs) inside; `story<version>:` its glossary and language; `rp:` a provider reply (pipeline.ts `replyKey`).
export const isPageKey = (key: string) => /^(?:(?:tl|story)\d*|rp):/.test(key);
export const pageKeys = (keys: string[]) => keys.filter(isPageKey);

/**
 * The bytes the page rows hold, without reading them all: `getBytesInUse` loads every value it measures (437 MB of rows took ~900 MB of
 * memory and several seconds in Firefox), so up to `sample` evenly spaced rows of each kind (`tl`, `story`) are measured and the mean scales to
 * the count. Exact when there are no more rows than the sample.
 */
export async function estimatePageBytes(keys: string[], bytesOf: (keys: string[]) => Promise<number>, sample = 64): Promise<{ bytes: number; exact: boolean }> {
  const kinds = new Map<string, string[]>();
  for (const k of pageKeys(keys)) { const kind = k.slice(0, k.indexOf(":")).replace(/\d+$/, ""); kinds.set(kind, [...(kinds.get(kind) ?? []), k]); }
  let bytes = 0, exact = true;
  for (const rows of kinds.values()) {
    const n = Math.min(sample, rows.length), picked = Array.from({ length: n }, (_, i) => rows[Math.floor((i * rows.length) / n)]!);
    bytes += ((await bytesOf(picked)) * rows.length) / n;
    if (n < rows.length) exact = false;
  }
  return { bytes: Math.round(bytes), exact };
}
