// Scanlator-style lettering for one text unit: where lines may go (the bubble's shape) and where they break.
// Pure geometry + dynamic programming, no DOM: the caller supplies text widths, so the content script and `bun test`
// share it. All lengths are image pixels; text widths are per 1 px of font size (layout scales linearly).
import { hyphenateSync } from "hyphen/en-us";
import { luma } from "./pixels";

// Every number here that decides something is a named constant with a doc comment, or carries `// not tuned: <reason>`. Reading the docs. "Mutation": fixtures/regress/layout-mutation.md (the phase-4 code, 50 suite pages: 21 ja-fix,
// the tuning set, and 29 others, the validation set, never tuned on; each number x0.9 and x1.1, a count -1 and +1, `off` where the rule can be switched off); "A+B/C+D pages": A ja-fix and B validation pages changed, of the C ja-fix
// and D validation pages that evaluate the number. "User -10% / +10%": his blind verdicts (fixtures/regress/judge/lm-<id>-minus / -plus, 3 pairs each, the three that changed most, phase-4 code) as "after better+preferred, before
// better+preferred": 'before' is the value in the code, so a before verdict is the value winning. His summary: no layout number loses on its own; ja-fix p8, p68 and p11 were broken under any value of these numbers (lettering crossing the outline, the parts of one
// balloon set much smaller than a block) and are fixed since phase 9 by `OUTLINE` and `BLOCK_OVER`, so their pairs judge those units, not the number; he weighs manhwa balloons (the Spanish and Korean validation pages) low. "Test": a test of test/typeset.test.ts or layer-join.test.ts that
// fails when the number moves by that mutation (none named: no test fails). Sizes, weights and counts have no pass or fail: for them there is no nearest pass / fail, only these results.

/**
 * Letters a discretionary English break keeps on each side of it (`englishBreaks`): a dictionary break with fewer than this at either end is dropped, so "expected" is ex-pect-ed, never "expe-cted". A count with no pass or fail: no
 * unit sits on either side of it (inherited, 0.3.1 01adb4b: 'at least three letters at either end'). Mutation, lead side: 2 letters changes 4+0/19+28 pages (6 parts), 4 letters 4+1 (6 parts); tail side: 2 letters 2+0 (3 parts),
 * 4 letters 5+0 (7 parts); every change is a hyphenation, none was shown to the user. Tests: "a long word with an accent breaks like any other, and keeps three letters on each side" (fails at 2), "short tall dialogue can form a
 * readable stack with discretionary English breaks" (fails at 2 and at 4) and "a long word joined to the next by a dash is hyphenated before the block shrinks to fit it whole" (fails at 2, and at 4 on the tail side).
 */
const BREAK_EDGE = 3;
/**
 * Letters a word needs before a discretionary break may cut it, as a letter plus this many lowercase ones less one (`BREAK_WORDS`: 7 letters and up). A shorter word is never split, however narrow the box. A count: the suite holds no
 * pair of words either side of it that decides anything. Mutation: 6 letters changes 1+0/21+29 pages (1 part), 8 letters 3+1 (4 parts), no break at all (off) 10+3 (20 parts); the changes are single hyphens, none shown to the user.
 * Tests: "short tall dialogue can form a readable stack with discretionary English breaks" (fails at 6 and 8 letters), "a long word joined to the next by a dash is hyphenated before the block shrinks to fit it whole" (fails at 6).
 */
const BREAK_WORD = 7;
/**
 * Letters from which a word the dictionary cannot break at all (a romanized name) gets the balanced cut at its middle (`englishBreaks`). A count with no pass or fail. Mutation: 7 letters changes 1+0/6+9 pages (1 part); 9 letters and off
 * (no emergency cut) change none of 15. No test pins it, no user pair.
 */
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
export type Region = { cx: number; cy: number; top: number; bottom: number; half(y0: number, y1: number): number; mid?(y0: number, y1: number): number; axis?(cx: number): Region; air?: number; body?: number };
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
 * The share of the roomiest row's half-width that the air kept off a measured interior's outline may take at most, so a narrow partition keeps at least half of its room for lettering (`spanRegion`). A guard of a degenerate case: in the band on
 * no page (±10% and off change none of the 21+28 pages that evaluate it), so no pair exists. Test: "the air margin cannot consume a narrow lobe" (fails with the cap off; ±10% fail no test).
 */
