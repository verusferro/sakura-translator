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
      const match = /^([A-Za-z][a-z]{6,})([^\p{L}\s]*)$/u.exec(part);
      if (!match || (!(open && k === 0 && token === part) && /^[A-Z]/.test(part))) return part; // "Setatoki-sensei" is a name even at a sentence's start
      const word = match[1]!;
      let result = "", letters = 0;
      for (const ch of hyphenateSync(word)) {
        if (ch !== "\u00ad") { result += ch; letters++; }
        else if (letters >= 3 && word.length - letters >= 3) result += ch;
      }
      // ponytail: a balanced emergency cut is not always syllabic; use a compound-aware dictionary if that matters.
      if (result === word && word.length >= 8) { const cut = Math.floor(word.length / 2); result = word.slice(0, cut) + "\u00ad" + word.slice(cut); }
      return result + match[2];
    }).join("");
  }).join("");
}

/** The room a block of text has, centred on (cx, cy). `half(y0, y1)` = the largest half-width available to a line whose
 * ink covers image rows y0..y1 (0 when the shape has no room there). A measured interior (`spanRegion`) can also say
 * where its midline runs over some rows (`mid`) and give the same shape with the lines' common axis moved (`axis`). */
export type Region = { cx: number; cy: number; top: number; bottom: number; half(y0: number, y1: number): number; mid?(y0: number, y1: number): number; axis?(cx: number): Region; air?: number };
/** `cost`: how unlike a well-balanced stack the breaks are (0 = ideal); comparable across sizes. `cut`: a word is broken. */
export type Layout = { size: number; lines: string[]; w: number; h: number; cost: number; cut?: boolean };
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
 * fits). */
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
  const best = Math.max(0, ...tries.map((t) => t.fit.size));
  return tries.find((t) => t.fit.size >= best * (1 - tie)) ?? null;
}

/** A measured interior, as `spanRegion` takes it: see `Interior` in clean.ts. */
/** `shape`: kept for layout only (the paper is not flat, see `bubbleInterior`); the erase never painted it. */
export type Rows = { y0: number; step: number; spans: [number, number][]; shape?: true };
const spanAt = (r: Rows, y: number): [number, number] | null => { const s = r.spans[Math.floor((y - r.y0) / r.step)]; return s && s[1] > s[0] ? s : null; };
const flatArea = (r: Rows) => r.spans.reduce((n, [l, x]) => n + Math.max(0, x - l), 0) * r.step;

/**
 * Which interiors are one balloon, as index groups (each ascending, ordered by first member). A cloud balloon's lobes
 * are detected as separate bubbles and each interior is cut at its own detector box, so lobes of one balloon share the
 * pixels where their boxes overlap; two balloons never share any (an outline lies between). Interiors sharing at least
 * `share` of the smaller one's area are joined, transitively.
 */
export function balloons(rows: (Rows | undefined)[], share = 0.1): number[][] {
  const parent = rows.map((_, i) => i), root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  const common = (a: Rows, b: Rows) => {
    let n = 0;
    for (const [i, [l, r]] of a.spans.entries()) {
      const t = r > l ? spanAt(b, a.y0 + i * a.step) : null;
      if (t) n += Math.max(0, Math.min(r, t[1]) - Math.max(l, t[0])) * a.step;
    }
    return n;
  };
  const areas = rows.map((r) => r ? flatArea(r) : 0);
  rows.forEach((a, i) => rows.forEach((b, j) => {
    if (j > i && a && b && areas[i]! > 0 && areas[j]! > 0 && common(a, b) >= share * Math.min(areas[i]!, areas[j]!)) parent[root(j)] = root(i);
  }));
  const groups = new Map<number, number[]>();
  rows.forEach((_, i) => {
    const key = root(i), group = groups.get(key);
    if (group) group.push(i); else groups.set(key, [i]);
  });
  return [...groups.values()].sort((a, b) => a[0]! - b[0]!);
}

/**
 * The units of one balloon (see `balloons`) each lay their English out in their own interior, and those overlap where the
 * detector boxes of the lobes do. Every shared pixel goes to the interior whose centroid is nearest, so the parts are
 * disjoint (no line of one unit can touch a line of another) and each unit keeps the lobe its own lettering sits in. A
 * span is one run: a row keeps the longest run its unit owns, and a unit that would keep nothing keeps its whole interior.
 * A flat interior outranks a layout-only `shape` one: where they overlap the pixels stay with the flat one, whose English
 * was laid out there before the other lobe had a measured interior at all.
 */
