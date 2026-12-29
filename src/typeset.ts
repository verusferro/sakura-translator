// Scanlator-style lettering for one text unit: where lines may go (the bubble's shape) and where they break.
// Pure geometry + dynamic programming, no DOM: the caller supplies text widths, so the content script and `bun test`
// share it. All lengths are image pixels; text widths are per 1 px of font size (layout scales linearly).
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import { hyphenateSync } from "hyphen/en-us";
import { luma } from "./pixels";

// Every number here that decides something is a named constant with a doc comment, or carries `// not tuned: <reason>`. How the layout numbers were measured and
// what the user chose: docs/cutoffs.md.

/**
 * Letters a discretionary English break keeps on each side of it (`englishBreaks`): a dictionary break with fewer than this at either end is dropped, so
 * "expected" is ex-pect-ed, never "expe-cted". A count with no pass or fail: no unit sits on either side of it.
 */
const BREAK_EDGE = 3;
/**
 * Letters a word needs before a discretionary break may cut it, as a letter plus this many lowercase ones less one (`BREAK_WORDS`: 7 letters and up). A shorter
 * word is never split, however narrow the box.
 */
const BREAK_WORD = 7;
/** Letters from which a word the dictionary cannot break at all (a romanized name) gets the balanced cut at its middle (`englishBreaks`). A count with no pass or fail. */
const EMERGENCY_WORD = 8;
const BREAK_WORDS = new RegExp(`^(\\p{L}\\p{Ll}{${BREAK_WORD - 1},})([^\\p{L}\\s]*)$`, "u");
/** Discretionary English breaks, never names, stutters or existing compounds. Keep at least three letters at either end.
 * Seven-letter words break only where the dictionary allows; the balanced emergency cut is for words of eight or more.
 * A capital marks a name unless the word opens a sentence ("Masturbation" is a word, "Katsuragi" mid-sentence a name).
 * Words joined by a dash ("responsibility—it's") are cut each on its own: a token is not one long word.
 * These are only offered: `layoutAt` breaks a word only when no stack of whole words fits. */
