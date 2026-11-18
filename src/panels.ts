// Panel frames of a manga page, found from its gutters (the empty strips between panels), for the reading order of vertical Japanese and Chinese pages.
// One pass over a coarse sampled grid, then a recursive cut: every full-width horizontal gutter of a region splits it into rows, else every full-height
// vertical gutter splits it into columns, else the region is one panel. A page without gutters (a full-bleed spread, a coloured or toned page) gives [].
// Order result of the whole feature (all constants together; tuning set = ja-fix, held out = every other page): 7 of the 90 ja-fix pages change order, all better; of the 54 other changed pages 39 are better, 14 the same, 1 worse
// (ja-b2 p44: a cut runs through a balloon); 60 of the 512 sweep pages and 7 of the 60 suite pages change order; truth pairs in the wrong order 12/331 -> 10/331. Panels are found on 57 of the 90 ja-fix pages and 33 of the 41 other pages of the 131 below.

import { luma, type Box } from "./pixels";

/** The grid has about this many cells across the page: a cell is `floor(width / PANEL_GRID)` px square (1 px under 1280 px wide, 2 px to 1919, 6 px at 4102; never more than `3 * PANEL_GRID` cells down, so a 16384 px window of a strip stays near a million cells), so a gutter of 0.3% of the page's width is about two cells. Cost per page: 30-95 ms
 * for 1114-1280 px pages and 50 ms at 4102 px (Bun on a loaded 8-core box; the grid read is most of it, a phone is 2-4 times slower), against 4-80 s of OCR for the same page. Of 131 pages (ja-fix 90, validation 41) the
 * panels differ by more than 2% of the page at 576 on 3 (all validation), at 704 on 20 (ja-fix 18), at 512 on 18 (all validation), at 800 on 20 (ja-fix 18) (finer cells find the 3-4 px gutters of a few scans): a continuum, no gap. ja-fix (all 1280 px, so 2 px cells)
 * is unchanged for 448 to 640 and 640 is the top of that plateau (641 makes the cells 1 px and changes 18 of its 90 pages, unjudged): a resolution choice, not a tuned point. */
const PANEL_GRID = 640; // not tuned: sampling resolution (cell px by page width), ja-fix unchanged for 448-640
/** A cell is sampled at this many pixels across and down (fewer when it is narrower): any sample off the page colour makes it ink, so a frame line a few px thick is not stepped over. 2 changes the panels of 4 of the 131
 * pages, 4 none, 6 changes 3, 1 changes 20 (ja-fix 13): only pages with cells wider than 2 px see a value above 2 (ja-fix cells are 2 px: it never saw 3), so the 6 ja-b2 pages (6 px cells) alone separate 3 from 2 or 6. */
const CELL_SAMPLES = 3; // not tuned: samples per cell side; ja-fix cells are 2 px, only the 6 ja-b2 pages (6 px) see 3
/** A white gutter: every sample of the cell is at least this light (luma). Separates the paper of a gutter (pure white, 255, in these scans) from light screentone and grey page edges. Mutation, pages of 131 changed (ja-fix/validation): 225 16 (4/12),
 * 230 10 (3/7), 240 6 (0/6), 245 20 (5/15) (the page edge and light toned art count as gutter); -10% (211) 31 (11/20); above 255 no cell is white, 256 changes 82 (52/30). Panels are stable only from 235 to 236: nearest fail below 234 (-0.4%): ja-fix p34 gains 2 panels
 * (its gutter columns hold cells whose darkest sample is 234: share 0.977 at 234, 0.959 at 235) and 4 validation pages change (ja-b2 p18, zh-soshiki-2 p2, p5, ja-chainsaw-man-1 p1); nearest fail above 237 (+0.9%): zh-soshiki-2 p32 (a gutter row of
 * cells at 236: share 0.970 at 235, 0.965 at 237). THIN on both sides; ja-fix alone is stable from 235 to 241 (it changes at 242: p43, p88), so the upper end rests on validation. */
