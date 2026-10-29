// Cutting long webtoon strips into chunks without slicing through speech bubbles.
// Works on raw RGBA (ImageData.data in the extension, sharp raw output in the spike).

type Pixels = Uint8Array | Uint8ClampedArray;

/** A row is flat, part of a gutter, when its luminance spread (max - min over every 2nd pixel) is at most this: it tolerates JPEG ringing
 * and a faint gradient, not art. Over the 863,280 rows in the 720 cut windows of the 184 pages taller than 3100 px (13 works), the 845 flat
 * runs long enough to be gutters include 148 whose widest row is exactly 12: nearest pass 12 (0%, korean/ko-strip-116/003.jpg
 * y 7904), nearest fail 13 (8%, same page y 2461). THIN: 11 and 13 move a cut on 52 and 47 of the 184 pages, gutter for gutter; do not move it
 * without ja-fix evidence plus a validation check. Tuning: none, no ja-fix page (1807-1808 px) is ever cut. Mutation (OCR sweep): -10% and
 * +10% change at least 25 of 322 and 13 of 310 pages, truth gate 1 and 0 of 40; off 4 of 40, slightly worse. */
const GUTTER_TOL = 12;
/** A flat run is a gutter from this many rows: a thin white rule or an outline's own rows are not. Over the 1331 flat runs in the same windows
 * 27 are 8 rows long and 12 are 7: nearest pass 8 (0%, stop-smoking/es-116/001.jpg y 6996), nearest fail 7 (12%, stop-smoking/es-116/002.jpg
 * y 2214). THIN on the pass side: 7 and 9 move a cut on 4 and 14 pages; do not move it without ja-fix evidence plus a validation check.
 * Tuning: none (ja-fix is never cut). Mutation: -1 and +1 change at least 1 of 88 and 4 of 73 pages (a dot run better, a '¡' lost), truth 0 of 40. */
const GUTTER_MIN_RUN = 8;

/** Middle rows of runs of visually flat rows (panel gutters). */
export function gutterRows(rgba: Pixels, width: number, height: number, minRun = GUTTER_MIN_RUN, tol = GUTTER_TOL): number[] {
  const out: number[] = [];
  let runStart = -1;
  for (let y = 0; y <= height; y++) {
    let flat = false;
    if (y < height) {
      let lo = 255, hi = 0;
      for (let x = 0, i = y * width * 4; x < width; x += 2, i += 8) {
        const l = (rgba[i]! * 77 + rgba[i + 1]! * 150 + rgba[i + 2]! * 29) >> 8;
        if (l < lo) lo = l;
        if (l > hi) hi = l;
      }
      flat = hi - lo <= tol;
    }
    if (flat && runStart < 0) runStart = y;
    if (!flat && runStart >= 0) {
      if (y - runStart >= minRun) out.push((runStart + y) >> 1);
      runStart = -1;
    }
  }
  return out;
}

/** A pixel is dark, an outline or lettering stroke, below this luminance: it makes the dark run and the walls of the two tests below. A pixel
 * value has no nearest pass or fail (every value occurs), so it is judged per row: of the 274,897 rows in the 227 quiet-row windows of the 184
 * validation pages, the walled flag flips at 90 on 6,351 (2.3%) and at 110 on 6,091 (2.2%): nearest pass 90 (stop-smoking/es-116/016.jpg
 * y 2908), nearest fail 110 (stop-smoking/es-114/009.jpg y 7686). THIN: 90 and 110 move the plan on 29 and 31 pages; do not move it without
 * ja-fix evidence plus a validation check. Tuning: none (ja-fix is never cut). Mutation: -10% and +10% change at least 7 and 12 of 110 pages, truth
 * 0 of 40, mostly noise (one '...?' better, one title garbled); off at least 29 of 110. */
const WALL_DARK = 100;
/** A luminance step above this between neighbours in a row is an edge; among rows that are not walled the one with fewer edges is the cut.
 * It is a tie-break, never a veto. A step has no nearest pass or fail, so per row: 54 and 66 change the edge count of 78% and 76% of the
 * 274,897 rows and move the chosen cut on 68 and 69 of the 184 pages (stop-smoking/es-115/008.jpg y 6649 vs 6628 at 54,
 * stop-smoking/es-114/009.jpg y 2886 vs 2850 at 66), always to a quiet row nearby. THIN: do not move it without ja-fix evidence plus a validation
 * check. Tuning: none (ja-fix is never cut). Mutation: -10% and +10% change at least 23 and 28 of 110 pages, no clear gain; off truth 1 of 40. */