const SPAN_AIR_SHARE = 0.5;
/**
 * A notched room's body (`spanRegion`'s `body`): the rows around the widest whose width is at least `BODY` of it, when the outline steps in by at least `NOTCH` of the widest width between the body's edge row and the row outside it, on both sides
 * (a roof that steps up to the body and a leg that steps in under it: two lobes joined by a neck, or a body with a head and a tail). A room that narrows gradually (an egg, an oval, a tail's tip) has no notch and no body: the middle of its height is its centre.
 * Measured on the 414 measured rooms of the 59 suite pages (p9fix2): 13 have a step of 0.2 or more on both sides (`BODY` 0.75); of them only ja-fix p16 (the user's 'too much gap at top': steps 0.50 and 0.28) and zh-b1 p9 u0 (0.42, 0.50) have a body middle 5% or more
 * off the middle of their height (10.4% and 7.5%). Nearest pass 0.28 (+12%, p16's lower notch), nearest fail 0.22 (-12%, ja-fix p24 u5 and p23 u9: bodies 4.3% and 0% off): THIN, but no room between 0.22 and 0.28 moves anyway. `BODY` 0.85 finds the same two
 * candidates; `BODY_SHARE` then rules out zh-b1 p9's one-row body, so only p16 moves.
 * Tuned on ja-fix (p16); zh-b1 p9 is a validation page. The six eggs of ja-b1 p13/p37, zh-b1 p13/p125, ja-fix p11/p17 (the user's regressions of an earlier attempt that centred on where the first and last line fit) have steps of 0.22 or less on one side and under 0.05 on the other.
 * A one-case rule (on the suite only p16 moves): kept on the user's call after seeing p16 before and after (2026-10-30).
 */
