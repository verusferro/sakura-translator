// The per-series glossary: source term → English (the model writes "spelling; gender; how others address them"), kept under its own
// storage key `gloss:<series>`: not versioned and not per model, so a cache version bump, another provider or "Clear translated pages"
// never loses it. The user can edit it on the page; what they set is pinned.
//   pinned[term] = "English"  the user's spelling: the model's glossary_add never replaces it
//   pinned[term] = null       the user deleted the term: the model never adds it back (re-adding it by hand lifts the tombstone)
export type Pins = Record<string, string | null>;
export type Glossary = { glossary: Record<string, string>; pinned: Pins };
export type Rename = [from: string, to: string];

/** Size limits of an edited glossary (`cleanEntries`): at most 300 entries, a term of 80 characters, an English of 200. They bound the stored row and the glossary block sent with every call. Unmeasured (no glossary size was ever collected); the values only have to sit above real use. Behaviour test: test/rules-behaviour.test.ts "an edited glossary holds at most 300 entries, terms of 80 and English of 200 characters" (the limit passes, one over fails). */
export const LIMITS = { entries: 300, term: 80, english: 200 } as const;
/** Earlier source lines a series context keeps (`Context.previous`) vs. the last ones the model is sent. A glossary name must be written twice (pipeline.ts `attested`); the kept history is that evidence, so a name recurring every few dozen pages is still seen twice. ponytail: a flat cap; a name recurring less often than this many lines apart never enters the glossary.
 * HISTORY 1000: bounds the stored row and the scan of `attested`; raised from 40 so ja-fix p79 spells the name of p35 (PLAN 0.3.16), not measured beyond that. SENT_LINES 40: how much earlier text the prompt carries (a size bound), unmeasured. Tests: reader-flow.test.ts "the series context keeps the last 1000 lines", test/rules-behaviour.test.ts "the model is sent the last 40 earlier lines". */
export const HISTORY = 1000, SENT_LINES = 40;
export const glossaryKey = (series: string) => `gloss:${series}`;
export const isGlossaryKey = (key: string) => key.startsWith("gloss:");

export const isPinned = (pinned: Pins | undefined, term: string) => !!pinned && Object.hasOwn(pinned, term);

/** The one way model-written entries reach a glossary: into `target`, except the terms the user pinned or deleted and the ones `admit`
 * (default: all) refuses. pipeline.ts admits a new name only when it is a key already or written twice (`attested`); the stored
 * story of another page (background.ts) was vetted when it was made and is merged whole. */
export function mergeGlossary(target: { glossary: Record<string, string>; pinned?: Pins }, add: Record<string, string>, admit: (term: string) => boolean = () => true) {
  for (const [term, english] of Object.entries(add)) if (!isPinned(target.pinned, term) && admit(term)) target.glossary[term] = english;
}

/** The spelling of a glossary value ("Gongi; female; called unnie by Mina" → "Gongi"): what appears in the English text. */
export const spellingOf = (value: string) => value.split(";")[0]!.trim();

const control = /[\u0000-\u001f\u007f]/;
/** A list of edited rows from a page: at most LIMITS.entries rows of non-empty strings within the length caps, no control characters, no repeated term. */
export function cleanEntries(raw: unknown): { entries: [term: string, english: string][] } | { error: string } {
  if (!Array.isArray(raw)) return { error: "The glossary must be a list" };
  if (raw.length > LIMITS.entries) return { error: `At most ${LIMITS.entries} glossary entries` };
  const seen = new Set<string>(), entries: [string, string][] = [];
  for (const row of raw) {
    const term = (row as { src?: unknown } | null)?.src, english = (row as { en?: unknown } | null)?.en;
    if (typeof term !== "string" || typeof english !== "string") return { error: "Every entry needs an original term and an English spelling" };
    const t = term.trim(), e = english.trim();
    if (!t || !e) return { error: "Entries cannot be empty" };
    if (t.length > LIMITS.term) return { error: `A term is at most ${LIMITS.term} characters` };
    if (e.length > LIMITS.english) return { error: `An English spelling is at most ${LIMITS.english} characters` };
    if (control.test(t) || control.test(e)) return { error: "Entries cannot contain control characters" };
    if (seen.has(t)) return { error: `"${t}" is listed twice` };
    seen.add(t);
    entries.push([t, e]);
  }
  return { entries };
}

/**
 * The user's edited list replaces the glossary, in place (running translations hold this object). A new or changed entry is pinned
 * to the user's text; a term missing from the list is deleted and pinned as deleted; untouched entries keep their state. Returns the
 * spelling changes to apply to text already on screen.
 */
export function applyEdit(g: Glossary, entries: [string, string][]): Rename[] {
  const before = { ...g.glossary }, kept = new Set(entries.map(([term]) => term)), renames: Rename[] = [];
  for (const term of Object.keys(before)) if (!kept.has(term)) g.pinned[term] = null;
  for (const term of Object.keys(g.glossary)) delete g.glossary[term];
  for (const [term, english] of entries) {
    g.glossary[term] = english;
    if (before[term] === english) continue;
    g.pinned[term] = english;
    const from = before[term] === undefined ? term : spellingOf(before[term]), to = spellingOf(english); // a new row may be a wrong English spelling to fix on screen
    if (from && to && from !== to) renames.push([from, to]);
  }
  return renames;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * `from` → `to` where `from` stands as a whole word (a letter or digit on either side blocks it: "Gong Gi" is not in "Gong Gill"), any case;
 * spaces in `from` match any whitespace. A match that starts with a capital gets a capitalised `to`.
 */
export function renameWord(text: string, from: string, to: string): string {
  const pattern = from.trim().split(/\s+/).map(escape).join("\\s+");
  return pattern ? text.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${pattern}(?![\\p{L}\\p{N}_])`, "giu"), (m) => /^\p{Lu}/u.test(m) ? to.replace(/^\p{L}/u, (c) => c.toUpperCase()) : to) : text;
}
export const renameAll = (text: string, renames: Rename[]) => renames.reduce((t, [from, to]) => renameWord(t, from, to), text);
type Lettered = { en: string; parts?: { en: string }[]; rooms?: { en: string }[] };
/** `u` (a Unit) with `renames` applied to every English it may letter: `en`, and each part's and room's. */
export function respellUnit<U extends Lettered>(u: U, renames: Rename[]): U {
  const each = <P extends { en: string }>(l: P[]) => l.map((p) => ({ ...p, en: renameAll(p.en, renames) }));
  return { ...u, en: renameAll(u.en, renames), ...(u.parts && { parts: each(u.parts) }), ...(u.rooms && { rooms: each(u.rooms) }) };
}

/** Every user-pinned entry is also a fix for the English: its term, if the model wrote it that way, becomes the pinned spelling. */
export const pinnedFixes = (pinned: Pins | undefined): Rename[] =>
  Object.entries(pinned ?? {}).flatMap(([term, v]): Rename[] => typeof v === "string" && spellingOf(v) && spellingOf(v) !== term ? [[term, spellingOf(v)]] : []);
