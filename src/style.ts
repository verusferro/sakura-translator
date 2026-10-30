import { bounds, components, delta, distance, exterior, median, type Box, type Mask, type Rgb } from "./pixels";

/** Width and radius are source-image pixels. Glow radius is 2σ; strength is extrapolated radial
 * RGB opacity (0–1), an approximation rather than an exact CSS blur/convolution fit. `em`: the source glyph size in
 * pixels when the style was measured from the mask itself (a halo read by `haloStyle`), for sizes where the unit's
 * line height is no guide (a column whose halo joins its glyphs into one run). `ink`: the box (page px) of the lettering's own face when it was read from the holes of a glow (`PALE_FACE`), which the glow, and so the unit's trace and box, extend past. */
export type LetterStyle = {
  fill: Rgb;
  outline?: { color: Rgb; width: number };
  glow?: { color: Rgb; radius: number; strength: number };
  em?: number;
  ink?: Box;
};
type Channels = [number[], number[], number[]];
const channels = (): Channels => [[], [], []];
/** The per-channel medians of `a`, which keeps its order: `median` sorts in place, and the samples are read pairwise (`rim`) after this. */
const color = (a: Channels): Rgb => [median(a[0].slice()), median(a[1].slice()), median(a[2].slice())];

/** The smallest hole of `inside` that makes a glyph piece "hollow" in `hollow` (an O, an A, a 6 has a counter; an I, an E has none): a hole under this many px is
 * a speck of antialiasing or of a recompressed highlight. `hollow` serves only the whole-mask band of `measure` (`kind` "mask"), which ran on two validation pages
 * (zh-soshiki-2 p6 holds the nearest values; 587 holes: 501 under 24 px, 86 of 24 or more). No ja-fix page reaches it, so the value is inherited, not tuned. Nearest hole
 * kept: 26 px (+8.3%, THIN, zh-soshiki-2 p6), nearest hole dropped: 20 px (-16.7%, same page); validation is all there is. Mutation: -10% 0 of 1 page, +10% 0 of 2,
 * off 0 of 3 (invisible: no page has its counters between 20 and 26 px; no `style` field changed). Test `rules-style "a counter under 24 px does not make
 * lettering hollow"` (three rings with a 22 px or a 26 px counter: an outline only with the larger). */
const HOLE_MIN = 24;
/** Share of `m`'s area in glyph pieces (8-connected) that enclose a hole of `inside` of at least `HOLE_MIN` px. */
function hollow(m: Uint8Array, inside: Uint8Array, w: number, h: number) {
  const glyphs = components(m, w, h, 1), holes = components(inside, w, h, 1, true), held = new Set<number>(), seen = new Set<number>();
  for (let p = 0; p < m.length; p++) {
    const hole = holes.label[p]!;
    if (!hole || seen.has(hole) || holes.comps[hole - 1]!.length < HOLE_MIN) continue;
    const x = p % w, next = [x ? p - 1 : -1, x + 1 < w ? p + 1 : -1, p >= w ? p - w : -1, p + w < m.length ? p + w : -1].find((q) => q >= 0 && m[q]);
    if (next !== undefined) { held.add(glyphs.label[next]!); seen.add(hole); }
  }
  let all = 0, hollowArea = 0;
  for (const [id, comp] of glyphs.comps.entries()) { all += comp.length; if (held.has(id + 1)) hollowArea += comp.length; }
  return hollowArea / Math.max(1, all);
}

/** Lettering under this glyph height (px; `measureStyle`'s caller passes the unit's line height) is not styled by `measure`: a 5 px glyph has no outline or glow
 * to read. Separates rejected (height under 6) from kept. 495 units of 59 suite pages: 12 rejected, 483 kept. Tuning (ja-fix): nearest rejected 5 (-16.7%, p4),
 * nearest kept 6 (0.0%, p10): THIN, whole px, a gap of one px. Validation: nearest rejected 5 (zh-b1 p125), nearest kept 6 (ja-b1 p120), the same. The rest of
 * the guard (`w`, `h` under 3 px, a mask that is not `w * h`) is degenerate input, not tuned. Mutation: -10% 0 of 11 pages, +10% 0 of 7, off 0 of 6 (invisible: no `style` field changed). Test `rules-style "lettering under 6 px is not styled"` (a 1 px outline round a 4 px face: styled at
 * a height of 6.1, not at 5.9). */
const MIN_GLYPH_H = 6;
/** Ink within this RGB distance of the surface has no decoration to tell apart: the band and the face would not differ from the paper. Separates rejected (contrast
 * under 45) from kept. 483 units of 58 suite pages: 1 rejected (comic-fuz ja-44997 p1, 3.5, validation), 482 kept. Nearest kept 79.2 (+76%, stop-smoking es-114 p5),
 * on ja-fix 412.2 (+816%, p23); nearest rejected 3.5 (-92%): a gap, not THIN. No ja-fix page is rejected. Mutation: -10% and +10% no page in band, off 0 of 1
 * page (invisible). Test `rules-style "ink within 45 of the surface carries no decoration"` (a dark face in a pale band 42 or 48 from the paper). */
const MIN_CONTRAST = 45;
/** The wall of ink: mask pixels within a tolerance of the ink (or, in the secondary-band read, of the band colour) are the flood barrier that decides what the lettering
 * encloses. The tolerance is `share` (0.4) of the colour's contrast with the surface, held between `floor` 30 and `cap` 60 RGB distance, so it keeps a flat-colour wall from eating
 * antialiasing (too large) or leaking into the face (too small). One formula at two sites, both through `wallTolerance` (ids `L50` and the band's own). These are
 * measures, not pass/fail decisions: 528 wall builds on 58 pages, no nearest pass or fail. Inherited, not tuned. Mutation: `floor` -10% / +10% / off 0 of 50
 * pages (invisible); `cap` -10% 3 of 50 pages (13 units [fg, style]), +10% 2 of 50 (9), off 2 of 50 (8);
 * `share` -10% 2 of 50 (7 units), +10% 1 of 50 (7) (sensitive; erase-side screening, no before/after judging of renders). Test `rules-style "the wall tolerance is
 * 40% of the contrast, within 30 and 60"` (an outline whose top side lies 28 or 32 from the ink at contrast 60, 38 or 42 at 100, 57 or 63 at 416). */
const WALL_TOL = { floor: 30, cap: 60, share: 0.4 };
const wallTolerance = (contrast: number) => Math.max(WALL_TOL.floor, Math.min(WALL_TOL.cap, contrast * WALL_TOL.share));
/** Fewest samples whose median is a colour. Six sites, one number: the wall of ink (`measure`: with fewer, the mask holds none of the ink colour and the read
 * stops: guards a blue frame round a white face outside the mask), the commonest palette bucket of a secondary band, the lettering core, each ring of the
 * glow profile, the core of `coreFace`, and the rim of `haloStyle`. Fewer pixels is a sliver, and a median of none is NaN. None was tuned on ja-fix beyond the
 * suite pages that reach it. Wall (`L56`, 482 builds, 1 below the cut-off): nearest kept 32 (+60%, es-strip es-120 p1), on ja-fix 64 (p10); nearest stopped 17 (-15%,
 * stop-smoking es-114 p5). Band bucket (`L108`, 51 reads on 11 pages: 46 reach 20): nearest kept 35 (+75%), nearest stopped 7 (-65%, kuaikan-855123 p4). Core (`L124`, 472: 340 reach
 * 20): tuning nearest kept 48 (+140%, p23), nearest stopped 15 (-25%, ja-fix p22); validation 25 (+25%) / 18 (-10%, THIN, ko-strip-116 p3). Ring (`L133`, 6202 rings, 481
 * short): tuning nearest kept 126 (+530%, p47), nearest short 0 (every empty ring); validation 52 (+160%) / 0. `coreFace` core (`L217`): 29 reads, all reach 20 (nearest 705, +3425%). Rim (`L241`, 400: 3 under 20): tuning nearest 136 (p4); validation 9 under (-55%) and 30 over (+50%). Mutation: `L56`, `L133`, `L217`, `L241` -10% / +10% no page in
 * band (never in band); `L108` -10% / +10% no page in band, off 0 of 2; `L124` -10% 0 of 1 page, +10% no page in band. Tests: `style "a frame of another colour round a face outside the mask
 * is no outline when the mask holds none of the ink colour"` (the wall), `rules-style "a median needs 20 samples: the commonest band bucket"`, `"a glow's core is the median
 * of the glyph pixels 1.5 px or deeper, from 20 of them"`, `"a ring of the halo needs 20 pixels"`, `"a face needs 20 core pixels, 1.5 px deep"`, `"the rim needs 20 samples"`. */