const LIGHT_GUTTER = 235;
/** A black gutter (tried only when the white one finds no panels): every sample of the cell is at most this dark. 8 of the 131 pages are cut by it (ja-fix 5, jump 3). Mutation, pages changed (ja-fix/validation): 0 changes 4 (1/3), 8 changes 2 (0/2),
 * 10 to 14 change 1, 16 to 40 and +-10% (18, 22) none, 44 to 60 change 1 (ja-fix p86). Stable from 15 to 43: nearest fail below 14 (-30%): jump ja-dandadan-1 p7 loses both panels (a gutter column's share is 0.968 at 14, 0.984 from 15 to 20: the lightest
 * samples of its gutter cells read 15); nearest fail above 44 (+120%): ja-fix p86 (a row of dark art at luma 44 reads as gutter: share 0.966 at 20, 0.970 at 44). Not THIN; ja-fix alone is stable from 2 to 43, so the lower end rests on the one validation page. */
const DARK_GUTTER = 20;
/** A row or column of a region is gutter when at least this share of its cells is: a scan's edge shading and a tall ad strip along the margin are a few percent of the width. Of the 1.73 M lines the cut tests on the 131 pages the nearest pass is 0.97 (194 of 200 cells,
 * ja-b2 p18) and the nearest fail 0.96996 (1453 of 1498, zh-soshiki-2 p18); in ja-fix alone 0.97003 (356 of 367, p88) and 0.96983 (225 of 232, p19): THIN on both sides, a continuum. Panels are stable only from 0.9699 to 0.97007: they change at 0.9698
 * (zh-soshiki-2 p5, ja-chainsaw-man-1 p1) and at 0.9701 (ja-b2 p6); ja-fix alone is stable from 0.9691 to 0.9718 (p6 changes at 0.96905, -0.1%; p50 at 0.972, +0.2%). Mutation, pages of 131 changed (ja-fix/validation): 0.95 46 (19/27), 0.96 38 (16/22), 0.98 25 (6/19),
 * 0.99 53 (29/24), -10% (0.873) 74 (42/32); +10% is above 1, no line is gutter and all 90 pages with panels lose them (57/33). */
const GUTTER_SHARE = 0.97;
/** A gutter is at least this many cells thick (a frame line is thinner; a cell is 2 px on the 1280 px pages, 1 px under 1280, 6 px at 4102). Of the 972 runs of gutter lines the cut tests on the 131 pages, 262 are 1 cell thick (fail; ja-fix 141, validation 121), 95 are 2
 * (pass; 28, 67) and 615 are thicker (208, 407): an integer count, one cell is 50% of the cut-off, so there is no finer margin. Mutation: 1 changes the panels of 20 of the 131 pages (ja-fix 10, validation 10; 4 of them gain or lose all their panels: ja-fix p20, p65, p80,
 * ja-spyxfamily-1 p7), 3 of 12 (4/8; ja-fix p43, p67, p7, p88 lose their 2-cell gutters), 4 of 21 (8/13), 5 of 34. Both sides hold on ja-fix and on validation. */
const GUTTER_CELLS = 2;
/** A panel covers at least this share of the page's area: the gaps between the text columns of a balloon and the white inside a panel make pieces smaller than this, and are not cut. Of the 1,052 pieces a candidate cut would make on
 * the 131 pages, 552 pass (nearest 0.01518, 1.2% above: zh-soshiki-2 p5) and 500 fail (nearest 0.01481, 1.3% below: zh-soshiki-2 p32): THIN on both sides, a continuum; in ja-fix alone pass 0.01519 (p10) and fail 0.01472 (p88). Mutation, pages of 131 changed (ja-fix/validation):
 * 0.0075 19 (6/13), 0.0135 (-10%) 3 (0/3), 0.0165 (+10%) 5 (2/3), 0.03 23 (6/17). Panels are stable from 0.0149 to 0.01518: they change at 0.0148 (zh-soshiki-2 p32) and 0.0152 (ja-fix p10); ja-fix alone is stable from 0.0128 (p6's piece is 0.01274, -15%) to 0.01518,
 * validation from 0.0149 to 0.0155 (zh-soshiki-2 p37's piece is 0.01559, +3.9%). */
const MIN_PANEL = 0.015;

