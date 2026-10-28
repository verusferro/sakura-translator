// Scanlator-style lettering for one text unit: where lines may go (the bubble's shape) and where they break.
// Pure geometry + dynamic programming, no DOM: the caller supplies text widths, so the content script and `bun test`
// share it. All lengths are image pixels; text widths are per 1 px of font size (layout scales linearly).
import { hyphenateSync } from "hyphen/en-us";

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
      const match = /^(\p{L}\p{Ll}{6,})([^\p{L}\s]*)$/u.exec(part);
      if (!match || (!(open && k === 0 && token === part) && /^\p{Lu}/u.test(part))) return part; // "Setatoki-sensei" is a name even at a sentence's start
      const word = match[1]!, chars = [...word]; // code points: a letter outside the BMP is two UTF-16 units, never cut between them
      let result = "", letters = 0;
      const dictionary = hyphenateSync(word);
      for (const ch of dictionary) {
        if (ch !== "\u00ad") { result += ch; letters++; }
        else if (letters >= 3 && chars.length - letters >= 3) result += ch;
      }
      // Only a word the dictionary cannot break at all (a romanized name) gets the balanced cut: where it breaks the word and every break
      // was too close to an end, the word stays whole ("expected" is ex-pect-ed, not "expe-cted").
      // ponytail: a balanced emergency cut is not always syllabic; use a compound-aware dictionary if that matters.
      if (!dictionary.includes("\u00ad") && chars.length >= 8) { const cut = chars.length >> 1; result = chars.slice(0, cut).join("") + "\u00ad" + chars.slice(cut).join(""); }
      return result + match[2];
    }).join("");
  }).join("");
}

/** The room a block of text has, centred on (cx, cy). `half(y0, y1)` = the largest half-width available to a line whose
 * ink covers image rows y0..y1 (0 when the shape has no room there). A measured interior (`spanRegion`) can also say
 * where its midline runs over some rows (`mid`) and give the same shape with the lines' common axis moved (`axis`). */
export type Region = { cx: number; cy: number; top: number; bottom: number; half(y0: number, y1: number): number; mid?(y0: number, y1: number): number; axis?(cx: number): Region; air?: number };
/** `ws`: the width of each line. `cost`: how unlike a well-balanced stack the breaks are (0 = ideal); comparable across sizes. `cut`: a word is hyphenated (a run of hearts dropped to the next line is not a cut: it splits no word). */
export type Layout = { size: number; lines: string[]; w: number; h: number; cost: number; cut?: boolean; ws?: number[] };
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
  air = Math.min(air, room / 2);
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

/** The same room, `extra` wider on each side wherever it has any (centred; axis and midline kept). `air` is the margin the room already keeps off the outline. */
export const widen = (r: Region, extra: number): Region =>
  ({ ...r, half: (a, b) => { const h = r.half(a, b); return h > 0 ? h + extra : 0; }, ...(r.axis && { axis: (x: number) => widen(r.axis!(x), extra) }) });

/** How far (px, each side) a narrow bubble's English may run past its interior: up to a quarter of the interior's width
 * (`width`, plus the `air` kept off the outline on both sides) in all, as far as the outline's outer edge (the air plus 1% of
 * the `page` width), and never into the room (`left`, `right`) a neighbouring unit leaves. */
export const overflowBy = (width: number, air: number, page: number, left: number, right: number): number =>
  Math.max(0, Math.min(0.125 * (width + 2 * air), air + 0.01 * page, left, right));

/** Where a tall narrow bubble's block goes. Candidates sit at fixed steps within `reach` of the middle of the usable
 * height (5% of it either way: the block still reads as centred) and, on a measured interior, are centred horizontally
 * on its midline over the rows each one covers (a tail or occluding art skews the centroid axis). Art over a bubble's
 * lower right pinches the rows there, so the size climbs steeply as the block rises: the largest candidate wins, and
 * of those within `tie` of its size the one nearest the middle. `fit` is the largest layout for a region (null: none
 * fits). Candidates whose layout cuts no word (`Layout.cut`) are all that count while there is one. */