const MIN_SAMPLES = 20;
/** An outline (`inferOutline`) is the face a band of ink, a band colour, or the whole mask encloses; it is rejected when the enclosed face is too small. `min` 24 px: the
 * face. `share` 0.3 (`shareMask` 0.2 for the whole-mask band, where the band covers the strokes and is thicker): the face's share of face plus band. Pass = rejected. Area (1001 inferences, 58 pages): 155 rejected, 846
 * kept; tuning nearest rejected 23 (-4.2%, p26 [437,989,576,1144]), nearest kept 24 (0.0%, p3); validation 23 (es-strip es-121 p1), 24 (kuaikan-853722 p3): THIN, whole px. Share (429): 403 rejected, 26 kept;
 * tuning nearest rejected 0.2137 (-28.8%, p8), no ja-fix keep; validation nearest rejected 0.2982 (-0.6%, stop-smoking es-115 p3), nearest kept 0.3018 (+0.6%, zh-b1 p125): THIN. `shareMask` (417): 414
 * rejected, 3 kept; tuning nearest rejected 0.133 (-33%, p30); validation 0.1916 (-4.2%, es-115 p2) rejected, 0.2194 (+9.7%, zh-soshiki-2 p6) kept: THIN. Mutation: `min` -10% 0 of 7 pages, +10% 0 of 10, off 0 of 39
 * (invisible); `share` -10% 0 of 13, +10% 0 of 8, off 1 of 49 (1 unit [fg, style]); `shareMask` -10% 0 of 5, +10% 0 of 1, off 2 of 50 (4 units). Tests `rules-style "an outline needs 24 px of face and a
 * face share of 30%"` (a face of 22 or 26 px; a black band round a red face of 28% or 31%) and `"a band that shades from hue to hue needs a face share of 20%"` (19% and 21%). */
const ENCLOSED = { min: 24, share: 0.3, shareMask: 0.2 };
/** A secondary band (`kind` "band") must enclose the caller's own face colour: the enclosed colour may lie at most this far from `ink`, or the band is unrelated artwork. 6 inferences on 5
 * validation pages: 5 rejected (over 30), 1 kept; nearest rejected 30.76 (+2.5%, es-strip es-121 p1, THIN), nearest kept 16.03 (-46.6%, es-112 p8). Mutation: -10% no page in band, +10% 0 of 1 page, off 1 of 4 (1 unit
 * [fg, style]). Test `rules-style "a secondary band must enclose the ink colour"` (an ink 28 or 32 from the face it encloses). */
const BAND_FACE = 30;
/** Counters alone are not a face: a whole-mask band (`kind` "mask") is outlined lettering only when at least this share of the glyph area lies in pieces with a counter (`hollow`): nearly all outlined lettering has one (an I,
 * an E has none), solid lettering does not. 3 decisions on 2 validation pages: 1 rejected (hollow share 0.3094, -58.7%, zh-soshiki-2 p6), 2 kept (nearest 0.9395, es-strip es-121 p3, +25%). Mutation: -10% /
 * +10% no page in band, off 0 of 1. Test `rules-style "ring lettering needs 75% of its area in glyphs with counters"` (70% and 80% of the area in rings). */
const HOLLOW_MIN = 0.75;
/** A whole-mask band (`kind` "mask") must be one band: its colour is the median of every mask pixel, so when the mask holds solid lettering bodies and a pale halo as well (pink letters in a white halo, an ellipse of light lines round them) that median is a pink no pixel has, and the paper the lines enclose reads as a face in an outline. At least `share` 0.25 of the mask's pixels must lie within `near` 45 RGB distance of the band colour (the shading of a real hue-to-hue outline keeps a good part of its pixels near the median). 3 reads on 2 validation pages: nearest kept 0.4135 (+65%, es-strip es-121 p3), the one rejected 0.0999 (-60%, es-strip es-121 p1, the pink title with a white halo). No ja-fix page has one. THIN in count (two pages), not in margin. Test `rules-style "a band that shades from hue to hue is one band: a quarter of the mask lies within 45 of its median"`. */
const MASK_BAND = { near: 45, share: 0.25 };
/** The enclosed face must be flat: `tol` 30 is how far a pixel may lie from the face's median to count as agreeing, `share` 0.7 the share of the enclosed pixels that must agree. `tol`: 162659 pixels on 9 pages, 120178 agree,
 * 42481 not; a continuum (nearest 30.0 each side, validation es-strip es-121 p3 / ko-strip-116 p1), THIN; mutation -10% / +10% 0 of 8 pages, off 1 of 8 (1 unit [fg, style]). `share`: 23 reads, 13 rejected (at or below 0.7), 10 kept;
 * validation nearest rejected 0.683 (-2.4%, es-strip es-121 p2) and kept 0.7441 (+6.3%, stop-smoking es-115 p2): THIN; mutation -10% 2 of 2 pages in band (3 units), +10% 1 of 2 (3), off 1 of 6. No ja-fix page. Test
 * `rules-style "the enclosed face is 70% flat within 30"` (66% and 74% of the face on its colour; the rest 28 or 32 off). */
const FACE_AGREE = { tol: 30, share: 0.7 };
/** An achromatic enclosed face (a counter of paper inside a dark band) needs chromatic evidence: the band's offset from the surface must differ over its channels by more than this (a band that shades from one hue to another is chromatic by
 * nature). 23 reads: 17 above 45, 6 below; validation nearest above 54 (+20%, es-strip es-112 p8), nearest below 0 (zh-b1 p13). Mutation: -10% / +10% no page in band, off 1 of 4 pages (1 unit). Test `rules-style "chromatic evidence is 45 in
 * the ambiguous case"` (a paper face in a band of channel spread 43 or 47). */
const CHROMATIC = 45;
/** The face must differ from the band by more than `band` 65 (never in band: 23 reads, all kept, nearest 117.8, +81%, es-strip es-120 p2) and, unless the band is chromatic, from the surface by more than `bg` 35 (10 reads, all rejected: nearest 22.8, -35%,
 * es-strip es-120 p2). Mutation: `band` -10% / +10% / off no page in band; `bg` -10% / +10% no page in band, off 1 of 4. Test `rules-style "the face must differ from the band by more than 65 and from the surface by more than 35"`
 * (a face 62 or 68 from a blue band, 33 or 37 from the paper). */