export function splitRows(list: Rows[]): Rows[] {
  const seeds = list.map((r) => {
    let w = 0, sx = 0, sy = 0;
    r.spans.forEach(([l, x], i) => { if (x > l) { w += x - l; sx += ((x - l) * (l + x)) / 2; sy += (x - l) * (r.y0 + (i + 0.5) * r.step); } });
    return [sx / w, sy / w] as const;
  });
  const dist = (j: number, x: number, y: number) => (x + 0.5 - seeds[j]![0]) ** 2 + (y - seeds[j]![1]) ** 2;
  // an interior measured as flat (the erase's own) outranks one kept for layout only: the shared pixels are the flat one's
  const rank = (j: number) => (list[j]!.shape ? 0 : 1);
  return list.map((r, k) => {
    const spans = r.spans.map(([l, x], i): [number, number] => {
      const y = r.y0 + (i + 0.5) * r.step, rivals = list.flatMap((o, j) => { const s = j === k ? null : spanAt(o, y); return s ? [{ j, s }] : []; });
      let best: [number, number] = [0, 0], from = -1;
      for (let px = l; px <= x && x > l; px++) {
        const own = px < x && rivals.every(({ j, s }) => px < s[0] || px >= s[1] || rank(k) > rank(j) || (rank(k) === rank(j) && (dist(k, px, y) < dist(j, px, y) || (dist(k, px, y) === dist(j, px, y) && k < j))));
        if (own) { if (from < 0) from = px; } else if (from >= 0) { if (px - from > best[1] - best[0]) best = [from, px]; from = -1; }
      }
      return best;
    });
    return flatArea({ ...r, spans }) > 0 ? { ...r, spans } : r;
  });
}

/**
 * The units of one balloon (see `balloons`) as one room: each row is the hull of the runs its units have there. A row whose
 * runs do not touch (the gap is the outline: a notch, a pinched rim) keeps its longest run; null when more than `gaps` of
 * the rows have one (the lobes of a peanut balloon side by side: no block fits across them) or the units' rows are not
 * sampled alike.
 */
export function joinRows(list: Rows[], gaps = 0.1): Rows | null {
  const step = list[0]!.step;
  if (list.some((r) => r.step !== step)) return null;
  const y0 = Math.min(...list.map((r) => r.y0)), y1 = Math.max(...list.map((r) => r.y0 + r.spans.length * step)), spans: [number, number][] = [];
  let split = 0;
  for (let y = y0 + step / 2; y < y1; y += step) {
    const runs = list.flatMap((r) => { const s = spanAt(r, y); return s ? [s] : []; }).sort((a, b) => a[0] - b[0]);
    const joined: [number, number][] = [];
    for (const [l, x] of runs) {
      const last = joined.at(-1);
      if (last && l <= last[1]) last[1] = Math.max(last[1], x); else joined.push([l, x]);
    }
    if (joined.length > 1) split++;
    spans.push(joined.reduce<[number, number]>((a, r) => (r[1] - r[0] > a[1] - a[0] ? r : a), [0, 0]));
  }
  return split > gaps * spans.length ? null : { y0, step, spans, ...(list.every((r) => r.shape) && { shape: true as const }) };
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
        // a lone short word on a line ("time", "to") reads as an orphan unless the whole text is that short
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
    for (let k = 0, i = 0; k < L; k++) {
      let text = words[i]!;
      for (let j = i + 1; j < res.ends[k]!; j++) text += (joined[j] ? "" : " ") + words[j]!;
      if (joined[res.ends[k]!] === 1) text += "-";
      lines.push(text);
      width = Math.max(width, w.slice(i, res.ends[k]).reduce((a, b) => a + b, 0) + sp * joined.slice(i + 1, res.ends[k]).filter((v) => !v).length + (joined[res.ends[k]!] === 1 ? hyphen : 0));
      i = res.ends[k]!;
    }
    // a line costs a little (a one-word-per-line stack isn't free); a block shaped like the room (a wide oval takes a
    // squat stack, a tall box a tall one) beats a wide two-liner on a big bubble
    const cost = res.cost + 100 * L + 300 * Math.log(width / (L * line) / roomAspect) ** 2;
    if (!best || cost < best.cost) best = { size, lines, w: width, h: L * line, cost, cut: res.ends.slice(0, -1).some((e) => joined[e] === 1 || joined[e] === 3) };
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

/** Largest size in [min, max] at which `at` fits (feasibility is monotone in size), or null if even `min` doesn't. Where
 * that takes a cut word, whole words win if they fit at `keep` (70%) of that size or more: a hyphen is for words that
 * can't fit. */
export function largest(at: (size: number) => Layout | null, min: number, max: number, keep = 0.7): Layout | null {
  const cut = search(at, min, max);
  if (!cut?.cut) return cut;
  return search((s) => { const l = at(s); return l && !l.cut ? l : null; }, Math.max(min, cut.size * keep), cut.size) ?? cut;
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
 * (`orig`, in the English size it maps to) is clearly small for the bubble, under `small` of `full`: then undefined, and
 * the caller keeps the whitespace the original had.
 */
export const fillSize = (full: number, orig: number, fill = 0.95, small = 0.6): number | undefined => (orig >= small * full ? fill * full : undefined);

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
 * larger one), so every step down is charged (`stepCost` per 100% of size) and the cheapest total wins. */
export function settle(at: (size: number) => Layout | null, size: number, stepCost = 3500): Layout | null {
  let best: Layout | null = null, score = Infinity;
  for (const r of [1, 0.94, 0.88, 0.82]) {
    const l = at(size * r);
    if (l && l.cost + stepCost * (1 - r) < score) { best = l; score = l.cost + stepCost * (1 - r); }
  }
  return best;
}