/** A region of the grid, cells [x1, x2) × [y1, y2). */
type Region = { x1: number; y1: number; x2: number; y2: number };

/** The panels of a page (RGBA `px`, `w` × `h`) in vertical-manga reading order: rows top to bottom, within a row right to left (left to right when `!rtl`), nested layouts by the same rule. */
export function panelFrames(px: Uint8Array | Uint8ClampedArray, w: number, h: number, rtl = true): Box[] {
  const s = Math.max(1, Math.floor(w / PANEL_GRID), Math.floor(h / (3 * PANEL_GRID))), nx = Math.floor(w / s), ny = Math.floor(h / s), k = Math.min(s, CELL_SAMPLES);
  const lo = new Uint8Array(nx * ny).fill(255), hi = new Uint8Array(nx * ny); // each cell's darkest and lightest sample
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    for (let sy = 0; sy < k; sy++) for (let sx = 0; sx < k; sx++) {
      const i = ((y * s + Math.floor((sy * s) / k)) * w + x * s + Math.floor((sx * s) / k)) * 4, v = luma(px[i]!, px[i + 1]!, px[i + 2]!);
      lo[y * nx + x] = Math.min(lo[y * nx + x]!, v);
      hi[y * nx + x] = Math.max(hi[y * nx + x]!, v);
    }
  }
  for (const gutter of [lo.map((v) => +(v >= LIGHT_GUTTER)), hi.map((v) => +(v <= DARK_GUTTER))]) {
    /** Whether each line of `r` (a row, or a column when `!rows`) is gutter. */
    const lines = (r: Region, rows: boolean) => {
      const [from, to, cf, ct] = rows ? [r.y1, r.y2, r.x1, r.x2] : [r.x1, r.x2, r.y1, r.y2];
      return Array.from({ length: to - from }, (_, line) => {
        let n = 0;
        for (let c = cf; c < ct; c++) n += gutter[rows ? (from + line) * nx + c : c * nx + from + line]!;
        return n >= GUTTER_SHARE * (ct - cf);
      });
    };
    const leaves: Region[] = [];
    const cut = (r: Region) => {
      for (let changed = true; changed;) { // the margins off, both axes, until nothing moves
        changed = false;
        for (const rows of [true, false]) {
          const g = lines(r, rows), lead = g.indexOf(false), trail = g.length - 1 - g.lastIndexOf(false);
          if (lead < 0) return; // all gutter: nothing here
          if (lead || trail) { changed = true; r = rows ? { ...r, y1: r.y1 + lead, y2: r.y2 - trail } : { ...r, x1: r.x1 + lead, x2: r.x2 - trail }; }
        }
      }
      for (const rows of [true, false]) {
        const g = lines(r, rows), base = rows ? r.y1 : r.x1, min = MIN_PANEL * nx * ny / (rows ? r.x2 - r.x1 : r.y2 - r.y1); // the least a piece may span along this axis
        const cuts: [number, number][] = [];
        for (let i = 0, j = 0; i < g.length; i = j + 1) {
          for (j = i; j < g.length && g[j]; j++);
          if (j - i >= GUTTER_CELLS) cuts.push([i, j]);
        }
        const pieces = () => { const e = [0, ...cuts.flat(), g.length]; return Array.from({ length: cuts.length + 1 }, (_, p) => [e[2 * p]!, e[2 * p + 1]!] as const); };
        for (let small = -1; cuts.length && (small = pieces().findIndex(([a, b]) => b - a < min)) >= 0;) cuts.splice(Math.min(small, cuts.length - 1), 1); // a piece too small joins its neighbour
        if (!cuts.length) continue;
        for (const [a, b] of rows || !rtl ? pieces() : pieces().reverse()) cut(rows ? { ...r, y1: base + a, y2: base + b } : { ...r, x1: base + a, x2: base + b });
        return;
      }
      leaves.push(r);
    };
    cut({ x1: 0, y1: 0, x2: nx, y2: ny });
    if (leaves.length > 1) return leaves.map((r) => ({ x1: r.x1 * s, y1: r.y1 * s, x2: r.x2 * s, y2: r.y2 * s }));
  }
  return [];
}