const FACE_DIST = { band: 65, bg: 35 };
/** The outline's width is the `pct` (10th) percentile of the enclosed face's depth, less one antialiasing px (the rim's weakest part, so a notched outline reads thin: sensitive, 0.09 / 0.11 change 2 of 3 and 1 of 3 pages, [style]); it must be
 * at least `min` 0.75 px (depth steps are 1, 1.41, 2, ..., so no width lies between 0.675 and 0.825 and +-10% are equivalent mutants; under 0.75 means the band is one px wide or a diagonal: 9 reads on 2 validation pages, all kept, nearest width 2.4, +222%: never in band, no mutant changes a page) and at most `max` 0.18 of the glyph height (wider is art: 9 reads, all kept, nearest
 * 8 px against 0.18 x glyph, -24.7%, es-strip es-121 p3: never in band). Tests `rules-style "the outline width is the 10th percentile of the face's depth: a notched outline reads thin"` (a 1 px side and 14 px sides: 13, not 14) and `"an outline is at
 * most 18% of the glyph height and at least 0.75 px"` (6 px against 31.7 or 35; a one px diagonal ring is a hairline, no outline). */
const OUTLINE_W = { pct: 0.1, min: 0.75, max: 0.18 };
/** The secondary palette (`measure`, when the caller's ink is not the band): mask pixels within `ink` 65 of the caller's ink or within `bg` 45 of the surface are no second colour, and a pixel within `off` 25 of the face-to-surface line (ordinary antialiasing or glow) is dropped; the
 * commonest 32-level bucket of the rest (at least `MIN_SAMPLES`) is the candidate band. Per-pixel decisions: `ink` 5.19M on 58 pages (2.52M under 65), tuning nearest 64.09 (-1.4%) and 65.82 (+1.3%, p4): THIN, a continuum; `bg` 2.66M (472547 under 45), tuning
 * nearest 41.57 (-7.6%, p4) and 45.03 (+0.07%); `off` 2.19M (2.03M under 25), tuning nearest 0.82 (p4), validation 24.9999 / 25.0001. Mutation: `ink` -10% 0 of 48 pages, +10% 0 of 48, off 0 of 50; `bg` all 0 of 50; `off` -10% 0 of 6, +10% 0 of 6,
 * off 0 of 50 (invisible). Kept: without the filters the face's own antialiasing wins the bucket (`style "secondary enclosing bands are recovered when the caller identifies the face as ink"`). Test `rules-style "a second band
 * colour is 65 from the ink, 45 from the surface and off the face-to-surface line by 25"`. */
const BAND_PIXEL = { ink: 65, bg: 45, off: 25 };
/** The lettering's opaque core (glow read): the wall pixels at least `CORE_DEPTH.share` (0.035) of the glyph height deep (and `floor` 1.5 px) are the face's samples, and a mask pixel within `CORE_TOL` 30 of the face (or outline) colour is core, whose
 * distance the rings measure from. Sizes and a per-pixel tolerance, no pass/fail. `CORE_DEPTH`: 481 reads on 58 pages, no decision; mutation `floor` -10% 1 of 50 pages (1 unit [fg, style]), +10% 0 of 50, off 1 of 50; `share` -10% 1 of 50 (3 units), +10% 2 of 50 (3),
 * off 1 of 50 (7). `CORE_TOL`: 5.3M per-pixel decisions on 58 pages, 2.02M under 30; tuning nearest 29.44 (-1.85%) and 31.18 (+3.9%, p4), validation 30.0: a continuum, THIN; mutation -10% 2 of 50 pages (12 units [style, fg]), +10% 2 of 50 (13), off 2 of 50 (11). Tests `rules-style "a glow's core is read
 * from the glyph pixels deeper than 3.5% of the glyph, and 1.5 px"` and `"the glyph's core is whatever lies within 30 of its colour"`; they catch every mutant but `CORE_DEPTH.floor` +-10% (1.35 and 1.65 select the same depth steps 1, 1.41, 2 as 1.5 except the diagonal 1.41). */
const CORE_DEPTH = { floor: 1.5, share: 0.035 };
const CORE_TOL = 30;
/** The glow profile is read over rings of `radii` (distance from the core) up to `maxR` = a share `share` (0.35) of the glyph height, held between `floor` 8 and `cap` 24 px: the outermost ring is taken as the surface the halo fades into. Sizes, no pass/fail
 * (481 reads on 58 pages). Mutation: `cap` / `floor` -10%, +10%, off 0 of 50 pages (invisible); `share` -10% 1 of 50 pages (2 units [style]), +10% 2 of 50 (5). Test `rules-style "the outermost ring read is the surface: 8 px at least, a third of the
 * glyph, 24 at most"` (art from 12.5 px, 7.5 px, 23.5 px out against glyphs of 34 and 37, 10 and 80). */
const RINGS = { cap: 24, floor: 8, share: 0.35 };
/** A glow is fitted only when the surface is the outer ring and the face lies far enough from it. `far` 45: the outer ring may lie at most this far from the caller's surface (else the supplied surface is a median of distant art, and the read stops without a glow); 481 reads on 58 pages: 4 stopped
 * (over 45), 477 go on: tuning nearest 46.77 (+3.9%, p69, THIN) and 36.37 (-19%, p12); validation 57.16 (+27%, ja-b1 p104) / 31.18 (-31%); mutation -10% no page in band, +10% 0 of 1 page, off 0 of 4. `norm` 2500: the face's squared distance from the surface
 * (50 px): a fainter face has no halo to extrapolate; 477 reads, 9 rejected, 468 kept; tuning nearest kept 155952 (p12, +6138%); validation nearest rejected 522 (-79%, es-strip es-120 p2), nearest kept 9926 (+297%); mutation -10% / +10% no page in band, off 0 of 3. Tests `rules-style
 * "the surface the caller measured must be within 45 of the halo's outer ring, and the face 50 from it"` (a surface 43 or 47 off the real one; a face 48 or 51 from the paper). */