const EDGE_STEP = 60;
/** A row whose longest dark run is at least this share of the page width is an outline's own row (the top or bottom of a balloon, a panel
 * border) and is walled: never a cut. Over the 274,897 rows: nearest pass 0.2000 (0%, korean/ko-strip-116/003.jpg y 4676),
 * nearest fail 0.19995 (0.02%, books/ja-b2/002.jpg y 4797), and 0.1997 (0.2%) beside a chosen cut (books/ja-b2/037.jpg
 * y 2211). THIN: 0.18 and 0.22 move a cut on 17 and 16 pages, mostly a few px inside art; do not move it without ja-fix evidence plus a
 * validation check. Tuning: none (ja-fix is never cut). Mutation: -10% (0.18) was better on 4 of 6 looked-at crops (ellipsis dots, a final
 * period), 2 neutral, 0 of 40 truth; of 7 cut pairs I looked at, 4 sit in art both ways and 3 (book) slice art or lettering both ways, so the
 * plan itself is no better. Left: no ja-fix evidence. */
const WALL_RUN = 0.2;
/** A row between its first and last dark pixel is a balloon interior only if that stretch is at least this many px wide (see WALL_WHITE_SHARE);
 * a narrower one is a gap between two marks. Among the rows that are at least half white (129,477 pass, 995 fail): nearest pass 60 (0%,
 * stop-smoking/es-114/010.jpg y 7861), nearest fail 59 (1.7%, korean/ko-strip-116/002.jpg y 21767), 25 px (58%) beside a
 * chosen cut (es-strip/es-118/004.jpg y 25484). THIN: 54 moves no plan, 66 moves 2 pages: es-121/1.jpg y 24412 to 25061
 * clears two sfx, korean/ko-strip-116/002.jpg y 21754 to 21678 crosses an sfx either way; do not move it without ja-fix
 * evidence plus a validation check. Tuning: none (ja-fix is never cut). Mutation: -10% 0 of 23 pages, +10% at least 1 of 25 (pink sfx read better, a '¡'
 * lost, a sentence garbled), truth 1 of 40; off at least 19 of 110. */
const WALL_SPAN = 60;
/** A pixel is white, paper, at or above this luminance. Per row, as for WALL_DARK: the walled flag flips at 180 on 16,280 of the 274,897 rows
 * (5.9%) and at 220 on 29,069 (10.6%): nearest pass 220 (es-strip/es-118/001.jpg y 21872), nearest fail 180
 * (korean/ko-strip-116/001.jpg y 16819). THIN: 180 and 220 move the plan on 32 and 30 pages; do not move it without ja-fix
 * evidence plus a validation check. Tuning: none (ja-fix is never cut). Mutation: -10% and +10% change at least 5 and 11 of 110 pages, truth 0 of 40;
 * +10% loses a '。' and mangles '金艮玉'. */
const WALL_WHITE = 200;
/** The stretch between the first and last dark pixel of a row is a balloon interior, and the row walled, when at least this share of it is
 * white (the outline or the lettering stands on both sides of paper). Over the 246,797 rows with a stretch of 60 px or more (129,477 pass,
 * 117,320 fail): nearest pass 0.5000 (0%, korean/ko-strip-116/003.jpg y 5120), nearest fail 0.49987 (0.03%,
 * books/ja-b2/034.jpg y 2416), 0.4996 (0.1%) beside a chosen cut (books/ja-b2/028.jpg y 2359). THIN: 0.45 and 0.55
 * move the plan on 28 and 32 pages; do not move it without ja-fix evidence plus a validation check. Tuning: none (ja-fix is never cut).
 * Mutation: -10% and +10% change at least 7 of 91 and 12 of 96 pages, truth 0 of 40 (ellipsis and kana better, a 'V' invented on an sfx); off at least 19 of 100. */
const WALL_WHITE_SHARE = 0.5;
/** A row within this many rows of a walled row is never a cut, so the cut never grazes an outline; it is also the margin quietRow scans beyond
 * [from, to). Of the 227 hard cuts the nearest walled row lies 7 rows away on 79 (35%), 8 to 12 on 28, over 12 on 100, none on 2, and 18 sit on a
 * walled row because every row of the window is walled: nearest pass a row 6 away (0%, korean/ko-strip-116/003.jpg y 5726),
 * nearest fail the cut 7 away (17%, same page y 5727). THIN on the pass side: 5 and 7 move a cut on 55 and 51 pages by a pixel or a few; do not
 * move it without ja-fix evidence plus a validation check. Tuning: none (ja-fix is never cut). Mutation: -1 and +1 change at least 16 and 13 of 110 pages,
 * truth 0 and 1 of 40, mixed ('¡' and a colon dropped, a leaked 'latin' label removed). */
const CUT_MARGIN = 6;

/**
 * The row of [from, to) least likely to slice a bubble, nearest `want` on a tie. A row inside a bubble is nearly as quiet
 * as a gutter, so quiet alone picks it; what marks it is a stretch of mostly white between dark walls (the outline, or
 * the lettering of a row through a line of text) or a long dark run (an outline's own row): such rows lose to any row without one, art included, then rows with
 * fewer strong edges win. A true gutter has neither.
 */