const BODY = 0.75, NOTCH = 0.25;
/** The share of a room's rows (first to last row with room) its body must take: a lone wide row (a spike of the flood, a gap in the art) is no body. Of the 10 rooms with both notches (BODY 0.75, NOTCH 0.25), 9 take 0.57 or more (ja-fix p16 0.57, the rest 0.76 to 0.96), zh-b1 p9 u0, a ragged room, one row (0.005): the cut-off sits between, 56% under the nearest pass. */
const BODY_SHARE = 0.25;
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
  const w = spans.map(([l, r]) => Math.max(0, r - l)), widest = Math.max(0, ...w);
  let from = w.indexOf(widest), to = from;
  while (from > 0 && w[from - 1]! >= BODY * widest) from--;
  while (to < rows - 1 && w[to + 1]! >= BODY * widest) to++;
  const notched = from > first && to < last && to - from + 1 >= BODY_SHARE * (last - first + 1) && w[from]! - w[from - 1]! >= NOTCH * widest && w[to]! - w[to + 1]! >= NOTCH * widest;
  return {
    air,
    cx, cy, top: y0 + first * step, bottom: y0 + (last + 1) * step,
    ...(notched && { body: y0 + ((from + to + 1) / 2) * step }),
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
 * An outline's thickness as a share of the page width: how far lettering may run past a bubble's interior (`overflowBy`) before it
 * crosses the outline instead of touching it. Measured on the suite's own bubbles (the dark run beyond the measured interior's edge,
 * median per page, 56 pages of 15 works): 0.0023 over ja-fix (24 pages: 0.0016 to 0.0070; 3 px on a page 1280 wide), 0.0028 over the
 * works' medians (0.0009 to 0.0075). The user's verdicts (ja-fix): lettering that ran 6.5 px past the interior (0.0051: 'A better' p8, 'big
 * just to' p11, 'top-ranked' p8, a line is 2.2 times the outline) "crosses the balloon outline"; lines that ran 2.5 to 3 px past
 * (0.0020 to 0.0023: p8 'Yes—', 'Oh!?') were not mentioned. 0.002 is 13% under that pass (the median outline: the text stops inside
 * the outline's thickness) and 60% under the fail. Tuned on ja-fix; the other works' outlines are as thick or thicker, so they are never
 * crossed. (The earlier estimate was 1% of the page, four times the outline; a quarter of the interior's width bound first in every
 * bubble of the suite, so the 1% never acted and the text ran 5 to 7 px past the interior.)
 * Mutation: the phase-4 code had the 1% guess everywhere (`ts.overflow.page` 0.01: -10% 1+3/21+8 pages, +10% 0+1, off 19+8 (101 parts)); `OUTLINE` is new in phase 9, so no mutation of it was run on the suite. ±10% (0.0018, 0.0022) fails no test.
 * Test: "a narrow bubble overflows by at most a quarter of its width, an outline's thickness beyond its interior, and never into a neighbour" pins the cap, not this value. The user has not seen a pair of this number alone: his verdicts above are the
 * evidence.
 */
export const OUTLINE = 0.002;

/**
 * The share of a narrow bubble's width (plus the air on both sides) that its English may run past the interior on each side, so a quarter of the width in all (`overflowBy`). Size of a compromise, no pass or fail: ja-fix p23 and p7 (11.9 to
 * 15.3 px, 'condensed and hyphenated variants were rendered and rejected', 0.3.14 d3719f6) are the tuning pages; `OUTLINE` bounds it first on most bubbles since phase 9. Mutation: -10% changes 17+4/21+8 pages (51 parts), +10% 18+4 (47 parts), off
 * (a narrow room never widened) 20+8 (104 parts). User -10% (0.113): after 1+0, before 2+0; +10% (0.138): after 0+1, before 1+1 (ja-fix p17 and p24 went the current value's way at both, p8 'From what I see now' the lower value's at -10%, p10 the higher one's at +10%). Tests: "a narrow bubble
 * overflows by at most a quarter of its width, an outline's thickness beyond its interior, and never into a neighbour" (fails at ±10%).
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
 * How far a block may sit off the middle of its usable height, as a share of it, when the room is not shared (a tall narrow bubble: still reads as centred) and the default of `centred`. Size, no pass or fail (0.3.2 9b9e505: '±5% of the usable
 * height', tuned on ja-b1 p13 and zh-b1 p13: the left block was 51 px above the middle before). Mutation: `ct.reach.single` -10% (0.045) changes 12+6/21+13 pages (26 parts), +10% 12+7 (31 parts), off 17+6 (53 parts). Tests: `centred() maximises
 * size inside a 5% window, prefers the middle on near ties, and gives up when nothing fits` fails at ±10% (the default); `layOut` always passes its own value, so the call in content.ts is pinned by no test.
 */
export const REACH = 0.05;
/**
 * `centred`'s own numbers. `steps` candidate positions on each side of the middle (11 in all: steps of `reach` / 5, 1% of the height at 5%): mutation -1 changes 19+7/21+14 pages (60 parts), +1 18+7 (53 parts), off (one step) 19+7 (74 parts); user
 * -1: after 0+1, before 1+1; +1: after 1+1, before 0+1 (ja-fix p3 'why is the left text not centered vertically': before better). `tie` 0.03 (0.3.2: 'within 3% of the best size'): candidates within it of the largest size count as ties, the one
 * nearest the middle wins; mutation -10% changes 6+5/21+14 pages (16 parts), +10% 8+1 (11 parts), off (only the very largest) 20+12 (153 parts); test "a tall bubble's block is centred on its midline at the block's rows, near the middle of its height"
 * fails at -10%. `h0` 0.4: first guess of the block's height (share of the room) before the axis is settled: -10% 1+1/16+3 pages (2 parts), +10% 0+1 (1 part). `passes` 3 ('three passes settle it'): -1 3+3/21+13 pages (7 parts), +1 5+2 (9 parts), off
 * 21+12 (149 parts). `shrink` 0.8: a failed axis pass retries with a block 20% shorter: -10% 2+1/15+3 pages (3 parts), +10% 0+1 (1 part). No pass or fail exists for any of them; no ja-fix page decides `h0`, `shrink` or `passes` alone (at most 5 pages
 * of 21 move). No test fails at ±10% / ±1 for steps, h0, passes or shrink.
 */
const CENTRED = { steps: 5, tie: 0.03, h0: 0.4, passes: 3, shrink: 0.8 };
/** Where a tall narrow bubble's block goes. Candidates sit at fixed steps within `reach` of the middle of the usable
 * height (5% of it either way: the block still reads as centred) and, on a measured interior, are centred horizontally
 * on its midline over the rows each one covers (a tail or occluding art skews the centroid axis). Art over a bubble's
 * lower right pinches the rows there, so the size climbs steeply as the block rises: the largest candidate wins, and
 * of those within `tie` of its size the one nearest the middle. `fit` is the largest layout for a region (null: none
 * fits). Candidates whose layout cuts no word (`Layout.cut`) are all that count while there is one. */
export function centred(r: Region, fit: (r: Region) => Layout | null, reach = REACH, tie = CENTRED.tie): { region: Region; fit: Layout } | null {
  const room = r.bottom - r.top, steps = CENTRED.steps;
  // the middle of the room's whole height, unless a notched room's body (`spanRegion`) lies further off than a block may sit
  const middle = r.body !== undefined && Math.abs(r.body - (r.top + r.bottom) / 2) > reach * room ? r.body : (r.top + r.bottom) / 2;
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
  return pool.find((t) => t.fit.size >= best * (1 - tie)) ?? null;
}

const CONJ = /^(?:and|but|or|so|that|because|then|when|if|while|which|who|as)$/i;
const WEAK = /^(?:a|an|the|of|to|in|on|at|for|with|by|from|my|your|his|her|our|their|is|are|was|i|i'm|it|it's|and|or)$/i;
/**
 * Costs of a line break (`breakCost`, Koharu's penalties): after a comma, semicolon, colon or dash `comma` (cheap), before a conjunction `conj`, after an article, preposition or other weak word `weak` (dear), anywhere else `plain` (middling);
 * after a sentence end 0 is the reference. Weights against the other costs of `breakLines`, no pass or fail: the nearest cases are the lines that change with them. Mutation (phase-4 code): `comma` ±10% 0 of 43 pages (off: 0+2, 2 parts), `conj` ±10% 0 of 31
 * (off 1+4, 7 parts), `weak` -10% 1+2/21+29 pages (3 parts), +10% 1+3 (4 parts), off 8+10 (35 parts), `plain` -10% 2+3 (5 parts), +10% 0+1 (1 part). No user pair for them, no test fails at ±10%.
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
 * Weight of the squared length-share error when a sentence is cut across lobes or parts (`splitWords`), against `BREAK_COST`: a sentence end beats a conjunction break (0.3.17 47045af: ja-fix p47 22.2 / 18.5 px). One page decides it (tuning); not in
 * the 50-page replay (the pipeline cuts across lobes, the mutation pass did not replay it). Test: "a sentence that runs over two lobes is cut where a break is cheap, each part about its lobe's share of the letters" pins the cut, not this value:
 * ±10% fail no test.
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
 * The line costs of `breakLines`: `slack` weight of a line's unused width (squared share of its limit: how hard the dynamic programme prefers lines near the room's width), `joined` extra cost of ending a line at a discretionary break or a
 * heart-run cut ('prefer whole words whenever they fit at the same size'). Weights, no pass or fail. Mutation: `slack` -10% 2+1/21+29 pages (4 parts), +10% 2+3 (6 parts), off 10+19 (59 parts); `joined` -10% 1+0/19+27 pages (1 part), +10% 0 of 46,
 * off 5+1 (7 parts). No user pair, no test fails at ±10%.
 */
const LINE = { slack: 1000, joined: 900 };
/**
 * Lone words (`breakLines`): a one-word line under `len` letters ('time', 'to') is an orphan costing `cost`, unless the whole text is that short; a lone longer word on the last line of a text of more than `words` words costs `last`, one in the
 * middle (the text has more words than lines) `mid`. Weights and counts, no pass or fail. User `len` 5 -> 4 (lm-ts_line_orphan_len-minus): after 0+1, before 0+2; 5 -> 6: after 1+0, before 1+1 (the one 'after better' is ja-fix p68, a balloon `BLOCK_OVER`
 * decides). Mutation `len`: -1 changes 8+8/21+29 pages (22 parts), +1 3+4 (9 parts); `cost` -10% 2+1 (4 parts), +10% 1+2 (4 parts), off 8+19 (44 parts); `last` -10% 0+1 (1 part), +10% 0, off 0+4 (5 parts); `mid` -10% 3+0 (4 parts), +10% 4+1 (8 parts),
 * off 12+16 (46 parts); `words` -1 changes 0+1/21+29 pages (1 part), +1 none. No test fails at ±10% / ±1 for any of them.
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
        if (j - i === 1 && n > 1 && words[i]!.replace(/\W/g, "").length < ORPHAN.len) c += ORPHAN.cost;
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
 * The block costs of `stack` and the line band it measures. `band`: a line's width limit is the room's width over this share of the line height either side of its centre (0.47, so 94% of the pitch, not the whole of it): -10% changes 17+20/21+29 pages
 * (144 parts), +10% 17+21 (150 parts): the number that moves most pages. User -10% (0.423): after 0+1, before 1+0, both bad 1; +10% (0.517): after 0+1, either 1, before 0+1 (lm-ts_stack_band; no pair lost on its own; ja-b2 p18 'both bad' at
 * -10%). `lines`: cost per line, a one-word-per-line stack is not free: -10% 0+1/21+29 pages (1 part), +10% 0, off 2+4 (8 parts). `shape`: weight of ln(block aspect / room aspect)^2, a block shaped like its room beats a wide two-liner: -10% 0+2 (2 parts), +10% 0,
 * off 0+6 (7 parts). Weights, no pass or fail. Test: "a tall bubble's block is centred on its midline at the block's rows, near the middle of its height" fails at `band` -10%; none at ±10% of `lines` or `shape`.
 */
const STACK = { band: 0.47, lines: 100, shape: 300 };
/** `breaks`: 0 whole words, 1 also a run of hearts below its word, 2 also dashes and marks dropped below their word (see `layoutAt`). */
function stack(text: string, m: Metrics, r: Region, size: number, breaks: 0 | 1 | 2): Layout | null {
  const words: string[] = [], joined: number[] = []; // 0: space, 1: discretionary dash, 2: existing dash, 3: heart run (no mark), 4: run of marks dropped below its word (no mark)
  for (const word of text.trim().split(/\s+/).filter(Boolean)) {
    // Existing compound/name hyphens and dashes are safe breaks, but a stutter's one-letter prefix stays attached.
    const parts = word.replace(/(\p{L}{2,})-(?=\p{L}{2})/gu, "$1-\u200b").replace(/([—–])(?=\p{L})/gu, "$1\u200b").split(/([\u00ad\u200b])/); // not tuned: a stutter's one-letter prefix stays attached, a compound has two letters each side (0 pages move at ±1; off 2+5)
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
 * Size resolution (px) of the bisection for the largest size that fits: it stops when the bracket is under this, so a size is up to 0.25 px under the true largest fit (1.5% at 17 px). Resolution, no pass or fail: ±10% change no page of 50 (12 parts
 * move 0.13 px at most). No test, no user pair.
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
 * Mutation (phase-4 code): -10% (1.044) changes 6+2/19+24 pages (10 parts), +10% (1.276) 6+2 (9 parts), no whole-word preference (off) 16+24 (69 parts). User sets w10 (whole words at any size, 9 pairs: after better 1, before 3+2, either 3) and w14
 * (hyphenate a bit more often, 18 pairs: after 0+1, before 11+3, either 3). Test: "a word is hyphenated where whole words reach under WHOLE_FROM times the readable minimum, and left whole from there" fails at ±10%.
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
 * The most a roomy lobe may letter above its tightest sibling when the parts of a balloon share a size (`sharedSizes`): size, no pass or fail (0.3.11 c36564c; the book's peanut lobes fit at 1.2 to 1.4 times each other; the user's o0 / oinf verdicts
 * chose always-shared). Mutation: -10% (1.08) changes 12+2/21+29 pages (23 parts), +10% (1.32) 8+1 (12 parts), off (unbounded) 8+1 (13 parts). Test: "the lobes of a balloon share a size, but a roomy lobe is not cut below 1.2x the tight one" fails at ±10%.
 */
const SHARED_RATIO = 1.2;
/**
 * A part this much smaller than the next smallest, among three parts or more, does not hold the others to its size (`tightest`): the others agree with each other and it is a fragment
 * (a drawn sound effect on the edge of a balloon, a word in a sliver of paper), not a lobe. Of the 5 balloons of three parts or more on the suite, the lockbox and the Jump pages
 * (lobes of the book's peanuts, the Chainsaw Man p37 balloon, the rooms of es-8 p7), smallest over second smallest is 0.98, 0.88, 0.78, 0.69 and 0.44 (es-8 p7 'HAA Aah…' beside 'Agh. Darn it.'
 * and 'It's more than just the wound.': 12.7, 28.6 and 33.2 px, where the two big parts were held to 15.2 px, 53% and 46% of their own). Nearest pass 0.69 (Chainsaw Man p37, 25% above the cut-off), nearest fail 0.44
 * (20% below): a gap of one balloon either side. The ratio over two parts cannot say which is the fragment (2.3 times and over is common among the lobes of two: 'Sorry, let me…' and '!!!'), so two parts are never split. Not tuned: no ja-fix page
 * has three parts; validation (ja-689426, Chainsaw Man, es-8). Test: layer-join.test.ts "a fragment in a sliver of paper does not hold the other parts of its balloon to its size" and typeset.test.ts "sharedSizes".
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
 * The two numbers of `fillSize`: `FILL` the share of the largest size that fits that a filling unit takes, `FILL_SMALL` the share of it under which the source lettering keeps its whitespace instead. Their evidence is the doc of `fillSize`; the results:
 * FILL 0.95: 21+29 of 21+29 pages change at 0.855 (475 parts) and at 0.9975 (454 parts), at 1.0 (448 parts); user (older sets, current vs smaller): fill75 (0.75-ish, 25 pairs): after 1+5, before 1+2, either 16; fill80air (smaller with more air in tall bubbles,
 * 25 pairs): after 0+1, before 7+2, either 15. FILL_SMALL 0.59: -10% (0.531) changes 0 of 50 pages, +10% (0.649) 1+2 (5 parts), off 2+2 (5 parts); no page within 6% of it. Test: "size rule: fill at 0.95 of the largest fit, unless the source lettering is under 0.59
 * of it" fails at ±10% of both.
 */
const FILL = 0.95, FILL_SMALL = 0.59;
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
export const fillSize = (full: number, orig: number, fill = FILL, small = FILL_SMALL): number | undefined => (orig >= small * full ? fill * full : undefined);

/**
 * The numbers of `airFor`: `max` most air (px) between lettering and the outline, `min` the least, `narrow` the share of the widest row a short text in a narrow bubble keeps where that is under `min`. Sizes, no pass or fail. `max` 36 decides only above
 * 360 px on the smaller side (0.1; 600 px at 0.06, 900 px at 0.04): mutation -10% 0+7/21+28 pages (16 parts), +10% 0+5 (8 parts), off 0+5 (8 parts), validation pages only. `min` 6: user -10% (5.4): after 2+0, before 1+0; +10% (6.6): after 1+0, before 2+0
 * (lm-ts_air_floor: ja-fix p68 and p8 went the lower value's way at -10%, p3 the current one's; p8's note: 'the T of "from what" touches the border'; at +10% p8 went the higher value's way, p3 and p7 the current one's); mutation -10% 6+1/21+28 pages (13 parts), +10% 10+2 (19 parts), off 14+3 (31 parts). `narrow` 0.045 (0.3.12 75eaa5e: 'Catch your breath.'
 * ja-fix p23, 11.7 to 12.6 px): ±10% and off change no page of the 31 that evaluate it. Test: "a short text in a narrow bubble may sit closer to the outline than the 6 px floor, other text may not" fails at ±10% of all three.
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
 * Air off a measured bubble's outline (`regionOf`): the share of its smaller side, then clamped to 6..36 px by `airFor` (decides for bubbles 60 to 360 px across). Size, no pass or fail (0.3.0 cf26ace, no page recorded). Mutation (phase-4 code): -10% (0.09) changes
 * 1+14/21+29 pages (69 parts), +10% (0.11) 2+15 (64 parts): mostly validation pages. User -10%: after 0+2, before 0+1 (es-120 p2 and es-121 p1 went the lower value's way, korean-116 p3 the current one's); +10%: before 0+1, both bad 2 (ja-fix p26, p39: bad for reasons
 * outside the number: the list that should be rows, an unclear sfx; korean-116 p3 the current value). No test fails at ±10%. Not moved: the user's summary, no layout number loses on its own.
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
 * `settle`'s numbers: `cost` the price of a smaller size per 100% of size given up (9000: a 6% step costs 540 against the stack cost), `steps` the sizes tried near the asked one (6%, 12%, 18% smaller). Why: without it the Spanish and Korean pages (37 units) get
 * taller, narrower stacks that touch the outline of a wide oval. Weights and steps, no pass or fail; every change is on validation pages (ja-fix has no unit it moves: 0 of the 15 ja-fix pages that evaluate it), so none may move on them. Mutation: `cost`
 * -10% changes 0+5/15+23 pages (7 parts), +10% 0+3 (3 parts), off 0+14 (37 parts), 0 (none charged) 4+18 (110 parts); step 0.94: -10% 0+12 (29 parts), +5% 0+11 (35 parts); 0.88: -10% 0+7 (8 parts), +10% 0+13 (30 parts); 0.82: -10% 0+2 (2 parts), +10% 0+7
 * (9 parts). User, step 0.94 -10% (0.846): before 0+3 (all three); +5% (0.987): before 0+3: the current value won all 6 pairs. Step 0.88 -10% (0.792): after 0+1, before 0+2; +10% (0.968): after 0+1, before 0+2. No test fails at ±10%.
 */
const SETTLE = { cost: 9000, steps: [1, 0.94, 0.88, 0.82] as const };
/** The layout near `size`: a slightly smaller size can break into much better lines (a one-word middle line at the
 * larger one), so every step down is charged (9000 per 100% of size) and the cheapest total wins. Without it the Spanish and
 * Korean pages (37 units) get taller, narrower stacks that touch the outline of a wide oval (crops in REPORT.md). */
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
/**
 * The ring round lettering set over rebuilt art is drawn in the surface's colour `bg` only where that contrasts with the fill `fg`: at least this many luma levels (0-255). Under it the surface colour is the ground round the box the lettering stands in, not what
 * the English sits on (Spy x Family p11 unit 8: black lettering, ring (13,13,13) taken from the black ground round a white caption, so the English that overflowed onto the ground had no outline and its last word was lost), and the ring is the opposite of the fill.
 * Over the 212 units with a hard-edged outline in the phase 8 records (suite, Jump, lockbox) the fill/ring luma differences run 5 (Spy p3 logo), 9 (Spy p11 unit 8), 22 (es-114 p5 'Read it before:'), then 63 (ja-689426 p12), 67, 68, 69...:
 * nearest not drawn 22 (-45%), nearest drawn 63 (+58%). Tuned on none. Test: typeset.test.ts "the ring of lettering over art is the surface colour only where it contrasts with the fill".
 */
export const RING_CONTRAST = 40;
const lum = (c: readonly number[]) => luma(c[0]!, c[1]!, c[2]!);
/** The colour of the ring round `fg` lettering on a surface `bg`: `bg` where it contrasts (`RING_CONTRAST`), else white round dark lettering and black round light. */
export const ringColour = (bg: readonly number[], fg: readonly number[]): number[] => Math.abs(lum(bg) - lum(fg)) >= RING_CONTRAST ? [...bg] : lum(fg) < 128 ? [255, 255, 255] : [0, 0, 0];