const GLOW_GATE = { far: 45, norm: 2500 };
/** The glow (`measure`, a halo round a coloured face): the profile of ring colours from the core is fitted as `strength` x exp(-(r / sigma)^2 / 2)) on points from ring `r0` 3 out (rings 1 and 2 are the core's own edge). A ring is a point when its opacity along the face-to-surface line is
 * above `alphaMin` 0.035 and below `alphaMax` 0.7 (a pixel of the glyph itself is not halo) and it lies off that line by under `error` 14 RGB. At least `points` 4 are needed, falling to `decay` 0.65 of the first over the descending half (a flat shadow is no halo). Then the fit passes when sigma is at most
 * `sigmaMax` 0.3 of the glyph height (and not NaN), `strengthMin` 0.12 to `strengthMax` 1 (the extrapolated opacity at the core), residual of ln(alpha) under `residual` 0.06, and more than `coherent` 0.6 of the individual pixels between the first and last ring lie within `coherentTol` 32 RGB of the fitted falloff (a one-sided shadow or neighbouring art does not).
 * The glow ran on 11 validation pages (ko-strip-116 p1-3, es-strip es-120/121/112, stop-smoking es-114/115); no ja-fix page has one, so none of these values is tuned on ja-fix. Evidence per cut-off (pass = the comparison as written is true):
 *  - `alphaMin`: 4625 rings, 322 above; tuning nearest below 0.0092 (-73.7%, p4); validation 0.0353 above (+0.84%, THIN, ko-strip-116 p3), 0.0341 below (-2.7%, ko-strip-116 p1). Mutation -10% 1 of 9 pages (2 units [style, fg]), +10% 2 of 9 (3), off 2 of 50 (11).
 *  - `alphaMax`: 322 rings, all below 0.7, nearest 0.4275 (-38.9%, es-strip es-121 p1): never in band, no mutant changes a page. Test `rules-style "rings at 70% opacity or more belong to the glyph, not to the halo"` (a flat shoulder of 66.5% reads as a point and spoils the fit, 73.5% is skipped).
 *  - `error`: 322 rings, 310 under 14, 12 over; validation 13.19 (-5.8%) and 14.08 (+0.56%, THIN) on es-strip es-121 p1. Mutation -10% 1 of 2 pages (1 unit), +10% 1 of 1 (3), off 1 of 2 (4).
 *  - `points`: 468 fits tried, 39 reached 4; tuning none (0 on p4); validation 4 (ko-strip-116 p1) and 3 (-25%, p2): whole counts, THIN. Mutation -1 1 of 6 pages (1 unit), +1 2 of 7 (2).
 *  - `decay`: 39 fits, all fall (the check never fails on the suite): nearest 0.0407 against 0.65 of the first ring (3.1%, THIN, stop-smoking es-114 p1); mutation -10% / +10% / off no page in band (invisible, never in band).
 *  - `coherentTol` / `coherent`: 509166 pixels on 10 pages (281886 within 32), a continuum (31.9995 / 32.0, es-strip es-121); mutation -10% 2 of 8 pages (5 units [fg, style]), +10% 2 of 8 (2), off 3 of 8 (10). Fits: 34 tried, 15 coherent, 19 not; nearest 0.6065 (+1.1%) and 0.5993 (-0.12%, ko-strip-116 p1/p2: THIN). Mutation -10% 2 of 3 pages (2 units), +10% 2 of 3 (7), off 3 of 7 (10).
 *  - `residual`: 37 fits, 34 under 0.06, 3 over (nearest 0.0991, +65%, es-strip es-121 p1; nearest under 0.0514, -14%, stop-smoking es-115 p3): mutation -10% / +10% no page in band, off 1 of 2 pages (1 unit).
 *  - `sigmaMax`: 39 fits, all within (nearest 6.61 px, 43% under): never in band, no mutant changes a page.
 *  - `strengthMin`: 39 fits, 37 above 0.12 (nearest 0.1544, +28.6%), 2 below (0.1019, -15.1%): mutation -10% / +10% no page in band, off 0 of 1. `strengthMax`: 37 fits all at or under 1; nearest 0.9661 (-3.4%, ko-strip-116 p1, THIN): mutation -10% 1 of 1 pages (2 units [fg, style]), +10% no page in band.
 * Deleted from this chain with proofs (b): `sigma >= 1.8` (a fit the box above can hold has sigma at least 1.947 over every ring subset of 3..18 and each step of ln alpha, `fixtures/scratch/P7EraseD/ev/proof-sigma.ts`; it only rejected NaN (a rising or flat profile), which `sigma <= glyphH * sigmaMax` rejects as well) and `tested >= 40` (four points of rings of `MIN_SAMPLES` pixels each leave two rings strictly between the first and last, so at least 2 x 20 = 40 pixels are tested:
 * `proof-tested.ts`; the nearest suite value was 1790). Tests: `rules-style "a halo is fitted over four rings, from the third ring out"`, `"a ring needs an opacity above 3.5% to be part of the halo"`, `"a halo must fall to 65% of its first ring over the rings it is fitted on"`, `"a halo is no more than 30% of the glyph in sigma"`, `"a halo extrapolating to over 100% opacity is no glow of that colour, one under 12% is none at all"`,
 * `"a halo must follow a gaussian: the residual of the log profile is under 0.06"`, `"most pixels of the halo must agree with the fit: 60% within 32"`, `"a ring off the face-to-surface line by 14 or more is not part of a halo"`. */
const GLOW_FIT = { r0: 3, alphaMin: 0.035, alphaMax: 0.7, error: 14, points: 4, decay: 0.65, coherentTol: 32, coherent: 0.6, residual: 0.06, sigmaMax: 0.3, strengthMin: 0.12, strengthMax: 1 };
/** A pale ring between the glow's opaque core and its halo is an outline, not antialiasing, when its distance from the surface dips (the trough: ring 2 out to the halo's peak) to under `dip` 0.85 of the halo peak's distance and under `depth` 0.25 of the face's distance from the surface. Only on a fitted glow that has no outline yet, and not when it is the face (`PALE_FACE`).
 * `depth`: 12 reads on 3 validation pages, 11 under, 1 over; nearest under 38.60 (-3.1%) and over 40.80 (+2.4%, ko-strip-116 p1): THIN; mutation -10% 1 of 1 pages (2 units [fg, style]), +10% 1 of 1 (1), off 2 of 2 (10). `dip`: 15 reads, 12 under, 3 over; nearest under 22.05 (-4.2%, THIN, ko-strip-116 p1), nearest over 58.2 (+91%); mutation -10% 1 of 1 (1 unit), +10% no page in band, off 2 of 2 (10). No ja-fix page has a glow. Test
 * `rules-style "a pale ring between the core and its halo is an outline when it dips under 85% of the halo and 25% of the face"`. */
const TROUGH = { dip: 0.85, depth: 0.25 };
/** The pale ring `TROUGH` finds is the lettering's FACE, not an outline, when it lies in thick holes of the strong ink: white strokes inside a coloured glow (a white core, an orange glow, on cream) are pixels within `MIN_CONTRAST` of the surface that the ink
 * (pixels farther than that, the glow's body) encloses, while the glow's outskirts open to the surface. An outline is a thin ring: `deep` 2 is how many px deep (distance from the nearest pixel that is not a hole, steps 1, 1.41, 2, 2.24...) a hole pixel
 * must lie to count (a stroke of 3 px or more: 2 px outline and border read at 1.41 at most), and `share` 0.1 how much of the trough ring (ring pixels of the mask) must be such pixels. Pass = face (fill = median of the deep hole pixels, `holed`, the glow
 * keeps the colour it was fitted in, no outline); fail = outline as before. 12 reads on 3 validation pages (59 suite pages, no ja-fix page has a trough): 2 pass (0.368 and 0.306, es-112 p8 [332,785,630,938] and [539,1161,706,1363]), 10 fail: nearest fail 0.0026
 * (-97%, ko-strip-116 p1 [115,2519+15872,391,2693+15872], a 5,457 px ring) and nine at 0. A gap, not THIN. Mutation `share` -10% (0.09) / +10% (0.11): 0 of 6 pages (never in band); 0.004: 0; 0.002 and off (0): 1 of 6 (ko-strip-116 p1 [115,2519+15872,...] turns into a pale face); 0.5: 1 of 6 (p8 an orange face and a pale outline again). `deep` 1 (every hole
 * pixel): 2 of 6 pages (p8: the face read from the strokes' edge pixels, 4 levels darker; the same ko-strip-116 unit); 3: 1 of 6 (p8 back to an orange face and a pale outline); 2.2 (+10%, 2.24 in steps of 1, 1.41, 2, 2.24): p8's face 3 levels lighter, the same decision. Tests `rules-style "a pale ring in the holes of the strong ink at least 2 px deep is the face ..."` (strokes of 5 and 3 px; the 2 px
 * border of style.test "coherent soft halos retain their fill ..." stays an outline) and `"a pale ring is the face when over a tenth of it lies in thick holes"` (a pale bar laid along the ring: 10 or 15 of its 128 px). ponytail: depth is in source px, so an outline wider than 3 px that a strong halo
 * encloses would read as a face. The glow of a face read this way is fitted again from the face outward (`measure`'s `face` argument: the deep hole pixels are the core of the rings, so rings and points start at the face edge, `alphaMax` does not apply to
 * them and a strength over `GLOW_FIT.strengthMax` is clamped to it): fitted from the orange body, whose rings start where the glow's plateau ends, the same glow read as strength .53 and .48 against .94-.95 at the face edge (es-112 p8, both units: now 1, radius 18.6 and 15.6); when the second fit finds no
 * glow (the surface is not reached within the rings, `RINGS`), the first fit stays. */
const PALE_FACE = { deep: 2, share: 0.1 };
/** Conservative single fill/band/halo inference on untouched pixels. No decoration means undefined.
 * ponytail: flat RGB/radial model, not text segmentation; textured art, broken outlines and multicolour
 * lettering can be rejected. A coloured counter identical to an outlined stroke is inherently ambiguous.
 */