export function englishBreaks(text: string): string {
  let opens = true;
  return text.split(/(\s+)/).map((token) => {
    const open = opens;
    if (token.trim()) opens = /[.!?…♥]["'”’)]*$/.test(token);
    return token.split(/([—–-])/).map((part, k) => {
      const match = BREAK_WORDS.exec(part);
      if (!match || (!(open && k === 0 && token === part) && /^\p{Lu}/u.test(part))) return part; // "Setatoki-sensei" is a name even at a sentence's start
      const word = match[1]!, chars = [...word]; // code points: a letter outside the BMP is two UTF-16 units, never cut between them
      let result = "", letters = 0;
      const dictionary = hyphenateSync(word);
      for (const ch of dictionary) {
        if (ch !== "\u00ad") { result += ch; letters++; }
        else if (letters >= BREAK_EDGE && chars.length - letters >= BREAK_EDGE) result += ch;
      }
      // Only a word the dictionary cannot break at all (a romanized name) gets the balanced cut: where it breaks the word and every break
      // was too close to an end, the word stays whole ("expected" is ex-pect-ed, not "expe-cted").
      // ponytail: a balanced emergency cut is not always syllabic; use a compound-aware dictionary if that matters.
      if (!dictionary.includes("\u00ad") && chars.length >= EMERGENCY_WORD) { const cut = chars.length >> 1; result = chars.slice(0, cut).join("") + "\u00ad" + chars.slice(cut).join(""); }
      return result + match[2];
    }).join("");
  }).join("");
}

/** The room a block of text has, centred on (cx, cy). `half(y0, y1)` = the largest half-width available to a line whose
 * ink covers image rows y0..y1 (0 when the shape has no room there). A measured interior (`spanRegion`) can also say
 * where its midline runs over some rows (`mid`) and give the same shape with the lines' common axis moved (`axis`). */
export type Region = { cx: number; cy: number; top: number; bottom: number; half(y0: number, y1: number): number; mid?(y0: number, y1: number): number; axis?(cx: number): Region; air?: number };
/** `ws`: the width of each line. `cost`: how unlike a well-balanced stack the breaks are (0 = ideal); comparable across sizes. `cut`: a word is hyphenated (a run of hearts dropped to the next line is not a cut: it splits no word). `edge`: a left-aligned rows layout's room, half its width: the block starts at the region's `cx - edge`. */
export type Layout = { size: number; lines: string[]; w: number; h: number; cost: number; cut?: boolean; ws?: number[]; edge?: number };
export type Measure = (word: string) => number;
export type Metrics = { measure: Measure; space: number; lh: number };

export const rectRegion = (x1: number, y1: number, x2: number, y2: number): Region =>
  ({ cx: (x1 + x2) / 2, cy: (y1 + y2) / 2, top: y1, bottom: y2, half: (a, b) => (a < y1 || b > y2 ? 0 : (x2 - x1) / 2) });

/** Axis-aligned ellipse: the shape of a speech bubble whose outline we don't know. `air` keeps lines off the outline. */
export function ellipseRegion(cx: number, cy: number, a: number, b: number, air: number): Region {
  return {
    cx, cy, top: cy - b, bottom: cy + b,
    half(y0, y1) {
      const d = Math.max(Math.abs(y0 - cy), Math.abs(y1 - cy));
      return d >= b ? 0 : Math.max(0, a * Math.sqrt(1 - (d / b) ** 2) - air);
    },
  };
}

/**
 * The share of the roomiest row's half-width that the air kept off a measured interior's outline may take at most, so a narrow partition keeps at least half of
 * its room for lettering (`spanRegion`). A guard of a degenerate case: in the band on no page, so no pair exists.
 */
const SPAN_AIR_SHARE = 0.5;
/** A bubble's real interior: one [x1, x2) span per sampled row (`step` px apart from y0). Lines share one centre
 * (Koharu): per row the room is the nearer side of that centre. */
export function spanRegion(y0: number, step: number, spans: [number, number][], cx: number, cy: number, air: number): Region {
  const rows = spans.length;
  let first = 0, last = rows - 1;
  while (first < rows && spans[first]![1] <= spans[first]![0]) first++;
  while (last > first && spans[last]![1] <= spans[last]![0]) last--;
  // A partition may be narrower than the usual minimum air margin. Bound that margin by its actual available
  // half-width, retaining at least half of the roomiest row for lettering. Ordinary interiors keep their padding.
  let room = 0;
  for (const [l, r] of spans) if (r > l) room = Math.max(room, Math.min(cx - l, r - cx));
  air = Math.min(air, room * SPAN_AIR_SHARE);
  return {
    air,
    cx, cy, top: y0 + first * step, bottom: y0 + (last + 1) * step,
    half(a, b) {
      const i0 = Math.floor((a - y0) / step), i1 = Math.floor((b - y0) / step);
      if (i0 < 0 || i1 >= rows) return 0;
      let m = Infinity;
      for (let i = i0; i <= i1; i++) m = Math.min(m, spans[i]![1] <= spans[i]![0] ? 0 : Math.min(cx - spans[i]![0], spans[i]![1] - cx));
      return Math.max(0, m - air);
    },
    mid(a, b) {
      let sum = 0, n = 0;
      for (let i = Math.max(first, Math.floor((a - y0) / step)); i <= Math.min(last, Math.floor((b - y0) / step)); i++)
        if (spans[i]![1] > spans[i]![0]) { sum += (spans[i]![0] + spans[i]![1]) / 2; n++; }
      return n ? sum / n : cx;
    },
    axis: (x) => spanRegion(y0, step, spans, x, cy, air),
  };
}

/**
 * The same room, `extra` wider on each side wherever it has any (axis and midline kept), except where the page's edge (`W` wide) is: a balloon the edge cuts has no outline there, so the block keeps the air `r` has off an
 * outline from that edge and grows by what room is left between it and the edge, and the other side keeps its own `extra`: the lines' centre moves by half the difference toward the free side (`cx`, `mid` and `axis` follow).
 * A side held by a neighbour's box is the caller's: it limits both sides alike (`overflowBy`). `air` is the margin the room already keeps off the outline.
 */
export const widen = (r: Region, extra: number, W = Infinity): Region => {
  const h0 = r.half(r.cy - 1, r.cy + 1), air = r.air ?? 0;
  return grow(r, Math.max(0, Math.min(extra, r.cx - h0 - air)), Math.max(0, Math.min(extra, W - air - r.cx - h0)), W);
};
/** `widen` with the extras already limited by the page; the clamp of `half` keeps a block whose centre `axis` moved inside the page as well. */
const grow = (r: Region, left: number, right: number, W: number): Region => {
  const extra = (left + right) / 2, shift = (right - left) / 2, cx = r.cx + shift, air = r.air ?? 0;
  return {
    ...r, cx,
    half: (a, b) => { const h = r.half(a, b); return h > 0 ? Math.min(h + extra, cx - air, W - cx - air) : 0; },
    ...(r.mid && { mid: (a: number, b: number) => r.mid!(a, b) + shift }),
    ...(r.axis && { axis: (x: number) => grow(r.axis!(x - shift), left, right, W) }),
  };
};

/**
 * An outline's thickness as a share of the page width: how far lettering may run past a bubble's interior (`overflowBy`) before it crosses the outline instead of
 * touching it.
 */
export const OUTLINE = 0.002;

/**
 * The share of a narrow bubble's width (plus the air on both sides) that its English may run past the interior on each side, so a quarter of the width in all
 * (`overflowBy`).
 */
const OVERFLOW_SHARE = 0.125;
/** How far (px, each side) a tall unit's English may run past its interior. A narrow bubble: up to a quarter of the interior's width
 * (`width`, plus the `air` kept off the outline on both sides) in all, as far as the outline's outer edge (the air plus `reach`: the
 * outline's thickness, `OUTLINE` of the page's width). Lettering that stood past the interior (`overhang`: how far each side, 0 where it did not) proves no
 * outline held it, so the English may run as far as that lettering did; continuous in the overhang, so no cut-off decides which units it reaches.
 * Never into the room (`left`, `right`) a neighbouring unit leaves: the same on both sides, the smaller of the two (the block keeps its margin to an outline
 * on the free side; only the page's edge, which has no outline, is limited alone: `widen`). */
export const overflowBy = (width: number, air: number, reach: number, left: number, right: number, overhang = 0): number =>
  Math.max(0, Math.min(Math.max(Math.min(OVERFLOW_SHARE * (width + 2 * air), air + reach), overhang), left, right));

/**
 * How far a block may sit off the middle of its usable height, as a share of it, when the room is not shared (a tall narrow bubble: still reads as centred).
 * Size, no pass or fail.
 */
export const REACH = 0.05;
/**
 * `centred`'s own numbers: `steps`, candidate positions on each side of the middle; `tie`, candidates within this share of the largest size count as ties and the
 * one nearest the middle wins; `h0`, the first guess of the block's height (share of the room) before the axis is settled; `passes` to settle it; `shrink`, a
 * failed axis pass retries with a block this much shorter.
 */
const CENTRED = { steps: 5, tie: 0.03, h0: 0.4, passes: 3, shrink: 0.8 };
/** Where a tall narrow bubble's block goes. Candidates sit at fixed steps within `reach` of the middle of the usable
 * height (5% of it either way: the block still reads as centred) and, on a measured interior, are centred horizontally
 * on its midline over the rows each one covers (a tail or occluding art skews the centroid axis). Art over a bubble's
 * lower right pinches the rows there, so the size climbs steeply as the block rises: the largest candidate wins, and
 * of those within `CENTRED.tie` of its size the one nearest the middle. `fit` is the largest layout for a region (null: none
 * fits). Candidates whose layout cuts no word (`Layout.cut`) are all that count while there is one. */
export function centred(r: Region, fit: (r: Region) => Layout | null, reach: number): { region: Region; fit: Layout } | null {
  const room = r.bottom - r.top, steps = CENTRED.steps;
  const middle = (r.top + r.bottom) / 2;
  // 0, -1, +1, -2, +2 ... steps: nearest the middle first
  const tries = Array.from({ length: 2 * steps + 1 }, (_, i) => (((i + 1) >> 1) * (i % 2 ? -1 : 1) * reach) / steps).flatMap((shift) => {
    const cy = middle + shift * room;
    let region: Region = { ...r, cy }, lay = fit(region);
    // the axis follows the block: three passes settle it (its height depends on the axis; a skewed first axis may not fit at all)
    for (let pass = 0, h = lay?.h ?? room * CENTRED.h0; r.mid && r.axis && pass < CENTRED.passes; pass++) {
      const next: Region = { ...r.axis(r.mid(cy - h / 2, cy + h / 2)), cy }, l = fit(next);
      if (l) { region = next; lay = l; h = l.h; } else h *= CENTRED.shrink;
    }
    return lay ? [{ region, fit: lay }] : [];
  });
  // a candidate whose layout cuts no word beats any that does, whatever their sizes: a hyphen is for where no centring reads whole
  const pool = tries.some((t) => !t.fit.cut) ? tries.filter((t) => !t.fit.cut) : tries;
  const best = Math.max(0, ...pool.map((t) => t.fit.size));
  return pool.find((t) => t.fit.size >= best * (1 - CENTRED.tie)) ?? null;
}

const CONJ = /^(?:and|but|or|so|that|because|then|when|if|while|which|who|as)$/i;
const WEAK = /^(?:a|an|the|of|to|in|on|at|for|with|by|from|my|your|his|her|our|their|is|are|was|i|i'm|it|it's|and|or)$/i;
/**
 * Costs of a line break (`breakCost`, Koharu's penalties): after a comma, semicolon, colon or dash `comma` (cheap), before a conjunction `conj`, after an article,
 * preposition or other weak word `weak` (dear), anywhere else `plain` (middling); after a sentence end 0 is the reference. Weights against the other costs of
 * `breakLines`, no pass or fail: the nearest cases are the lines that change with them.
 */
const BREAK_COST = { comma: 20, conj: 40, weak: 300, plain: 100 };
/** Koharu's break penalties: free after a sentence, cheap after a comma/dash or before a conjunction, dear after an
 * article or preposition, middling elsewhere. */
function breakCost(words: string[], i: number): number {
  const w = words[i]!;
  if (/[.!?…]["'”’)»]*$/.test(w)) return 0;
  if (/[,;:—–]$/.test(w)) return BREAK_COST.comma;
  if (i + 1 < words.length && CONJ.test(words[i + 1]!)) return BREAK_COST.conj;
  return WEAK.test(w.replace(/[^\p{L}']+$/u, "")) ? BREAK_COST.weak : BREAK_COST.plain;
}

/**
 * Weight of the squared length-share error when a sentence is cut across lobes or parts (`splitWords`), against `BREAK_COST`: a sentence end beats a conjunction
 * break. One page decides it; not in the 50-page replay.
 */
const SPLIT_LENGTH = 800;
/** `text` cut into one run of words per weight, each about its share of the letters, at the breaks that cost least (after a
 * sentence or a comma, before a conjunction: `breakCost`). Fewer words than parts: the whole text, one part. */
export function splitWords(text: string, weights: number[]): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean), parts: string[] = [];
  if (words.length < weights.length) return [text.trim()];
  let from = 0, left = weights.reduce((a, b) => a + b, 0);
  for (const [k, weight] of weights.entries()) {
    const rest = words.slice(from), later = weights.length - 1 - k;
    if (!later) { parts.push(rest.join(" ")); break; }
    const total = rest.join(" ").length, target = (total * weight) / left;
    let best = 1, cheapest = Infinity, len = -1;
    for (let c = 1; c <= rest.length - later; c++) {
      len += rest[c - 1]!.length + 1;
      const cost = SPLIT_LENGTH * ((len - target) / total) ** 2 + (c < rest.length ? breakCost(rest, c - 1) : 0);
      if (cost < cheapest) { cheapest = cost; best = c; }
    }
    parts.push(rest.slice(0, best).join(" "));
    from += best;
    left -= weight;
  }
  return parts;
}

/**
 * The line costs of `breakLines`: `slack` weight of a line's unused width (squared share of its limit: how hard the dynamic programme prefers lines near the
 * room's width), `joined` extra cost of ending a line at a discretionary break or a heart-run cut ('prefer whole words whenever they fit at the same size').
 * Weights, no pass or fail.
 */
const LINE = { slack: 1000, joined: 900 };
/**
 * Lone words (`breakLines`): a one-word line under `len` letters ('time', 'to') is an orphan costing `cost`, unless the whole text is that short; a lone longer
 * word on the last line of a text of more than `words` words costs `last`, one in the middle (the text has more words than lines) `mid`. Weights and counts, no
 * pass or fail. User `len` 5 -> 4: after 0+1, before 0+2; 5 -> 6: after 1+0, before 1+1.
 */
const ORPHAN = { len: 5, words: 2, cost: 400, last: 150, mid: 600 };
/** Exact DP: break `n` words into exactly `limits.length` lines, line k at most limits[k] wide, minimising squared
 * slack (relative to its limit) plus break penalties and a charge for one-short-word lines. null: doesn't fit. */
function breakLines(w: number[], sp: number, limits: number[], words: string[], joined: number[], hyphen: number): { ends: number[]; cost: number } | null {
  const n = w.length, L = limits.length, pre = [0];
  for (let i = 0; i < n; i++) pre.push(pre.at(-1)! + w[i]! + (i && !joined[i] ? sp : 0));
  const INF = Infinity;
  let prev = new Array<number>(n + 1).fill(INF);
  prev[0] = 0;
  const from: number[][] = [];
  for (let k = 0; k < L; k++) {
    const cur = new Array<number>(n + 1).fill(INF), back = new Array<number>(n + 1).fill(-1), lim = limits[k]!;
    for (let j = k + 1; j <= n - (L - 1 - k); j++) {
      for (let i = j - 1; i >= k; i--) {
        const width = pre[j]! - pre[i]! - (i && !joined[i] ? sp : 0) + (joined[j] === 1 ? hyphen : 0);
        if (width > lim) continue; // ending a discretionary fragment adds a hyphen; the next fragment can be narrower
        if (prev[i] === INF) continue;
        const slack = (lim - width) / lim;
        let c = prev[i]! + LINE.slack * slack * slack + (j < n ? breakCost(words, j - 1) : 0);
        if (joined[j]) c += LINE.joined; // prefer whole words whenever they fit at the same size
        if (j - i === 1 && joined[i] === 3 && words[i]!.length === 1) continue; // a heart never stands alone (not tuned: 3 is the `joined` code of a heart run)
        // a lone short word on a line ("time", "to") reads as an orphan unless the whole text is that short; so does one in the middle
        if (j - i === 1 && words[i]!.replace(/\W/g, "").length < ORPHAN.len) c += ORPHAN.cost;
        else if (j - i === 1 && n > ORPHAN.words && k === L - 1) c += ORPHAN.last;
        if (j - i === 1 && k > 0 && k < L - 1 && n > L) c += ORPHAN.mid;
        if (c < cur[j]!) { cur[j] = c; back[j] = i; }
      }
    }
    from.push(back);
    prev = cur;
  }
  if (prev[n] === INF) return null;
  const ends = new Array<number>(L);
  for (let k = L - 1, j = n; k >= 0; k--) { ends[k] = j; j = from[k]![j]!; }
  return { ends, cost: prev[n]! };
}

/** Centred ("balanced") layout of `text` at one font size, or null if it doesn't fit the region. Whole words first: a run of hearts dropped below its word (`heartParts`: it splits no word) comes next,
 * a discretionary dash (see `englishBreaks`) or a run of marks dropped below its word (`markParts`) only where neither fits this size (`Layout.cut`). Passes, not one cost: the cheapest stack of
 * the last pass may hold a dash though one with whole words and the hearts below exists, and `largest` then takes the whole-word size as the layout's. */
export function layoutAt(text: string, m: Metrics, r: Region, size: number): Layout | null {
  const whole = text.replace(/\u00ad/g, "");
  return stack(whole, m, r, size, 0) ?? (HEART_RUN.test(whole) ? stack(whole, m, r, size, 1) : null) ?? (SOFT_BREAK.test(text) ? stack(text, m, r, size, 2) : null);
}

const SYMBOLS = "♥♡❤❣♪☆★~～";
const HEART_RUN = new RegExp(`[${SYMBOLS}]{2}`, "u");
const TRAILING_RUN = new RegExp(`^(.*?)([${SYMBOLS}]{2,})$`, "su"); // not tuned: a run is two or more symbols, one heart is no run (mutation -1 / +1: 2 and 6 ja-fix pages)
/** A word with a trailing run of 2+ hearts or similar symbols, as the word and the run's pieces: the run may break after
 * the word and between hearts, but never so that one heart stands alone (the last two stay together). */
function heartParts(word: string): string[] {
  const m = TRAILING_RUN.exec(word);
  if (!m) return [word];
  const run = [...m[2]!], last = run.splice(-2).join("");
  return [...(m[1] ? [m[1]] : []), ...run, last];
}
/** A run of 2+ marks (….!? and the symbols) with at least one mark among them; a pure run of hearts is `heartParts`' (it may break between the hearts). */
const MARK_RUN = `(?=[….!?${SYMBOLS}]*[….!?])[….!?${SYMBOLS}]{2,}`;
/** The texts that have a break only the second pass of `layoutAt` offers: a soft hyphen, a run of 2+ symbols or a run of marks after a letter or digit. */
const SOFT_BREAK = new RegExp(`\u00ad|[${SYMBOLS}]{2}|[\\p{L}\\p{N}]${MARK_RUN}`, "u"); // not tuned: a run is two or more symbols or marks, one heart is no run
const MARKS = new RegExp(`^(.*[\\p{L}\\p{N}])(${MARK_RUN})$`, "su"); // not tuned: a run is two or more marks, one mark ("Ngh…") stays with its word
/** A word closed by a run of 2+ marks ("Gulp…!!", "Really?!", "Fuu…♥"), as the word and the run: the run may drop to the next line (no mark is added: it splits no word), so the word sets as big as it alone allows
 * where the whole token would have to shrink to the room's width. A break the layout takes only where no whole-word stack reaches `WHOLE_FROM` times the readable minimum, as a hyphen (`largest`). */
const markParts = (word: string): string[] => { const m = MARKS.exec(word); return m ? [m[1]!, m[2]!] : [word]; };

/**
 * The block costs of `stack` and the line band it measures. `band`: a line's width limit is the room's width over this share of the line height either side of its
 * centre. `lines`: cost per line, a one-word-per-line stack is not free. `shape`: weight of ln(block aspect / room aspect)^2, a block shaped like its room beats a
 * wide two-liner.
 */
const STACK = { band: 0.47, lines: 100, shape: 300 };
/** `breaks`: 0 whole words, 1 also a run of hearts below its word, 2 also dashes and marks dropped below their word (see `layoutAt`). */
function stack(text: string, m: Metrics, r: Region, size: number, breaks: 0 | 1 | 2): Layout | null {
  const words: string[] = [], joined: number[] = []; // 0: space, 1: discretionary dash, 2: existing dash, 3: heart run (no mark), 4: run of marks dropped below its word (no mark)
  for (const word of text.trim().split(/\s+/).filter(Boolean)) {
    // Existing compound/name hyphens and dashes are safe breaks, but a stutter's one-letter prefix stays attached.
    const parts = word.replace(/(\p{L}{2}-|[—–])(?=\p{L})/gu, "$1\u200b").split(/([\u00ad\u200b])/); // not tuned: a stutter's one-letter prefix stays attached (a hyphen needs two letters before it)
    for (let i = 0; i < parts.length; i += 2) {
      const hearts = breaks ? heartParts(parts[i]!) : [parts[i]!], pieces = hearts.length === 1 && breaks === 2 ? markParts(parts[i]!) : hearts; // a run of hearts breaks as it always did; only a word without one drops its marks
      pieces.forEach((piece, k) => { words.push(piece); joined.push(k ? (hearts.length > 1 ? 3 : 4) : i ? parts[i - 1] === "\u00ad" ? 1 : 2 : 0); });
    }
  }
  if (!words.length) return null;
  const w = words.map((x) => m.measure(x) * size), sp = m.space * size, line = m.lh * size, hyphen = m.measure("-") * size;
  const room = r.bottom - r.top, roomAspect = (2 * r.half(r.cy - line / 2, r.cy + line / 2)) / room;
  let best: (Layout & { cost: number }) | null = null;
  for (let L = 1; L <= words.length && L * line <= room; L++) {
    const top = r.cy - (L * line) / 2, limits: number[] = [];
    if (top < r.top || top + L * line > r.bottom) continue;
    for (let k = 0; k < L; k++) {
      const yc = top + (k + 0.5) * line;
      limits.push(2 * r.half(yc - line * STACK.band, yc + line * STACK.band));
    }
    const res = breakLines(w, sp, limits, words, joined, hyphen);
    if (!res) continue;
    const lines: string[] = [];
    let width = 0;
    const ws: number[] = [];
    for (let k = 0, i = 0; k < L; k++) {
      let text = words[i]!;
      for (let j = i + 1; j < res.ends[k]!; j++) text += (joined[j] ? "" : " ") + words[j]!;
      if (joined[res.ends[k]!] === 1) text += "-";
      lines.push(text);
      ws.push(w.slice(i, res.ends[k]).reduce((a, b) => a + b, 0) + sp * joined.slice(i + 1, res.ends[k]).filter((v) => !v).length + (joined[res.ends[k]!] === 1 ? hyphen : 0));
      width = Math.max(width, ws[k]!);
      i = res.ends[k]!;
    }
    // a line costs a little (a one-word-per-line stack isn't free); a block shaped like the room (a wide oval takes a
    // squat stack, a tall box a tall one) beats a wide two-liner on a big bubble
    const cost = res.cost + STACK.lines * L + STACK.shape * Math.log(width / (L * line) / roomAspect) ** 2;
    if (!best || cost < best.cost) best = { size, lines, ws, w: width, h: L * line, cost, cut: res.ends.slice(0, -1).some((e) => joined[e] === 1 || joined[e] === 4) };
  }
  return best;
}

/** Left-aligned rows (chat panels, lists): every "\n" starts a message or an item, long ones wrap greedily. The block is centred on the region's middle like a stack
 * (`stack`), and its rows are as wide as the narrowest row of the band of rows it takes (`Layout.edge`: the half-width, where the left edge goes): not the narrowest of the whole
 * region, which a tip, a tail or a notch of a measured balloon makes 0. The band depends on the wrapping and the wrapping on the width, so the width starts at the middle row's
 * and narrows to the band's until the two agree; null where the band leaves the region or no row has room. */
export function layoutChat(text: string, m: Metrics, r: Region, size: number): Layout | null {
  const line = m.lh * size, band = (h: number) => r.half(r.cy - h / 2, r.cy + h / 2 - 1e-6); // a measured interior has no row at its bottom edge itself: step back from it
  for (let limit = 2 * band(line), pass = 0; limit > 0 && pass < 16; pass++) { // not tuned: a bound on a loop that ends as soon as the room fits its width (the width only narrows)
    const lines: string[] = [];
    let width = 0;
    for (const para of text.split("\n")) {
      let cur = "", curW = 0;
      const words = para.split(/\s+/).filter(Boolean);
      if (words[0] === "•" && words.length > 1) words.splice(0, 2, `• ${words[1]}`); // a list's bullet never stands alone at the end of a row
      for (const word of words) {
        const ww = m.measure(word) * size, next = cur ? curW + m.space * size + ww : ww;
        if (cur && next > limit) { lines.push(cur); width = Math.max(width, curW); cur = word; curW = ww; }
        else { cur = cur ? `${cur} ${word}` : word; curW = next; }
      }
      if (cur) { lines.push(cur); width = Math.max(width, curW); }
    }
    const h = lines.length * line; // not tuned: halves of the block's height
    if (!lines.length || width > limit || r.cy - h / 2 < r.top || r.cy + h / 2 > r.bottom) return null;
    const room = 2 * band(h);
    if (room >= limit) return { size, lines, w: width, h, cost: 0, edge: limit / 2 };
    limit = room;
  }
  return null;
}

/**
 * Size resolution (px) of the bisection for the largest size that fits: it stops when the bracket is under this, so a size is up to 0.25 px under the true largest
 * fit (1.5% at 17 px).
 */
const SEARCH_TOL = 0.25;
const search = (at: (size: number) => Layout | null, min: number, max: number): Layout | null => {
  const top = at(max);
  if (top) return top;
  let ok = at(min);
  if (!ok) return null;
  for (let lo = min, hi = max; hi - lo > SEARCH_TOL; ) {
    const mid = (lo + hi) / 2, l = at(mid);
    if (l) { ok = l; lo = mid; } else hi = mid;
  }
  return ok;
};

/**
 * How far above the readable minimum a stack of whole words must reach for no word to be cut (`largest`, `whole`), in times the minimum. The user wants whole
 * words (Blambot's convention) unless they are too small to read; the cut is the fallback. It separates, on the whole-word layout's size over the page's readable
 * minimum (plan level), the units he wanted hyphenated from those he wanted whole: hyphen wanted at 1.00, 1.08 and 1.14; whole wanted at 1.19, 1.21 and 1.31.
 * THIN.
 */
export const WHOLE_FROM = 1.16;

/** Largest size in [min, max] at which `at` fits (feasibility is monotone in size), or null if even `min` doesn't. With `whole`, a
 * layout without a hyphenated word is taken wherever one fits at `WHOLE_FROM` times `min` or more, however much smaller than the largest that
 * cuts words; below that the cut layout is taken. */
export function largest(at: (size: number) => Layout | null, min: number, max: number, whole = false): Layout | null {
  const cut = search(at, min, max);
  if (!whole || !cut?.cut) return cut;
  return search((s) => { const l = at(s); return l && !l.cut ? l : null; }, WHOLE_FROM * min, cut.size) ?? cut;
}

/**
 * `squeeze`'s numbers: `step` between the widths tried; `gain` how much taller the narrowest width must letter a balloon for it to be squeezed at all (less is not
 * seen, and every balloon squeezed for it would differ in width from its neighbours); `tie` widths that letter within this share of the tallest count as equal, the
 * widest of them wins.
 */
const SQUEEZE = { step: 0.04, gain: 0.08, tie: 0.03 };
/**
 * A balloon's lettering squeezed sideways: `at(q)` letters it with every glyph at `q` of its width, `size` says how tall that comes out, `narrowest` is the least
 * `q`. Full width (1) unless the narrowest letters `SQUEEZE.gain` taller, then the widest width that comes within `SQUEEZE.tie` of that. Sizes rise as `q` falls
 * (narrower words fit no worse), so the steps are bisected.
 */
export function squeeze<T>(at: (q: number) => T, size: (t: T) => number, narrowest: number): { q: number; value: T } {
  const full = at(1), low = at(narrowest), best = size(low);
  if (best < size(full) * (1 + SQUEEZE.gain)) return { q: 1, value: full };
  let found = { q: narrowest, value: low };
  // the steps between, widest first: the first that reaches the tallest size is looked for
  for (let lo = 1, hi = Math.ceil((1 - narrowest) / SQUEEZE.step - 1e-9) - 1; lo <= hi; ) {
    const mid = (lo + hi) >> 1, q = 1 - mid * SQUEEZE.step, value = at(q);
    if (size(value) >= best * (1 - SQUEEZE.tie)) { found = { q, value }; hi = mid - 1; } else lo = mid + 1;
  }
  return found;
}

/** The most a roomy lobe may letter above its tightest sibling when the parts of a balloon share a size (`sharedSizes`): size, no pass or fail. */
const SHARED_RATIO = 1.2;
/**
 * A part this much smaller than the next smallest, among three parts or more, does not hold the others to its size (`tightest`): the others agree with each other
 * and it is a fragment (a drawn sound effect on the edge of a balloon, a word in a sliver of paper), not a lobe.
 */
const APART = 0.55;
/** The size the parts of a balloon are held to: the smallest, unless it stands `APART` of the next smallest or lower among three parts or more. */
export const tightest = (own: number[]): number => {
  const [low = 0, next = 0] = [...own].sort((a, b) => a - b);
  return own.length >= 3 && low < APART * next ? next : low;
};
/**
 * One size for the lobes of a balloon so they read as one lettering, given what each lobe takes on its own. The shared size
 * is the tightest one's (`tightest`), but a lobe with room is never cut below `ratio` times it: a tight lobe (a long word, a narrow neck)
 * must not shrink its roomy sibling to a fraction of its own height. 1.2: the lobes of the book's peanut balloons fit at
 * 1.2 to 1.4 times each other, and at 1.2 they still read as one lettering, while the roomy lobe regains most of its size.
 */
export const sharedSizes = (own: number[], ratio = SHARED_RATIO): number[] => own.map((s) => Math.min(s, ratio * tightest(own)));

/**
 * The two numbers of `fillSize`: `FILL` the share of the largest size that fits that a filling unit takes, `FILL_SMALL` the share of it under which the source
 * lettering keeps its whitespace instead.
 */
const FILL = 0.95, FILL_SMALL = 0.59;
/**
 * The size rule: a unit fills its bubble, at `fill` of the largest size that fits (`full`), unless the source lettering (`orig`, in the English size it maps to)
 * is clearly small for the bubble, under `small` of `full`: then undefined, and the caller keeps the whitespace the original had. Why `fill` stays under 1: at 1
 * the lines sit exactly on the layout's own limit (the largest size that fits).
 */
export const fillSize = (full: number, orig: number, fill = FILL, small = FILL_SMALL): number | undefined => (orig >= small * full ? fill * full : undefined);

/**
 * The numbers of `airFor`: `max` most air (px) between lettering and the outline, `min` the least, `narrow` the share of the widest row a short text in a narrow
 * bubble keeps where that is under `min`. Sizes, no pass or fail.
 */
const AIR = { max: 36, min: 6, narrow: 0.045 };
/**
 * Breathing room (px) between lettering and a bubble's outline: `share` of the bubble's smaller side, at least 6 px and at
 * most 36. A short text in a narrow bubble (its few short lines) gets 4.5% of the widest row where that is less than 6 px:
 * a column's whole width is what such a bubble has, and 6 px each side was a fifth of a 60 px one.
 */
export const airFor = (share: number, smaller: number, widest: number, short = false): number =>
  Math.min(AIR.max, Math.max(short ? Math.min(AIR.min, AIR.narrow * widest) : AIR.min, share * smaller));
/**
 * Air off a measured bubble's outline (`regionOf`): the share of its smaller side, then clamped to 6..36 px by `airFor` (decides for bubbles 60 to 360 px across).
 * Size, no pass or fail.
 */
export const AIR_DEFAULT = 0.1;

/**
 * The size of the source's glyphs (px) from the OCR text box and its lines (one per column when the lettering is vertical):
 * the box is `lines` glyphs across and as many as the longest line holds along, so each dimension bounds the glyph. Tall
 * boxes are read as vertical columns, the rest as horizontal lines. A measured glyph height is unreliable for vertical
 * lettering (6 to 149 px on one page), the box is not.
 */
export function letteringEm(box: { x1: number; y1: number; x2: number; y2: number }, lines: string[]): number {
  const w = box.x2 - box.x1, h = box.y2 - box.y1, real = lines.filter((l) => l.trim()), n = Math.max(1, real.length);
  const along = Math.max(1, ...real.map((l) => [...l.replace(/\s+/g, "")].length));
  return h > w ? Math.min(w / n, h / along) : Math.min(h / n, w / along);
}

/**
 * `settle`'s numbers: `cost` the price of a smaller size per 100% of size given up (9000: a 6% step costs 540 against the stack cost), `steps` the sizes tried
 * near the asked one (6%, 12%, 18% smaller). Why: without it the Spanish and Korean pages get taller, narrower stacks that touch the outline of a wide oval.
 */
const SETTLE = { cost: 9000, steps: [1, 0.94, 0.88, 0.82] as const };
/**
 * The layout near `size`: a slightly smaller size can break into much better lines (a one-word middle line at the larger one), so every step down is charged (9000
 * per 100% of size) and the cheapest total wins. Without it the Spanish and Korean pages get taller, narrower stacks that touch the outline of a wide oval.
 */
export function settle(at: (size: number) => Layout | null, size: number): Layout | null {
  const stepCost = SETTLE.cost;
  let best: Layout | null = null, score = Infinity;
  for (const r of SETTLE.steps) {
    const l = at(size * r);
    if (l && l.cost + stepCost * (1 - r) < score) { best = l; score = l.cost + stepCost * (1 - r); }
  }
  return best;
}

/** A measured room, as `spanRegion` takes it: see `Interior` in clean.ts. `shape`: kept for layout only. */
export type Rows = { y0: number; step: number; spans: [number, number][]; shape?: true };
/** The point `x`, `y` turned by `a` (radians, clockwise) about `px`, `py`. */
export const turn = (x: number, y: number, a: number, px: number, py: number): [number, number] => [px + (x - px) * Math.cos(a) - (y - py) * Math.sin(a), py + (x - px) * Math.sin(a) + (y - py) * Math.cos(a)];
/** `room` as seen by lettering turned by `a` about `px`, `py`: each row is the longest run of the turned row that stays inside from its top to its bottom. A block laid out in it, turned with its centre by `a` about that point, stays inside `room`. */
export function turnedRoom(room: Rows, a: number, px: number, py: number): Rows {
  const { step } = room, corners = room.spans.flatMap(([l, r], i) => (l < r ? [[l, i], [r, i], [l, i + 1], [r, i + 1]] : [])).map(([x, i]) => turn(x!, room.y0 + i! * step, -a, px, py));
  const xs = corners.map((c) => c[0]), ys = corners.map((c) => c[1]), x0 = Math.min(...xs), x9 = Math.max(...xs), y0 = Math.min(...ys), y9 = Math.max(...ys), spans: [number, number][] = [];
  const inside = (x: number, y: number) => { const [qx, qy] = turn(x, y, a, px, py), s = spanAt(room, qy); return !!s && qx >= s[0] && qx <= s[1]; };
  for (let y = y0; y < y9; y += step) {
    let best: [number, number] = [0, 0], from = NaN;
    for (let x = x0; x <= x9 + 1; x++) {
      if (x <= x9 && inside(x, y) && inside(x, y + step)) { if (Number.isNaN(from)) from = x; } else if (!Number.isNaN(from)) { if (x - 1 - from > best[1] - best[0]) best = [from, x - 1]; from = NaN; }
    }
    spans.push(best);
  }
  return { ...room, y0, spans };
}
const roomArea = (r: Rows) => r.spans.reduce((n, [l, x]) => n + Math.max(0, x - l), 0) * r.step;
const spanAt = (r: Rows, y: number): [number, number] | undefined => { const s = r.spans[Math.floor((y - r.y0) / r.step)]; return s && s[1] > s[0] ? s : undefined; };

/**
 * `rooms` kept apart: every pixel that two rooms share goes to the room whose seed is nearest to it (ties to the earlier), a row keeps
 * the longest run its room owns, and a room that would keep nothing keeps all it had. The parts never share a pixel, so no line of one
 * can touch a line of another.
 */
export function partition(rooms: Rows[], seeds: [number, number][]): Rows[] {
  const dist = (k: number, x: number, y: number) => (x + 0.5 - seeds[k]![0]) ** 2 + (y - seeds[k]![1]) ** 2;
  return rooms.map((r, k) => {
    const spans = r.spans.map(([l, x], i): [number, number] => {
      const y = r.y0 + (i + 0.5) * r.step, rivals = rooms.flatMap((o, j) => { const s = j === k ? undefined : spanAt(o, y); return s ? [{ j, s }] : []; });
      let best: [number, number] = [0, 0], from = -1;
      for (let px = l; px <= x && x > l; px++) {
        const own = px < x && rivals.every(({ j, s }) => px < s[0] || px >= s[1] || dist(k, px, y) < dist(j, px, y) || (dist(k, px, y) === dist(j, px, y) && k < j));
        if (own) { if (from < 0) from = px; } else if (from >= 0) { if (px - from > best[1] - best[0]) best = [from, px]; from = -1; }
      }
      return best;
    });
    return roomArea({ ...r, spans }) > 0 ? { ...r, spans } : r;
  });
}

/** `r` without the pixels any of `others` holds on the same image row: a row keeps the longest run left. A room that would keep nothing
 * stays whole. (A peanut's lobes, cut against the rooms `apart` gave its neighbours.) */
export function without(r: Rows, others: Rows[]): Rows {
  const spans = r.spans.map(([l, x], i): [number, number] => {
    const y = r.y0 + (i + 0.5) * r.step, taken = others.flatMap((o) => { const s = spanAt(o, y); return s ? [s] : []; }).sort((a, b) => a[0] - b[0]);
    let best: [number, number] = [0, 0], from = l;
    for (const [a, b] of [...taken, [x, x] as [number, number]]) {
      const to = Math.min(a, x);
      if (to - from > best[1] - best[0]) best = [from, to];
      from = Math.max(from, b);
    }
    return best;
  });
  return roomArea({ ...r, spans }) > 0 ? { ...r, spans } : r;
}

/** Whether two rooms share pixels, so that `apart` cuts them. */
export const meet = (a: Rows, b: Rows) => a.spans.some(([l, x], i) => { const s = l < x ? spanAt(b, a.y0 + (i + 0.5) * a.step) : undefined; return !!s && Math.min(x, s[1]) > Math.max(l, s[0]); });
/** `rooms` (a unit each, `undefined`: none) with the rooms that share pixels cut apart between their units' seeds (`partition`): the
 * flood of one balloon runs through a neck into its neighbour's box, and their lettering must not meet. */
export function apart(rooms: (Rows | undefined)[], seeds: [number, number][]): (Rows | undefined)[] {
  const group = rooms.map((_, i) => i), root = (i: number): number => (group[i] === i ? i : (group[i] = root(group[i]!)));
  rooms.forEach((a, i) => rooms.forEach((b, j) => { if (j > i && a && b && root(i) !== root(j) && meet(a, b)) group[root(j)] = root(i); }));
  const out = rooms.slice();
  for (const g of new Set(rooms.map((_, i) => root(i)))) {
    const ids = rooms.flatMap((r, i) => (r && root(i) === g ? [i] : []));
    if (ids.length > 1) partition(ids.map((i) => rooms[i]!), ids.map((i) => seeds[i]!)).forEach((r, k) => { out[ids[k]!] = r; });
  }
  return out;
}

/**
 * The English of a peanut balloon (`lobes`, side by side) with the room of each lobe, or undefined for any other balloon. `said`: the
 * English of each utterance in reading order. A part per lobe: the utterances when there are as many, else the English cut where a
 * break is cheap (right lobe first for `rtl` lettering).
 */
export function balloonParts(room: Rows & { lobes?: Rows[] }, said: string[], rtl: boolean): { en: string; room: Rows }[] | undefined {
  if (!room.lobes) return undefined;
  const order = rtl ? room.lobes.slice().reverse() : room.lobes, text = said.join(" ");
  if (text.trim().split(/\s+/).length < order.length) return undefined;
  const en = said.length === order.length ? said : splitWords(text, order.map(roomArea));
  return order.map((l, k) => ({ en: en[k]!, room: { y0: l.y0, step: l.step, spans: l.spans, ...(room.shape && { shape: true as const }) } }));
}
/**
 * The ring round lettering set over rebuilt art is drawn in the surface's colour `bg` only where that contrasts with the fill `fg`: at least this many luma levels
 * (0-255). Under it the surface colour is the ground round the box the lettering stands in, not what the English sits on, and the ring is the opposite of the
 * fill.
 */
export const RING_CONTRAST = 40;
const lum = (c: readonly number[]) => luma(c[0]!, c[1]!, c[2]!);
/** The colour of the ring round `fg` lettering on a surface `bg`: `bg` where it contrasts (`RING_CONTRAST`), else white round dark lettering and black round light. */
export const ringColour = (bg: readonly number[], fg: readonly number[]): number[] => Math.abs(lum(bg) - lum(fg)) >= RING_CONTRAST ? [...bg] : lum(fg) < 128 ? [255, 255, 255] : [0, 0, 0];