export function quietRow(rgba: Pixels, width: number, from: number, to: number, want: number, margin = CUT_MARGIN): number {
  const height = rgba.length / 4 / width, lo = Math.max(0, from - margin), hi = Math.min(height, to + margin), walled: number[] = [], edges: number[] = [];
  const lum = new Uint8Array(width);
  for (let y = lo; y < hi; y++) {
    let first = -1, last = -1, e = 0, run = 0, longest = 0;
    for (let x = 0, i = y * width * 4; x < width; x++, i += 4) {
      lum[x] = (rgba[i]! * 77 + rgba[i + 1]! * 150 + rgba[i + 2]! * 29) >> 8;
      if (lum[x]! < WALL_DARK) { if (first < 0) first = x; last = x; longest = Math.max(longest, ++run); } else run = 0;
      if (x && Math.abs(lum[x]! - lum[x - 1]!) > EDGE_STEP) e++;
    }
    let white = 0;
    for (let x = Math.max(first, 0); x <= last; x++) white += +(lum[x]! >= WALL_WHITE);
    walled.push(longest >= WALL_RUN * width || (last - first >= WALL_SPAN && white >= WALL_WHITE_SHARE * (last - first + 1)) ? 1 : 0);
    edges.push(e);
  }
  // a cut row must also keep `margin` px clear of such rows, so it never grazes an outline
  let best = want, bestCost: [number, number] = [Infinity, Infinity];
  for (let y = from; y < to; y++) {
    let w = 0, e = 0;
    for (let k = Math.max(lo, y - margin); k <= Math.min(hi - 1, y + margin); k++) { w = Math.max(w, walled[k - lo]!); if (k === y) e = edges[k - lo]!; }
    if (w < bestCost[0] || (w === bestCost[0] && (e < bestCost[1] || (e === bestCost[1] && Math.abs(y - want) < Math.abs(best - want))))) { best = y; bestCost = [w, e]; }
  }
  return best;
}

/** Height of a chunk, the unit `detectChunk` tiles (a target, not a threshold: it has no nearest pass or fail, so no crops; synthetic test:
 * test/rules-strip.test.ts "chunks: ..."). It matches the 2500 px slices of the spike's source site (PLAN.md); no measurement found a
 * better one. It is unrelated to background.ts `WINDOW` (16384 px: how much of the image one canvas decodes and one analysis takes) and
 * `OVERLAP`: every window is chunked on its own from row 0. 2250 and 2750 move a cut on 142 and 138 of the 184 pages (every page with a cut).
 * Tuning: none (ja-fix is never cut). Mutation: -10% and +10% change at least 57 and 55 of 619 pages, truth 4 and 2 of 40, mixed ('AUNQUE' to
 * 'AONQUE', spacing and '!!' fixed). */
const CHUNK_TARGET = 2500;
/** How far from the target a gutter may lie to be used, exclusive: a strip at most CHUNK_TARGET + this tall is not cut. A gutter inside it
 * wins over any quiet row; none inside, the cut is the quietest row of the window. Of the 720 cuts 493 use a gutter and 38 of those lie 540 or
 * more from the target; nearest pass 599 (0.2%, es-strip/es-114/002.jpg y 31143; 598 in korean/ko-strip-116/001.jpg
 * y 6943), nearest fail a gutter exactly 600 away (0%, es-strip/es-120/001.jpg y 3100 for a target of 2500), then 604 and 613; 25 of
 * the 227 quiet cuts have one between 600 and 660. THIN: 540 and 660 move the plan on 47 and 54 pages. The six 540 pairs I looked at swap a
 * gutter for a quiet row in art, none better; do not move it without ja-fix evidence plus a validation check. Tuning: none (ja-fix is never
 * cut). Mutation: -10% and +10% change at least 18 and 26 of 619 pages, truth 1 and 2 of 40, mostly neutral (a final '。' gained). */
const CHUNK_SLACK = 600;

/**
 * Chunk boundaries [0, c1, ..., height]: cut at the gutter nearest `target` px after the previous cut; where there is none
 * within ±slack, at `quiet(from, to, target)` (the row least likely to slice a bubble) or else at `target` itself.
 */
export function planCuts(gutters: number[], height: number, target = CHUNK_TARGET, slack = CHUNK_SLACK, quiet?: (from: number, to: number, want: number) => number): number[] {
  const cuts = [0];
  let last = 0;
  while (height - last > target + slack) {
    const want = last + target;
    let best = -1;
    for (const g of gutters) {
      if (g > want - slack && g < want + slack && (best < 0 || Math.abs(g - want) < Math.abs(best - want))) best = g;
    }
    last = best < 0 ? quiet?.(want - slack + 1, want + slack, want) ?? want : best;
    cuts.push(last);
  }
  cuts.push(height);
  return cuts;
}