function measure(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, ink: Rgb, glyphH: number, face?: { core: Uint8Array; fill: Rgb; ink?: Box }): (LetterStyle & { holed?: true }) | undefined {
  const { x, y, w, h, m } = mask;
  if (w < 3 || h < 3 || glyphH < MIN_GLYPH_H || m.length !== w * h) return undefined; // not tuned: w and h under 3 and a length that is not w * h are degenerate masks
  const offset = (p: number) => ((y + Math.floor(p / w)) * W + x + p % w) * 4;
  const pixelDelta = (p: number, c: Rgb) => {
    const i = offset(p);
    return Math.hypot(px[i]! - c[0], px[i + 1]! - c[1], px[i + 2]! - c[2]);
  };
  const append = (a: Channels, p: number) => {
    const i = offset(p);
    for (let c = 0; c < 3; c++) a[c]!.push(px[i + c]!); // not tuned: RGB channels
  };
  const contrast = delta(ink, bg);
  if (contrast < MIN_CONTRAST) return undefined;
  const wall = new Uint8Array(m.length), tolerance = wallTolerance(contrast);
  let wallCount = 0;
  for (let p = 0; p < m.length; p++) if (m[p] && pixelDelta(p, ink) <= tolerance) { wall[p] = 1; wallCount++; }
  // Guards the "ink" read against a mask that holds none of the ink colour: with no wall the flood reaches every pixel, and the
  // secondary-band branch below can still read a band round the mask's unmasked interior (a blue frame round a white face, the
  // caller's ink white, the face outside the mask) as an outline. Never fired on the 50-page suite; kept for that case.
  if (wallCount < MIN_SAMPLES) return undefined;
  const inferOutline = (band: Rgb, kind: "ink" | "band" | "mask"): LetterStyle | undefined => {
    const bandWall = kind === "ink" ? wall : new Uint8Array(m.length);
    let count = kind === "ink" ? wallCount : 0;
    if (kind === "band") {
      const tol = wallTolerance(delta(band, bg));
      for (let p = 0; p < m.length; p++) if (m[p] && pixelDelta(p, band) <= tol) { bandWall[p] = 1; count++; }
    } else if (kind === "mask") {
      for (let p = 0; p < m.length; p++) if (m[p]) { bandWall[p] = 1; count++; }
    }
    const outside = exterior(bandWall, w, h), inside = new Uint8Array(m.length), samples = channels();
    let enclosed = 0;
    for (let p = 0; p < m.length; p++) if (!bandWall[p] && !outside[p]) { inside[p] = 1; enclosed++; append(samples, p); }
    if (enclosed < ENCLOSED.min || enclosed / (enclosed + count) <= (kind === "mask" ? ENCLOSED.shareMask : ENCLOSED.share)) return undefined;
    const fill = color(samples);
    // A secondary band must enclose the caller's actual face colour, not unrelated artwork.
    if (kind === "band" && delta(fill, ink) > BAND_FACE) return undefined;
    // Counters alone (an O, an A) are not a face: nearly all of outlined lettering encloses one (an I, an E), solid lettering does not.
    if (kind === "mask" && hollow(m, inside, w, h) < HOLLOW_MIN) return undefined;
    if (kind === "mask") {
      let near = 0;
      for (let p = 0; p < m.length; p++) if (m[p] && pixelDelta(p, band) <= MASK_BAND.near) near++;
      if (near < count * MASK_BAND.share) return undefined;
    }
    let consistent = 0;
    for (let p = 0; p < m.length; p++) if (inside[p] && pixelDelta(p, fill) < FACE_AGREE.tol) consistent++;
    // Achromatic counters enclose background too; require chromatic evidence in that ambiguous case.
    const v = band.map((c, i) => c - bg[i]!);
    const chromatic = Math.max(...v) - Math.min(...v) > CHROMATIC;
    // A band that shades from one hue to another is chromatic by nature: solid black or grey glyphs whose counters or halo
    // hold paper-ish pixels are not an outlined light face, however they read after recompression.
    if (delta(fill, band) <= FACE_DIST.band || consistent / enclosed <= FACE_AGREE.share || (delta(fill, bg) <= FACE_DIST.bg && !chromatic) || (kind === "mask" && !chromatic)) return undefined;
    const solid = outside.map((v) => 1 - v), depth = distance(solid, w, h, 0), widths: number[] = [];
    for (let p = 0; p < m.length; p++) if (inside[p]) widths.push(depth[p]!);
    widths.sort((a, b) => a - b);
    const width = (widths[Math.floor(widths.length * OUTLINE_W.pct)] ?? 0) - 1; // not tuned: the - 1 is the antialiasing px of the depth
    if (width < OUTLINE_W.min || width > glyphH * OUTLINE_W.max) return undefined;
    return { fill, outline: { color: band, width: Math.round(width * 10) / 10 } };
  };
  let result: (LetterStyle & { holed?: true }) | undefined = inferOutline(ink, "ink"); // `holed`: the face was read from the holes of the glow (below), `measureStyle` keeps it
  if (!result) {
    // commonColor can select the face, not the band. One secondary palette candidate is enough;
    // reject colours along the face→surface segment, which are ordinary antialiasing/glow.
    const palette = new Map<number, Channels>();
    const vr = ink[0] - bg[0], vg = ink[1] - bg[1], vb = ink[2] - bg[2], norm = contrast * contrast;
    for (let p = 0; p < m.length; p++) {
      if (!m[p] || pixelDelta(p, ink) < BAND_PIXEL.ink || pixelDelta(p, bg) < BAND_PIXEL.bg) continue;
      const i = offset(p), r = px[i]! - bg[0], g = px[i + 1]! - bg[1], b = px[i + 2]! - bg[2];
      const a = Math.max(0, Math.min(1, (r * vr + g * vg + b * vb) / norm));
      if (Math.hypot(r - a * vr, g - a * vg, b - a * vb) < BAND_PIXEL.off) continue;
      const key = ((px[i]! >> 5) << 6) | ((px[i + 1]! >> 5) << 3) | (px[i + 2]! >> 5);
      const bucket = palette.get(key) ?? channels();
      if (!palette.has(key)) palette.set(key, bucket);
      append(bucket, p);
    }
    let best: Channels | undefined;
    for (const bucket of palette.values()) if (!best || bucket[0].length > best[0].length) best = bucket;
    if (best && best[0].length >= MIN_SAMPLES) result = inferOutline(color(best), "band");
  }
  if (!result) {
    // An outline that shades from one hue to another is no single band colour, yet the glyphs are still rings round a
    // face: take the whole mask as the band.
    const rim = channels();
    for (let p = 0; p < m.length; p++) if (m[p]) append(rim, p);
    result = inferOutline(color(rim), "mask");
  }
  result ??= { fill: ink };

  // Recover the opaque fill independently of the erase mask, which often includes the whole halo.
  // For hollow lettering the enclosed fill is already known and its exterior band is opaque.
  const core = new Uint8Array(m.length), coreSamples = channels();
  const depth = distance(wall, w, h, 0);
  for (let p = 0; p < m.length; p++) if (wall[p] && depth[p]! >= Math.max(CORE_DEPTH.floor, glyphH * CORE_DEPTH.share)) append(coreSamples, p);
  const fill = result.outline ? result.fill : coreSamples[0].length >= MIN_SAMPLES ? color(coreSamples) : ink;
  if (face) core.set(face.core);
  else for (let p = 0; p < m.length; p++) if (m[p] && pixelDelta(p, result.outline?.color ?? fill) < CORE_TOL) core[p] = 1;
  const radii = distance(core, w, h, 1), maxR = Math.min(RINGS.cap, Math.max(RINGS.floor, Math.ceil(glyphH * RINGS.share)));
  const rings = Array.from({ length: maxR + 1 }, channels);
  for (let p = 0; p < m.length; p++) {
    const r = Math.round(radii[p]!);
    // Cropped rings bias the profile: omit pixels at the mask edge.
    if (r > 0 && r <= maxR && p % w > 0 && p % w < w - 1 && p >= w && p < m.length - w) append(rings[r]!, p);
  }
  const colors = rings.map((a) => a[0].length >= MIN_SAMPLES ? color(a) : undefined);
  // The supplied surface may be a median from distant art. Prefer a locally coherent outer ring.
  const far = colors[maxR] ?? bg;
  if (delta(far, bg) > GLOW_GATE.far) return result.outline ? result : undefined;
  const vector = fill.map((c, i) => c - far[i]!), norm = vector.reduce((s, v) => s + v * v, 0);
  if (norm < GLOW_GATE.norm) return result.outline ? result : undefined;
  const points: [number, number][] = [];
  for (let r = GLOW_FIT.r0; r <= maxR; r++) {
    const c = colors[r];
    if (!c) continue;
    const alpha = c.reduce((s, v, i) => s + (v - far[i]!) * vector[i]!, 0) / norm;
    const error = Math.hypot(...c.map((v, i) => v - far[i]! - alpha * vector[i]!));
    if (alpha > GLOW_FIT.alphaMin && alpha < (face ? 1 : GLOW_FIT.alphaMax) && error < GLOW_FIT.error) points.push([r, alpha]);
  }
  // A thin pale border can precede the halo's peak; fit only the descending halo, not that dip.
  const peak = points.reduce((best, p, i) => p[1] > points[best]![1] ? i : best, 0);
  points.splice(0, peak);
  if (points.length >= GLOW_FIT.points && points.at(-1)![1] < points[0]![1] * GLOW_FIT.decay) {
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const [r, a] of points) { const x = r * r, y = Math.log(a); sx += x; sy += y; sxx += x * x; sxy += x * y; }
    const n = points.length, slope = (n * sxy - sx * sy) / (n * sxx - sx * sx), intercept = (sy - slope * sx) / n;
    const sigma = Math.sqrt(-1 / (2 * slope)), strength = Math.exp(intercept);
    const residual = points.reduce((s, [r, a]) => s + (Math.log(a) - intercept - slope * r * r) ** 2, 0) / n;
    let coherent = 0, tested = 0;
    // A median alone can hide a one-sided shadow or neighbouring artwork. Require most individual
    // ring pixels to agree with both the halo hue and the fitted falloff.
    for (let p = 0; p < m.length; p++) {
      const r = radii[p]!;
      if (r < points[0]![0] || r > points.at(-1)![0]) continue;
      const predicted = strength * Math.exp(slope * r * r), i = offset(p);
      tested++;
      if (Math.hypot(px[i]! - far[0] - predicted * vector[0]!, px[i + 1]! - far[1] - predicted * vector[1]!, px[i + 2]! - far[2] - predicted * vector[2]!) < GLOW_FIT.coherentTol) coherent++;
    }
    // `sigma <=` also rejects a fit that rises or is flat (a NaN sigma, which would give a NaN radius); `tested` is at least 40 here, see GLOW_FIT
    if (sigma <= glyphH * GLOW_FIT.sigmaMax && strength >= GLOW_FIT.strengthMin && (face || strength <= GLOW_FIT.strengthMax) && residual < GLOW_FIT.residual && coherent / tested > GLOW_FIT.coherent) {
      result.fill = face?.fill ?? fill;
      result.glow = { color: fill, radius: Math.round(sigma * 20) / 10, strength: Math.round(Math.min(strength, GLOW_FIT.strengthMax) * 100) / 100 }; // not tuned: output rounding, radius 2σ to 0.1 px
      if (face) { result.holed = true; result.ink = face.ink; }
      // A pale ring between an opaque coloured core and its halo is an outline, not antialiasing:
      // its distance from the surface must dip and then increase again outside it.
      const haloPeak = points[0]![0];
      let trough = 1;
      for (let r = 2; r < haloPeak; r++) if (colors[r] && delta(colors[r]!, far) <= delta(colors[trough] ?? fill, far)) trough = r; // not tuned: the search starts at ring 2 (ring 1 is the core edge) and takes the nearest ring of the pale minimum
      if (!face && !result.outline && trough >= 2 && colors[trough] && delta(colors[trough]!, far) < delta(colors[haloPeak]!, far) * TROUGH.dip && delta(colors[trough]!, far) < Math.sqrt(norm) * TROUGH.depth) {
        // ...unless it is the face: white strokes inside a coloured glow lie in the holes of the strong ink (pixels over `MIN_CONTRAST` from the surface) and are thicker than an outline
        const strong = m.map((v, p) => v && pixelDelta(p, bg) > MIN_CONTRAST ? 1 : 0), open = exterior(strong, w, h);
        const holes = m.map((v, p) => v && !strong[p] && !open[p] ? 1 : 0), thick = distance(holes, w, h, 0), strokes = channels();
        let ring = 0, stroke = 0;
        for (let p = 0; p < m.length; p++) {
          if (thick[p]! >= PALE_FACE.deep) append(strokes, p);
          if (m[p] && Math.round(radii[p]!) === trough) { ring++; if (thick[p]! >= PALE_FACE.deep) stroke++; }
        }
        if (stroke > ring * PALE_FACE.share && strokes[0].length >= MIN_SAMPLES) {
          // the glow was fitted from the orange body, whose rings start where the glow's plateau ends: measure it again outward from the face
          const inkBox = bounds({ x, y, w, h, m: holes }) ?? undefined; // the whole face, thin strokes (a tilde) included: the box the English is centred on
          const again = measure(px, W, mask, bg, ink, glyphH, { core: Uint8Array.from(thick, (d) => d >= PALE_FACE.deep ? 1 : 0), fill: color(strokes), ink: inkBox });
          if (again?.glow) return again;
          result.fill = color(strokes); result.holed = true; result.ink = inkBox;
        } else result.outline = { color: colors[trough]!, width: Math.max(1, trough - 1.5) };
      }
    }
  }
  return result.outline || result.glow ? result : undefined;
}

