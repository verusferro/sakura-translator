// Which storage.local rows "Clear translated pages" removes: `rp:`, a page's provider reply (pipeline.ts `replyKey`), and the `tl<version>:` and `story<version>:` rows that held
// the pages themselves up to 0.6.1 (now pagestore.ts). Every other row (settings, font, ahead, the per-series `ctx` story lines, the `gloss:` glossaries, jocr/erase status, site
// switches) is the user's and stays.
export const isPageKey = (key: string) => /^(?:(?:tl|story)\d*|rp):/.test(key);
export const pageKeys = (keys: string[]) => keys.filter(isPageKey);
