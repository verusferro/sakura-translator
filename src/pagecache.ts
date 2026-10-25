// Which storage.local rows are cached page translations. Every other row (settings, font, ahead, the per-series `ctx` story lines,
// the `gloss:` glossaries, jocr/erase status, site switches, ChatGPT tokens) is the user's and is never part of "Clear translated pages".
// `tl<version>:` holds a page's units with their erase patches (data URLs) inside; `story<version>:` its glossary and language.
export const isPageKey = (key: string) => /^(?:tl|story)\d*:/.test(key);
export const pageKeys = (keys: string[]) => keys.filter(isPageKey);