/**
 * `measure`, else the halo of thin strokes: lettering whose outline is a thick rim of one colour round a face `ink` of
 * another (black strokes in a 5 px white halo on grey art). `measure` reads an outline as an enclosed fill, which thin
 * strokes blurred by compression fail (their enclosed pixels are mostly antialiasing), so the mask is read by depth here:
 * the rim (the mask's outer pixels that differ from the surface) must lie off the face→surface line, beyond the surface
 * or in another hue, as antialiasing and blur never do; its width is the layers that stay near the rim colour.
 */
export function measureStyle(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, ink: Rgb, glyphH: number): LetterStyle | undefined {
  const style = measure(px, W, mask, bg, ink, glyphH) ?? haloStyle(px, W, mask, bg, ink);
  if (style && "holed" in style && style.holed) { delete style.holed; return style; }
  // an outlined face was read from what the outline encloses; any other face is the lettering's own core. Only `fill` changes: a glow
  // keeps the colour its fit was validated against (`measure`'s own fill: the halo's pixels lie on that colour's line to the
  // surface), so `coreFace` replacing `fill` but not `glow.color` is intended.
  const face = style?.outline ? undefined : coreFace(px, W, mask, bg, ink);
  return style && face ? { ...style, fill: face.fill } : style ?? face;
}