export function centred(r: Region, fit: (r: Region) => Layout | null, reach = 0.05, tie = 0.03): { region: Region; fit: Layout } | null {
  const middle = (r.top + r.bottom) / 2, room = r.bottom - r.top, steps = 5;
  // 0, -1, +1, -2, +2 ... steps: nearest the middle first
  const tries = Array.from({ length: 2 * steps + 1 }, (_, i) => (((i + 1) >> 1) * (i % 2 ? -1 : 1) * reach) / steps).flatMap((shift) => {
    const cy = middle + shift * room;
    let region: Region = { ...r, cy }, lay = fit(region);
    // the axis follows the block: three passes settle it (its height depends on the axis; a skewed first axis may not fit at all)
    for (let pass = 0, h = lay?.h ?? room * 0.4; r.mid && r.axis && pass < 3; pass++) {
      const next: Region = { ...r.axis(r.mid(cy - h / 2, cy + h / 2)), cy }, l = fit(next);
      if (l) { region = next; lay = l; h = l.h; } else h *= 0.8;
    }
    return lay ? [{ region, fit: lay }] : [];
  });
  // a candidate whose layout cuts no word beats any that does, whatever their sizes: a hyphen is for where no centring reads whole
  const pool = tries.some((t) => !t.fit.cut) ? tries.filter((t) => !t.fit.cut) : tries;
  const best = Math.max(0, ...pool.map((t) => t.fit.size));
  return pool.find((t) => t.fit.size >= best * (1 - tie)) ?? null;
}

const CONJ = /^(?:and|but|or|so|that|because|then|when|if|while|which|who|as)$/i;
const WEAK = /^(?:a|an|the|of|to|in|on|at|for|with|by|from|my|your|his|her|our|their|is|are|was|i|i'm|it|it's|and|or)$/i;
/** Koharu's break penalties: free after a sentence, cheap after a comma/dash or before a conjunction, dear after an
 * article or preposition, middling elsewhere. */
