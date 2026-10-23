// Scanlator-style lettering for one text unit: where lines may go (the bubble's shape) and where they break.
// Pure geometry + dynamic programming, no DOM: the caller supplies text widths, so the content script and `bun test`
// share it. All lengths are image pixels; text widths are per 1 px of font size (layout scales linearly).
import { hyphenateSync } from "hyphen/en-us";

/** Discretionary English breaks, never names, stutters or existing compounds. Keep at least three letters at either end. */
export function englishBreaks(text: string): string {
  return text.split(/(\s+)/).map((token) => {
    const match = /^([a-z]{8,})([.,!?…]*)$/.exec(token);
    if (!match) return token;
    const word = match[1]!;
    let result = "", letters = 0;
    for (const ch of hyphenateSync(word)) {
      if (ch !== "\u00ad") { result += ch; letters++; }
      else if (letters >= 3 && word.length - letters >= 3) result += ch;
    }
    return result + match[2];
  }).join("");
}

/** The room a block of text has, centred on (cx, cy). `half(y0, y1)` = the largest half-width available to a line whose
 * ink covers image rows y0..y1 (0 when the shape has no room there). A measured interior (`spanRegion`) can also say
 * where its midline runs over some rows (`mid`) and give the same shape with the lines' common axis moved (`axis`). */
export type Region = { cx: number; cy: number; top: number; bottom: number; half(y0: number, y1: number): number; mid?(y0: number, y1: number): number; axis?(cx: number): Region };
/** `cost`: how unlike a well-balanced stack the breaks are (0 = ideal); comparable across sizes. */
export type Layout = { size: number; lines: string[]; w: number; h: number; cost: number };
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
  return {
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

/** Exact DP: break `n` words into exactly `limits.length` lines, line k at most limits[k] wide, minimising squared
 * slack (relative to its limit) plus break penalties and a charge for one-short-word lines. null: doesn't fit. */
function breakLines(w: number[], sp: number, limits: number[], words: string[], joined: boolean[], hyphen: number): { ends: number[]; cost: number } | null {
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
        const width = pre[j]! - pre[i]! - (i && !joined[i] ? sp : 0) + (joined[j] ? hyphen : 0);
        if (width > lim) continue; // ending a discretionary fragment adds a hyphen; the next fragment can be narrower
        if (prev[i] === INF) continue;
        const slack = (lim - width) / lim;
        let c = prev[i]! + 1000 * slack * slack + (j < n ? breakCost(words, j - 1) : 0);
        if (joined[j]) c += 900; // prefer whole words whenever they fit at the same size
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

/** Centred ("balanced") layout of `text` at one font size, or null if it doesn't fit the region. */
export function layoutAt(text: string, m: Metrics, r: Region, size: number): Layout | null {
  const words: string[] = [], joined: boolean[] = [];
  for (const word of text.trim().split(/\s+/).filter(Boolean)) {
    word.split("\u00ad").forEach((part, i) => { words.push(part); joined.push(i > 0); });
  }
  if (!words.length) return null;
  const w = words.map((x) => m.measure(x) * size), sp = m.space * size, line = m.lh * size, hyphen = m.measure("-") * size;
  const room = r.bottom - r.top, roomAspect = (2 * r.half(r.cy - line / 2, r.cy + line / 2)) / room;
  let best: (Layout & { cost: number }) | null = null;
  for (let L = 1; L <= words.length && L * line <= room; L++) {
    const top = r.cy - (L * line) / 2, limits: number[] = [];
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
      if (joined[res.ends[k]!]) text += "-";
      lines.push(text);
      width = Math.max(width, w.slice(i, res.ends[k]).reduce((a, b) => a + b, 0) + sp * joined.slice(i + 1, res.ends[k]).filter((v) => !v).length + (joined[res.ends[k]!] ? hyphen : 0));
      i = res.ends[k]!;
    }
    // a line costs a little (a one-word-per-line stack isn't free); a block shaped like the room (a wide oval takes a
    // squat stack, a tall box a tall one) beats a wide two-liner on a big bubble
    const cost = res.cost + 100 * L + 300 * Math.log(width / (L * line) / roomAspect) ** 2;
    if (!best || cost < best.cost) best = { size, lines, w: width, h: L * line, cost };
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

/** Largest size in [min, max] at which `at` fits (feasibility is monotone in size), or null if even `min` doesn't. */
export function largest(at: (size: number) => Layout | null, min: number, max: number): Layout | null {
  const top = at(max);
  if (top) return top;
  let ok = at(min);
  if (!ok) return null;
  for (let lo = min, hi = max; hi - lo > 0.25; ) {
    const mid = (lo + hi) / 2, l = at(mid);
    if (l) { ok = l; lo = mid; } else hi = mid;
  }
  return ok;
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