/** `coreFace` (plain coloured lettering, left to the pen logic when grey): `chroma` 40: lettering whose ink spans less than this over its channels is grey, black or white; 469 decisions on 59 pages: 440 grey (under 40), 29 chromatic; tuning nearest grey 0 (ja-fix p4, a gap of 100%), nearest chromatic none; validation nearest grey 6 (-85%, es-strip es-120 p2), nearest chromatic 68 (+70%, ko-strip-116 p1): a gap; mutation -10% / +10% no page in
 * band, off 3 of 50 (6 units). `strong` 0.5: the face's pixels are at least this share as far from the surface as the ink; `reach` 4: only mask pixels within 4 px of the mask (the face's brighter core can lie just outside the tolerance that made it; the test catches -1 and off, not +1): reach is 3.83M per-pixel decisions on 8 pages, 1.26M within, a continuum (4 / 4.24, kuaikan-855123 p4), mutation -1 1 of 5 pages (1 unit [fg, style]), +1 2 of 5 (2), off 3 of 5 (4); strong -10% 3 of 5 pages (9 units), +10% 3 of 5 (9), off 3 of 5
 * (11). `floor` 1.5 / `pct` 0.9 / `share` 0.5: the face is taken from pixels at least `share` of the `pct` percentile of the depth into the solid, and at least `floor` px (the deeper half of the strong pixels): -10% 2 of 5 pages (4 / 5 / 4 units), +10% 0 / 2 / 2, off 2 / - / 3 (4 / - / 6). `hue` 90: only pixels within this of the ink are face (its hue family): 250479 decisions, 243612 within; a continuum (89.99 / 90.01, es-strip es-121 p3 / p1), THIN; mutation -10% 3 of 5 pages
 * (8 units), +10% 3 of 5 (7), off 3 of 5 (9). `shift` 12: a face within 12 of the ink is the ink (no change): 29 reads, 25 at or above, 4 below; nearest above 12.53 (+4.4%, THIN, es-strip es-121 p1), nearest below 9.17 (-23.6%); mutation -10% no page in band, +10% 2 of 3 pages (2 units), off 2 of 3 (2). The 20 samples a core needs are `MIN_SAMPLES`. No ja-fix page decides any of these but `chroma` (grey pages). Tests (`rules-style`): `"lettering whose ink spans less than 40 in a
 * channel is left to the pen logic"`, `"the face is read from pixels at least half as far from the surface as the ink"`, `"the face is read from pixels within 90 of the ink"`, `"a face within 12 of the ink is the ink"`, `"a face needs 20 core pixels, 1.5 px deep"`, `"the face is read from pixels deeper than half the 90th percentile depth"`, `"the core of lettering may lie up to 4 px outside its mask"`. */
const FACE = { chroma: 40, strong: 0.5, reach: 4, floor: 1.5, pct: 0.9, share: 0.5, hue: 90, shift: 12 };
/**
 * Plain coloured lettering: the colour of the face's core. `ink` is the commonest 32-level bucket, and thin lettering is
 * mostly its own rim (a darker crimson edge round a hot pink face, antialiasing), so the English came out as the rim.
 * The face lies deepest inside the strong pixels (those at least half as far from the surface as the ink, up to 4 px
 * from the mask: the face's brighter core can lie just outside the tolerance that made the mask), and is taken from
 * the deeper half of them, restricted to the ink's hue family. Grey, black and white lettering (little chroma) is left
 * to the pen logic that traced it.
 */
function coreFace(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, ink: Rgb): LetterStyle | undefined {
  if (Math.max(...ink) - Math.min(...ink) < FACE.chroma) return undefined;
  const { x, y, w, h, m } = mask, strong = delta(ink, bg) * FACE.strong, reach = distance(m, w, h, 1), solid = new Uint8Array(m.length);
  const at = (p: number): Rgb => { const i = ((y + Math.floor(p / w)) * W + x + p % w) * 4; return [px[i]!, px[i + 1]!, px[i + 2]!]; };
  for (let p = 0; p < m.length; p++) if (reach[p]! <= FACE.reach && delta(at(p), bg) >= strong) solid[p] = 1;
  const depth = distance(solid, w, h, 0), depths: number[] = [];
  for (let p = 0; p < m.length; p++) if (solid[p]) depths.push(depth[p]!);
  depths.sort((a, b) => a - b);
  const deep = Math.max(FACE.floor, (depths[Math.floor(depths.length * FACE.pct)] ?? 0) * FACE.share), core: Rgb[] = [];
  for (let p = 0; p < m.length; p++) if (solid[p] && depth[p]! >= deep) { const c = at(p); if (delta(c, ink) <= FACE.hue) core.push(c); }
  if (core.length < MIN_SAMPLES) return undefined;
  const face: Rgb = [median(core.map((c) => c[0])), median(core.map((c) => c[1])), median(core.map((c) => c[2]))];
  return delta(face, ink) >= FACE.shift ? { fill: face } : undefined;
}

/** `haloStyle` reads thin lettering whose outline is a thick rim of one colour (a halo) when `measure` fails. `deep` 4: the mask must be at least this deep (a distance from its outside) to hold a stroke under a rim; 471 masks on 59 pages: 71 shallower, 400 not; tuning nearest shallower 3.83 (-4.3%, p9 [4,1611,130,1754]), nearest deeper 4.0 (0.0%, p69): THIN; validation 3.83 (raw-review p2) / 4.0 (ja-b1 p13); mutation -10% 0 of 30 pages, +10% 0 of 23, off 0 of 30
 * (invisible: the mutants changed no `style` field). Test `rules-style "a halo needs a depth of 4 inside the mask"` (a rim 2 px wide round 1 px strokes, depth 3.6: nothing; 3 px round 2 px strokes: a halo): it fails for 3.6, 4.4 and off. `level` 10: a depth layer of fewer than 10 pixels is not read in the width walk (the deepest layers of a small mask; at a corner of its crop they would split the halo): 111
 * reads, 2 fewer (1 px, 90% under), 109 not (nearest 16, +60%); mutation -10% / +10% no page in band, off 0 of 1; test `rules-style "the width of the halo is its layers nearer the rim colour than the face and the surface, from layers of 10 pixels"` (a speck in the corner of its crop, which reads as a halo of width 1 with the rule, and as nothing without it; 11 is not told apart). */
const HALO = { deep: 4, level: 10 };
/** The rim of `haloStyle`: the mask's outer pixels (depth at most `depth` 3) that differ from the surface by more than `bg` 45 and from the face by at least `face` 120 (not the face's own antialiasing, nor dark art edges); the rim's median colour must also differ from the face by `face` (the median of four hues each 120 from the face need not be), and lie beyond the surface or off the face-to-surface line: not under `alpha`
 * 1.15 of the way to the surface with an offset under `off` 40 (that is antialiasing, not a halo); more than `share` 0.55 of the samples must lie within `near` 45 of the median (one band, not scattered art). Per-pixel and per-sample decisions: `depth` 4.66M pixels (3.09M within 3), nearest 3.0 (0.0%) and 3.41 (-13.8%, ja-fix p4); mutation -10% 1 of 47 pages (1 unit [style]), +10% 1 of 47 (1), off 1 of 47 (1). `bg` 3.09M, 2.78M above 45,
 * tuning nearest above 45.03 (+0.07%), below 41.57 (-7.6%, p4); mutation all 0 of 47 pages (invisible). `face` 2.78M: 1.33M at or above 120, tuning 120.669 (+0.56%, p3) and 119.51 (-0.41%, p4): a continuum, THIN; the median check (397 rims, none under 120): tuning nearest 256 (p10), validation nearest 126.7 (+5.6%, es-strip es-121 p1, THIN); mutation -10% 0 of 47 pages, +10% 0 of 45, off 1 of 47 (1 unit [style]). `alpha` 397 rims: 389 under 1.15, 8 over; tuning nearest under 0.7045 (-38.7%, p12), no ja-fix fail; validation under 1.1306 (-1.7%, ja-b1 p104),
 * over 1.2115 (+5.4%, p120): THIN; mutation -10% 0 of 1 page, +10% 1 of 2 (1 unit), off 4 of 47 (10 units [fg, style]). `off` 389: 388 under 40, 1 over (116.1, +190%); nearest under 21.95 (-45%); mutation -10% / +10% no page in band, off 4 of 47 (10). `near` 31020 samples on 7 pages, 28568 within 45, a continuum (44.93 / 45.02, es-strip es-121 p2), THIN; mutation 0 of 3 pages each (invisible). `share`: 9 rims, 1 rejected (72 of the samples against 0.55 of them: -31%), 8 kept (nearest 114, +35%); mutation -10% / +10% no page in
 * band, off 0 of 1. On ja-fix the `alpha` and `off` gates only pass, far from their cut-offs (p12, p4). Tests (`rules-style`): `"a rim must be 120 from the face and more than 45 from the surface"`, `"a rim beyond the surface is a halo from 1.15 of the way to it; one between the face and the surface only if it is 40 off that line"`, `"a rim of two colours is one band when 55% of its samples are within 45 of the median"`, `"the rim is read from the three outermost layers of the mask"` (separates -10% and off of `depth`; +10% (3.3) selects the same layers), `"the rim needs 20 samples"`; and the guards `style "a rim of
 * scattered hues is no halo when its median is not 120 from the face, though every sample is"` and `"a rim of four hues each 35 from its median is one band"`. */