function breakCost(words: string[], i: number): number {
  const w = words[i]!;
  if (/[.!?…]["'”’)»]*$/.test(w)) return 0;
  if (/[,;:—–]$/.test(w)) return 20;
  if (i + 1 < words.length && CONJ.test(words[i + 1]!)) return 40;
  return WEAK.test(w.replace(/[^\p{L}']+$/u, "")) ? 300 : 100;
}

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
      const cost = 800 * ((len - target) / total) ** 2 + (c < rest.length ? breakCost(rest, c - 1) : 0);
      if (cost < cheapest) { cheapest = cost; best = c; }
    }
    parts.push(rest.slice(0, best).join(" "));
    from += best;
    left -= weight;
  }
  return parts;
}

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
        let c = prev[i]! + 1000 * slack * slack + (j < n ? breakCost(words, j - 1) : 0);
        if (joined[j]) c += 900; // prefer whole words whenever they fit at the same size
        if (j - i === 1 && joined[i] === 3 && words[i]!.length === 1) continue; // a heart never stands alone
        // a lone short word on a line ("time", "to") reads as an orphan unless the whole text is that short; so does one in the middle
        if (j - i === 1 && n > 1 && words[i]!.replace(/\W/g, "").length < 5) c += 400;
        else if (j - i === 1 && n > 2 && k === L - 1) c += 150;
        if (j - i === 1 && k > 0 && k < L - 1 && n > L) c += 600;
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

/** Centred ("balanced") layout of `text` at one font size, or null if it doesn't fit the region. Whole words first: a
 * discretionary dash (see `englishBreaks`) or a cut inside a heart run (`heartParts`) is used only where no stack of
 * whole words fits this size (`Layout.cut`). */
export function layoutAt(text: string, m: Metrics, r: Region, size: number): Layout | null {
  return stack(text.replace(/\u00ad/g, ""), m, r, size, false) ?? (/\u00ad|[♥♡❤❣♪☆★~～]{2}/u.test(text) ? stack(text, m, r, size, true) : null);
}

const SYMBOLS = "♥♡❤❣♪☆★~～";
const TRAILING_RUN = new RegExp(`^(.*?)([${SYMBOLS}]{2,})$`, "su");
/** A word with a trailing run of 2+ hearts or similar symbols, as the word and the run's pieces: the run may break after
 * the word and between hearts, but never so that one heart stands alone (the last two stay together). */
function heartParts(word: string): string[] {
  const m = TRAILING_RUN.exec(word);
  if (!m) return [word];
  const run = [...m[2]!], last = run.splice(-2).join("");
  return [...(m[1] ? [m[1]] : []), ...run, last];
}

function stack(text: string, m: Metrics, r: Region, size: number, soft: boolean): Layout | null {
  const words: string[] = [], joined: number[] = []; // 0: space, 1: discretionary dash, 2: existing dash, 3: heart run (no mark)
  for (const word of text.trim().split(/\s+/).filter(Boolean)) {
    // Existing compound/name hyphens and dashes are safe breaks, but a stutter's one-letter prefix stays attached.
    const parts = word.replace(/(\p{L}{2,})-(?=\p{L}{2})/gu, "$1-\u200b").replace(/([—–])(?=\p{L})/gu, "$1\u200b").split(/([\u00ad\u200b])/);
    for (let i = 0; i < parts.length; i += 2) {
      (soft ? heartParts(parts[i]!) : [parts[i]!]).forEach((piece, k) => { words.push(piece); joined.push(k ? 3 : i ? parts[i - 1] === "\u00ad" ? 1 : 2 : 0); });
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
      limits.push(2 * r.half(yc - line * 0.47, yc + line * 0.47));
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
    const cost = res.cost + 100 * L + 300 * Math.log(width / (L * line) / roomAspect) ** 2;
    if (!best || cost < best.cost) best = { size, lines, ws, w: width, h: L * line, cost, cut: res.ends.slice(0, -1).some((e) => joined[e] === 1) };
  }
  return best;
}

/** Left-aligned message layout (chat panels): every "\n" starts a message, long ones wrap greedily. */
export function layoutChat(text: string, m: Metrics, r: Region, size: number): Layout | null {
  const limit = 2 * r.half(r.top, r.bottom), lines: string[] = [];
  let width = 0;
  for (const para of text.split("\n")) {
    let cur = "", curW = 0;
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const ww = m.measure(word) * size, next = cur ? curW + m.space * size + ww : ww;
      if (cur && next > limit) { lines.push(cur); width = Math.max(width, curW); cur = word; curW = ww; }
      else { cur = cur ? `${cur} ${word}` : word; curW = next; }
    }
    if (cur) { lines.push(cur); width = Math.max(width, curW); }
  }
  const h = lines.length * m.lh * size;
  return lines.length && h <= r.bottom - r.top && width <= limit ? { size, lines, w: width, h, cost: 0 } : null;
}

const search = (at: (size: number) => Layout | null, min: number, max: number): Layout | null => {
  const top = at(max);
  if (top) return top;
  let ok = at(min);
  if (!ok) return null;
  for (let lo = min, hi = max; hi - lo > 0.25; ) {
    const mid = (lo + hi) / 2, l = at(mid);
    if (l) { ok = l; lo = mid; } else hi = mid;
  }
  return ok;
};

/**
 * How far above the readable minimum a stack of whole words must reach for no word to be cut (`largest`, `whole`), in times the minimum. The user
 * wants whole words (Blambot's convention) unless they are too small to read; the cut is the fallback. It separates, on the whole-word layout's size over
 * the page's readable minimum (plan level), the units he wanted hyphenated from those he wanted whole (blind pairs against the signed v0.4.2, and
 * against variants of this constant, 2026-10-28/29): hyphen wanted at 1.00 ('Did you see some-thing?', ja-fix p3), 1.08 ('Vegu-naria', ja-fix p7) and
 * 1.14 ('per-vert', ja-b1 p104; "not like I want it hyphenated but the other one is too small"); whole wanted at 1.19 ('hon-orary', ja-fix p8),
 * 1.21 ('noth-ing', ja-fix p3; 'watch-ing', zh-soshiki p6) and 1.31 ('pro-vided', ja-fix p8). The cut-off sits in the gap between 1.14 and 1.19, 1.4% and
 * 2.6% from its nearest pass and fail: THIN. Judged variants of the constant (round 9, blind): 1.4 lost to this value on 10 + 3 pairs against 1 + 1
 * (all those units hyphenate bigger at 1.4), 1.0 lost on 3 + 2 against 1. Two units it gets wrong: ja-fix p39 'Expectation and impatience' (1.09,
 * tuning: whole strongly better, hyphenated here) and ja-b1 p104 'Why am I doing something like this…!' (hyphen better at 21.5 over 17.5, a
 * validation page; the user's reason was size, not the hyphen: that unit now gets room, see `NARROW_W`, and stays whole). No feature of the cut layout
 * separates them (hyphens in it, the line of the first hyphen, its gain over the whole layout: ranges overlap, see REPORT.md), so no second rule.
 * Tuned on ja-fix; zh-soshiki p6 and ja-b1 p104 are validation pages.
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
 * One size for the lobes of a balloon so they read as one lettering, given what each lobe takes on its own. The shared size
 * is the smallest one's, but a lobe with room is never cut below `ratio` times it: a tight lobe (a long word, a narrow neck)
 * must not shrink its roomy sibling to a fraction of its own height. 1.2: the lobes of the book's peanut balloons fit at
 * 1.2 to 1.4 times each other, and at 1.2 they still read as one lettering, while the roomy lobe regains most of its size.
 */
export const sharedSizes = (own: number[], ratio = 1.2): number[] => own.map((s) => Math.min(s, ratio * Math.min(...own)));

/**
 * The size rule: a unit fills its bubble, at `fill` of the largest size that fits (`full`), unless the source lettering
 * (`orig`, in the English size it maps to) is clearly small for the bubble, under `small` of `full`: then undefined, and the caller
 * keeps the whitespace the original had.
 * Why `fill` stays under 1: at 1 the lines sit exactly on the layout's own limit (the largest size that fits). Measured on es-121 p2 'Oh, you
 * two…' (62.5 px against 58.5 at the unit's cap): the second line's band ended at row 42 of its room for the layout, but at the DOM's
 * half-pixel rounding it touched row 43, the one dent of that interior (a tail's art, run [105, 259]), and the harness counted the
 * whole line 119 px outside its room. 5% below the limit keeps every line off the rows the layout judged.
 * `small` 0.59 separates the 7 units of the suite that keep their whitespace (orig / full 0.36 to 0.557: a lone "is—" or "…" in a
 * tall bubble, long English in a narrow one; all on ja-fix and ja-b1 p104) from the ~480 that fill (0.624 up). The gap between the nearest
 * fail (ja-fix p4 "Geez♥ Making such…") and the nearest pass (korean-116 p2 "And all you can…") is 12% wide and holds no unit, so the
 * cut-off sits in its middle, 6% from either side (measured with whole words first, as `layOut` sizes).
 */
export const fillSize = (full: number, orig: number, fill = 0.95, small = 0.59): number | undefined => (orig >= small * full ? fill * full : undefined);

/**
 * Breathing room (px) between lettering and a bubble's outline: `share` of the bubble's smaller side, at least 6 px and at
 * most 36. A short text in a narrow bubble (its few short lines) gets 4.5% of the widest row where that is less than 6 px:
 * a column's whole width is what such a bubble has, and 6 px each side was a fifth of a 60 px one.
 */
export const airFor = (share: number, smaller: number, widest: number, short = false): number =>
  Math.min(36, Math.max(short ? Math.min(6, 0.045 * widest) : 6, share * smaller));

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

/** The layout near `size`: a slightly smaller size can break into much better lines (a one-word middle line at the
 * larger one), so every step down is charged (9000 per 100% of size) and the cheapest total wins. Without it the Spanish and
 * Korean pages (37 units) get taller, narrower stacks that touch the outline of a wide oval (crops in REPORT.md). */
export function settle(at: (size: number) => Layout | null, size: number): Layout | null {
  const stepCost = 9000;
  let best: Layout | null = null, score = Infinity;
  for (const r of [1, 0.94, 0.88, 0.82]) {
    const l = at(size * r);
    if (l && l.cost + stepCost * (1 - r) < score) { best = l; score = l.cost + stepCost * (1 - r); }
  }
  return best;
}

/** A measured room, as `spanRegion` takes it: see `Interior` in clean.ts. `shape`: kept for layout only. */
export type Rows = { y0: number; step: number; spans: [number, number][]; shape?: true };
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

/** `rooms` (a unit each, `undefined`: none) with the rooms that share pixels cut apart between their units' seeds (`partition`): the
 * flood of one balloon runs through a neck into its neighbour's box, and their lettering must not meet. */
export function apart(rooms: (Rows | undefined)[], seeds: [number, number][]): (Rows | undefined)[] {
  const group = rooms.map((_, i) => i), root = (i: number): number => (group[i] === i ? i : (group[i] = root(group[i]!)));
  const touch = (a: Rows, b: Rows) => a.spans.some(([l, x], i) => { const s = l < x ? spanAt(b, a.y0 + (i + 0.5) * a.step) : undefined; return !!s && Math.min(x, s[1]) > Math.max(l, s[0]); });
  rooms.forEach((a, i) => rooms.forEach((b, j) => { if (j > i && a && b && root(i) !== root(j) && touch(a, b)) group[root(j)] = root(i); }));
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