const RIM = { depth: 3, bg: 45, face: 120, alpha: 1.15, off: 40, near: 45, share: 0.55 };
/** The glyph size `em` of a halo (`haloStyle`): the shorter of the typical horizontal and vertical runs of the mask (the `pct` 0.9 percentile of each row's or column's longest run, since a stroke crosses only part of a glyph and art stuck to the mask only lengthens runs; runs under `run` 3 px are specks and are not counted, nor are empty rows), less the halo on both sides. A rim wider than `width` 0.35 of that size is art, not an outline.
 * `run`: 4222 rows and columns on 5 validation pages, 2711 at least 3, 1511 shorter; nearest at 3 (0.0%, ja-b1 p120), shorter 2 (-33%); mutation -1 0 of 2 pages, +1 0 of 3, off 1 of 4 (1 unit [style]). `pct` (a percentile): mutation 0.81 1 of 4 pages (1 unit), 0.99 1 of 4 (1). `width`: 7 halos, 6 within (nearest width 13 px against the 0.35 em allowed, -9.4%, THIN, zh-b1 p22), 1 art (54 px, +145% over what is allowed, ja-b1 p104); mutation -10% / +10% no page in band, off 1 of 1 (1 unit). Deleted with proof (b): the floor `Math.max(span - 2 * width, span * 0.5)` and `em > 0`: a halo that passes has `width <= 0.35 em` with `width >= 1`, so `em = span - 2 * width` is at least 2.86 and
 * the floor arm (active only when width is over a quarter of the span) could never pass either; exhaustive over span 0..4000, width 1..2000 (`fixtures/scratch/P7EraseD/ev/proof-em.ts`: 8,002,000 pairs, 1,645,514 pass, 0 differ in pass or in em). Tests (`rules-style`): `"the glyph size is read from runs of at least 3 pixels: shorter runs are specks"` (pins `run` -1 / +1 and `pct` -10% / +10%), `"a halo wider than 35% of the glyph is art, not an outline"` (6 px against a size of 16 or 18). */
const EM = { run: 3, pct: 0.9, width: 0.35 };
function haloStyle(px: Uint8Array | Uint8ClampedArray, W: number, mask: Mask, bg: Rgb, face: Rgb): LetterStyle | undefined {
  const { x, y, w, h, m } = mask;
  // Guards the mask: under 3 px a side it holds no stroke, and with no unset pixel (a 1×1 mask [1], or any solid rectangle) there is
  // no rim, `distance` stays at its 1e6 sentinel, `deepest` passes the depth gate and `levels` allocates a million groups. Never
  // fired on the 50-page suite; kept for those masks; not tuned: a degenerate-mask guard.
  if (w < 3 || h < 3 || m.length !== w * h || !m.includes(0)) return undefined;
  const depth = distance(m, w, h, 0);
  let deepest = 0;
  for (let p = 0; p < m.length; p++) if (m[p]) deepest = Math.max(deepest, depth[p]!);
  if (deepest < HALO.deep) return undefined;
  const at = (p: number): Rgb => { const i = ((y + Math.floor(p / w)) * W + x + p % w) * 4; return [px[i]!, px[i + 1]!, px[i + 2]!]; };
  const rim = channels(), levels = Array.from({ length: Math.ceil(deepest) + 1 }, channels);
  const sample = (a: Channels, c: Rgb) => { for (let k = 0; k < 3; k++) a[k]!.push(c[k]!); }; // not tuned: RGB channels
  for (let p = 0; p < m.length; p++) {
    if (!m[p]) continue;
    const c = at(p), d = depth[p]!;
    sample(levels[Math.round(d)]!, c);
    if (d <= RIM.depth && delta(c, bg) > RIM.bg && delta(c, face) >= RIM.face) sample(rim, c); // not the face's own antialiasing, nor dark art edges
  }
  if (rim[0].length < MIN_SAMPLES) return undefined;
  const band = color(rim);
  // the face is the caller's; the outline is a rim lighter or darker than both it and the surface
  const v = bg.map((c, i) => c - face[i]!), r = band.map((c, i) => c - face[i]!), norm = v.reduce((s, c) => s + c * c, 0);
  // The rim must also differ from the face as a whole: each rim sample is 120 from the face, yet their per-channel median need
  // not be (four rims at (243,163,128), (243,128,163), (243,93,128), (243,128,93) round a face (128,128,128) have a median
  // 115 away). Never fired on the 50-page suite; kept for that scatter of hues.
  if (!norm || delta(band, face) < RIM.face) return undefined;
  const alpha = r.reduce((s, c, i) => s + c * v[i]!, 0) / norm, off = Math.hypot(...r.map((c, i) => c - alpha * v[i]!));
  if (alpha < RIM.alpha && off < RIM.off) return undefined; // between the face and the surface: antialiasing, not a halo
  let near = 0;
  for (let i = 0; i < rim[0].length; i++) if (Math.hypot(rim[0][i]! - band[0], rim[1][i]! - band[1], rim[2][i]! - band[2]) < RIM.near) near++;
  if (near < rim[0].length * RIM.share) return undefined;
  // the visible halo: depth layers nearer the rim colour than the face and the surface (halfway down each blurred edge)
  let width = 0;
  for (const level of levels.slice(1)) {
    if (level[0].length < HALO.level) continue;
    const c = color(level);
    if (delta(c, band) < delta(c, face) && delta(c, band) < delta(c, bg)) width++; else if (width) break;
  }
  if (!width) return undefined;
  // glyph size: the shorter of the typical horizontal and vertical runs of the mask (a vertical column's width, a line's
  // height; the 90th percentile of the rows' or columns' longest runs, since a stroke crosses only part of a glyph and art
  // stuck to the mask only lengthens runs), less the halo on both sides
  const typical = (at: (a: number, b: number) => number, n: number, len: number) => {
    const longest: number[] = [];
    for (let a = 0; a < n; a++) {
      let run = 0, best = 0;
      for (let b = 0; b < len; b++) { run = at(a, b) ? run + 1 : 0; best = Math.max(best, run); }
      if (best >= EM.run) longest.push(best);
    }
    return longest.sort((p, q) => p - q)[Math.floor(longest.length * EM.pct)] ?? 0;
  };
  const span = Math.min(typical((a, b) => m[a * w + b]!, h, w), typical((a, b) => m[b * w + a]!, w, h)), em = span - 2 * width;
  return width <= em * EM.width ? { fill: face, outline: { color: band, width }, em: Math.round(em * 10) / 10 } : undefined; // a rim wider than that is art
}
