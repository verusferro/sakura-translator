// Take the translated lettering off the page. Speech bubbles get their whole flat interior painted in one colour; text on
// an otherwise flat surface is painted out with that surface's colour; text over art is rebuilt by AOT inpainting.
// Everything is analysed on the untouched pixels first (neighbouring bubbles overlap), then painted.
import { inpaint, type Inpainter, type Route } from "./inpaint";
import { artMask, bounds, bubbleInterior, components, count, dilate, drawings, exclude, FLAT_SURROUND, flatCaption, glowMask, glyphMask, haloedGlyphs, HALO, inkOf, keepOwn, luma, maskRing, outlinedLetters, ownHue, ownInk, paint, paintPlane, ringStats, roomSpans, rubyInk, smoothSurface, soak, unite, type Box, type Mask, type Plane, type Rgb, type Traced } from "./pixels";
import { measureStyle, type LetterStyle } from "./style";

/** Where English may be laid out in a flat-filled bubble: see `interiorSpans`. `lobes`: the room of each lobe of a peanut balloon, left to right. */
export type Interior = { y0: number; step: number; spans: [number, number][]; shape?: true; lobes?: { y0: number; step: number; spans: [number, number][] }[] };
/** `text`: the lettering's box; `free`: it isn't inside a detected bubble; `ruby`: OCR's furigana columns beside it.
 * `bubble`: the balloon the lettering is in (its detector box, or the hull of the boxes of one balloon) and `columns`: every
 * lettering box in it, which seed its flood: both are decided once by the pipeline. `keep`: text that stays as drawn, no part of this job's erase (never traced, flooded or painted). */
export type Job = { text: Box; free: boolean; keep?: Box[]; ruby?: Box[]; bubble?: Box; detected?: Box; columns?: Box[] };
/**
 * `box`: the rectangle containing the validated erase patch. `bg`: the surface colour; `fg`: the lettering's.
 * `glyphH`: source line height. `stroke`: the surface is rebuilt art, so English needs an outline in `bg`. `flat`: the ring round the lettering is one flat surface (`FLAT_SURROUND`): the paper it stands on goes on round it.
 * `area`: a pixel-validated bounded rectangular caption interior: where the English goes, and all of the unit's lettering (nothing outside it is traced or erased, the frame stays).
 * `rejected`: why no validated erase exists; nothing of the job was painted, so the caller keeps the original lettering
 * and draws no English for it (`erased` is false).
 */
export type Cleaned = { box: Box; erased: boolean; bg: Rgb; fg: Rgb; glyphH?: number; interior?: Interior; area?: Box; stroke?: boolean; pending?: boolean; style?: LetterStyle; rejected?: string; flat?: boolean };
type Page = { data: Uint8ClampedArray | Uint8Array; width: number; height: number };
/** A job analysed, not yet painted (see `cleaner`). */
export type Plan = { out: Cleaned; padded: Box; fills: [Mask, Rgb][]; planes: [Mask, Plane][]; art?: Mask; snap?: Rgb; route?: Route; frame?: Box[] };

/** Pixels a patch extends past what was painted, copied unchanged: the browser smooths the page image when it scales it,
 * which bleeds the hidden 253s under a patch edge into the visible pixels beside it as a faint outline of its rectangle; also the pad of a unit's `box` (`out.box`). A size, so no pass or fail:
 * every erased unit uses it (49 pages, 539 decisions). Inherited, tuned on no page. Mutation (erase side, stub net): 1 px, 3 px and none change `box` and `patch` on every unit of the 3 pages screened (zh-soshiki-2 p6 8 units, p39 4, kuaikan-853722 p3 3) and nothing else.
 * Looked at: the changed pixels are the copied ring one pixel wider or narrower around the erase (at most 17 px of the render differ by more than 8 levels), invisible at 1:1. Test: clean.test.ts "patch cutouts copy painted pixels plus a 2 px seam ...". */
const SEAM = 2;
/**
 * How far (px) a bubble's outline reaches in from its detector box, antialiasing included. Ink within it of a bubble fill is the outline's
 * own fringe (`fringe`, `unfleck`), and nothing is erased in a rejected bubble within it of the box (`band`, the halo's region), so
 * dilating the lettering never eats into the outline. It was three separate 3s. Not measured separately: the suite never ran with another value. A size, no pass or fail (255 decisions on 46 pages). Mutation (erase side, stub net): 2 px and none change the
 * erase of 3 units on kuaikan-853722 p3 (`box`, `stroke`, `pending`, `patch`), 4 px changes 2 (`patch`). Looked at (kuaikan-853722 p3, the two units of the bubble "去打工?"; the real net was not in the run): at 2 px and none a fragment at the top of the unit is no longer sent to the net (504 px of the render differ, the unit loses `stroke` and `pending`), at 4 px the same place differs by 86 px: the real repaint of that fragment is not seen, so verdict unclear. Test: clean.test.ts "flecks of a bubble's outline just past the fill are left alone ..." (fails at 0, 1, 2, not at 4).
 */
const EDGE = 3;

/** Lossless patch pixels: opaque on what was painted and a SEAM-px copy of the page around it; the rest of the box (the
 * corners of a bubble's rectangular bounds) stays transparent. */
export function patchPixels(img: Page, box: Box, masks: Mask[]): { data: Uint8ClampedArray; width: number; height: number } {
  const width = box.x2 - box.x1, height = box.y2 - box.y1, data = new Uint8ClampedArray(width * height * 4), set = new Uint8Array(width * height);
  for (const m of masks) {
    const x1 = Math.max(box.x1, m.x), y1 = Math.max(box.y1, m.y);
    const x2 = Math.min(box.x2, m.x + m.w), y2 = Math.min(box.y2, m.y + m.h);
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) if (m.m[(y - m.y) * m.w + x - m.x]) set[(y - box.y1) * width + x - box.x1] = 1;
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let near = false;
    for (let dy = -SEAM; dy <= SEAM && !near; dy++) for (let dx = -SEAM; dx <= SEAM && !near; dx++) {
      const u = x + dx, v = y + dy;
      near = u >= 0 && v >= 0 && u < width && v < height && set[v * width + u] === 1;
    }
    if (!near) continue;
    const i = ((box.y1 + y) * img.width + box.x1 + x) * 4, o = (y * width + x) * 4;
    data[o] = img.data[i]!; data[o + 1] = img.data[i + 1]!; data[o + 2] = img.data[i + 2]!; data[o + 3] = 255;
  }
  return { data, width, height };
}

/** A pixel away from the lettering is flat when every channel is within this many levels of the surface (pass = flat, counted for `HALO_FLAT_SHARE`). A per-pixel level, so the nearest pass and fail are a continuum: the suite's 7 pages that reach `haloMask` give 120,717 decisions, 92,650 flat and 28,067 not,
 * the nearest pass 12 and fail 13 (8.3% above) on both ja-fix p12 [198,1369,452,1686] and validation zh-b1 p13 [825,394,966,630]; 787 decisions lie within 10% (THIN). Inherited ("not varied"), tuned on none. Mutation (erase side, stub net): 10.8 (-10%) changes 1 unit (es-121 p3 [the pink bubble "¡NOY A DEVORARTE ESTE PENE HASTA DEJARTE SECO!~"]), 13.2 changes none, off (every pixel flat, so the halo is always attempted)
 * changes 1 unit (ja-b1 p104, 45 px). Looked at: at -10% the third line of that bubble keeps its pink glow after the erase (21,738 px differ: the share of flat pixels falls just under `HALO_FLAT_SHARE`, no halo is taken, and the glow stays): worse; off is neutral. So the value sits close to the edge of what is needed on a validation page (es-121 p3): not moved (no ja-fix evidence). Test: rules-clean.test.ts "the faint halo is taken only when 90% of the pixels away from the lettering are within 12 levels of the surface". */
const HALO_FLAT_LEVEL = 12;
/** The halo is grown only when at least this share of the pixels of the box beyond `HALO` px of the lettering are flat (pass = flat enough, halo grown; written as `flat < away * HALO_FLAT_SHARE` returning the mask unchanged). Of the 8 calls of the 7 pages the suite reaches it on, 6 grow the halo (share 0.90 to 1.00) and 2 do not (0.08 to 0.86, the nearest 0.89):
 * grown: nearest ja-fix p11 [82,324,182,545] 0.917 (+1.8%), validation es-112 p8 [245,2860,621,2975] 1.0 (+11%); left: nearest ja-fix p12 [198,1369,452,1686] 0.891 (-0.95%, THIN), validation zh-b1 p13 [825,394,966,630] 0.759 (-15.7%). THIN on the tuning set on both sides (the three calls of ja-fix lie 1-2% from the cut-off). Tuned on es-120 p1 in 0.3.5, no held-out of its own; the share is unresolved.
 * Mutation (erase side): 0.81 changes 3 units on 2 pages (korean-116 p1, es-120 p2), 0.99 1 unit (ja-fix p11), off (always attempted) 1 unit (ja-b1 p104, 45 px). Looked at: at 0.81 the halo is also grown on units whose flat share is 0.81-0.89 and the grown mask takes a band along the top edge of the box (korean-116 p1 [the bubble "PRETENDIENDO SER DURA Y FINA..."] 2196 px, es-120 p2 ["¡ES UNA VICTORIA TOTAL..."] 1827 px of the render): neutral to slightly worse (more of the page is painted), none better; 0.99 and off change a few px. Test: rules-clean.test.ts "the faint halo is taken only when 90% of the pixels away from the lettering are within 12 levels of the surface". */
const HALO_FLAT_SHARE = 0.9;
/** A halo pixel is at least this many levels off the surface in its worst channel (an exact surface pixel is no halo: JPEG ringing is off by 1 or more). Pass = candidate. Per-pixel: 39,155 decisions on the 2 pages that reach it, 1,992 pass, 37,163 fail (all of them exactly the surface); nearest pass 1 (0%), nearest fail 0 (100%), 604 decisions at the
 * cut-off on a pass (ja-fix p11 [82,324,182,545], validation es-112 p8 [245,2860,621,2975]). Mutation (erase side): 0 (off, exact surface pixels join the chain) changes 2 units on ja-fix p11 (23 and 424 px, `box`, `stroke`, `patch`); looked at: the extra pixels are the bubble outline's hatching ring beside the lettering, painted over: slightly worse. Test: rules-clean.test.ts
 * "the halo takes pixels 1 to 30 levels off the surface chained to the lettering through gaps of up to 3 px, never the surface itself or a dark stroke" (fails at 0). */
const HALO_MIN_OFF = 1;
/** A halo pixel is at most this many levels off the surface in every channel (`haloMask`'s default `tol`; dark strokes, the outline, are further off and never join). Pass = candidate. Per-pixel: 1,992 decisions on 2 pages, 1,389 pass and 603 fail, nearest pass 30 (0%, ja-fix p11) and nearest fail 31 (+3.3%, the same unit): a continuum, THIN, 119 decisions within 10%;
 * validation nearest pass 19 (-36.7%, es-112 p8), no fail. Inherited ("not varied"), tuned on none. Mutation (erase side): 27 / 33 / off change 2 / 3 / 2 pages (korean-116 p1 3 units, es-121 p2 and es-120 p2 2-3 units each, korean-116 p3 1 unit, `patch` only). Looked at: the differences are 1-15 px of the pale ringing at the lettering's edge (korean-116 p3 [the bubble "POR MUCHO QUE INTENTES..."], 15 px): neutral at both. Test: rules-clean.test.ts
 * "the halo takes pixels 1 to 30 levels off the surface chained to the lettering ..." (fails at 20 and 40). */
const HALO_TOL = 30;
/** Halo pixels chain to the lettering through gaps of up to this many px (the `components` reach). A reach, no pass or fail (2 decisions on 2 pages). Mutation (erase side): 2 px and none change the erase of 5 units on korean-116 p1 (unit count 29 to 28: the patches of two units there become one) and 1 unit each on korean-116 p2 and p3;
 * 4 px changes 3 units on korean-116 p1 and 1 unit each on es-121 p2, korean-116 p2 and es-120 p2 (`patch`). Looked at: of the 5 patch pairs compared, 4 differ by 53 px or less (a few px of ringing beside the lettering) and one by 11,720 px: the pair of units of one two-lobed balloon on korean-116 p1 [the bubble "PRETENDIENDO SER DURA Y FINA..."], whose patches merge at a gap of 2 px (11,720 px; the stub net run cannot show whether the real repaint differs): verdict unclear, none visibly better or worse. Inherited, tuned on none. Test: rules-clean.test.ts "the halo takes pixels 1 to 30 levels off the surface chained to the lettering ..." (fails at 1 and 5). */
const HALO_GAP = 3;
/**
 * `s` plus the faint halo of its lettering on a flat surface `bg`: pixels inside `box` that are slightly off the surface
 * (every channel within `tol` = `HALO_TOL`, at least one by `HALO_MIN_OFF`: JPEG ringing) and chained to `s` through gaps of up to `HALO_GAP` px. Dark
 * strokes (the outline) are further off and never join. Unchanged unless the pixels of `box` away from the lettering (beyond `HALO`
 * px of it) are `HALO_FLAT_SHARE` flat (within `HALO_FLAT_LEVEL` levels of `bg`).
 */
export function haloMask(px: Page["data"], w: number, s: Mask, bg: Rgb, box: Box, tol = HALO_TOL): Mask {
  const x1 = Math.max(s.x, box.x1), y1 = Math.max(s.y, box.y1), x2 = Math.min(s.x + s.w, box.x2), y2 = Math.min(s.y + s.h, box.y2);
  const off = (x: number, y: number) => { const i = (y * w + x) * 4; return Math.max(Math.abs(px[i]! - bg[0]), Math.abs(px[i + 1]! - bg[1]), Math.abs(px[i + 2]! - bg[2])); };
  const near = dilate(s, HALO).m;
  let away = 0, flat = 0;
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) if (!near[(y - s.y) * s.w + x - s.x]) { away++; if (off(x, y) <= HALO_FLAT_LEVEL) flat++; }
  if (!away || flat < away * HALO_FLAT_SHARE) return s;
  const cand = new Uint8Array(s.m.length);
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) {
    const q = (y - s.y) * s.w + x - s.x, o = off(x, y);
    if (!s.m[q] && o >= HALO_MIN_OFF && o <= tol) cand[q] = 1;
  }
  // the chains of such pixels (gaps up to 3 px) that start at the lettering
  const m = s.m.slice();
  for (const comp of components(s.m.map((v, q) => v | cand[q]!), s.w, s.h, HALO_GAP).comps) if (comp.some((q) => s.m[q])) for (const q of comp) m[q] = 1;
  return { ...s, m };
}

const centre = (b: Box): [number, number] => [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];
const hull = (a: Box | null, b: Box | null): Box | null => a && b ? { x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) } : a ?? b;
/** The pixels of `a` that are not set in `b` but lie within `r` px of it. */
const fringe = (a: Mask, b: Mask, r: number): Mask => {
  const near = dilate(b, r);
  return {
    ...a,
    m: a.m.map((v, p) => {
      const x = a.x + (p % a.w) - b.x, y = a.y + ((p / a.w) | 0) - b.y, at = y * b.w + x;
      return v && x >= 0 && y >= 0 && x < b.w && y < b.h && near.m[at] && !b.m[at] ? 1 : 0;
    }),
  };
};
/**
 * `a` (a part of `whole`, same rectangle) without its flecks: the 8-connected pieces of `whole` that are at most 2 px thick
 * (no 3×3 block of set pixels) and lie further than `r` px from every set pixel of `anchor` lose their pixels of `a`. A thin piece
 * within `r` px of `anchor` is a stroke of the lettering (an "O" cut by the edge of the fill): all of it that `anchor` does not hold goes, not only what `a` held.
 */
export const unfleck = (a: Mask, whole: Mask, anchor: Mask, r: number): Mask => {
  const near = dilate(anchor, r), m = a.m.slice();
  for (const piece of components(whole.m, whole.w, whole.h, 1).comps) {
    const solid = piece.some((q) => {
      const x = q % whole.w, y = (q - x) / whole.w;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (x + dx < 0 || x + dx >= whole.w || y + dy < 0 || y + dy >= whole.h || !whole.m[q + dy * whole.w + dx]) return false;
      return true;
    });
    if (!solid) { const stroke = piece.some((q) => near.m[q]); for (const q of piece) m[q] = stroke && !anchor.m[q] ? 1 : 0; }
  }
  return { ...a, m };
};
/** The faces-and-outline trace (`outlinedLetters`) replaces the plain trace when it finds more than this many times its pixels (pass = outlined wins; the retry only runs on a surround that is not flat, `FLAT_SURROUND`: the decision `pixels/FLAT_SURROUND.outlined`, 0.8; 25 decisions on 13 pages, 21 retry,
 * 4 do not; nearest retry 0.7878 on ja-fix p11 [86,273,278,541] (-1.5%, THIN) and es-112 p8 0.7884 (-1.5%), nearest no retry 0.8694 on ja-fix p12 [202,1373,448,1682] (+8.7%, THIN) and 0.9026 on es-114 p1 (+12.8%); mutation of that 0.8: 0.72 and 0.88 change no page of 3, off (the retry never runs) changes 1 unit, comic-fuz p1 [1037,463,1181,1053], the same unit as `OUTLINED_RATIO` off).
 * `OUTLINED_RATIO`: 16 decisions on 8 pages, 5 outlined wins and 11 plain stays; ratio of the two counts: nearest win 3.25 (+62.7%, ja-b1 p120 [35,1256,137,1793], validation), nearest loss 1.71 (-14.4%, kuaikan-855123 p4 [552,746,1218,999], validation); ja-fix has only losses, nearest 0.61 (-69.5%, p11 [86,273,278,541]). No decision lies within 10%: **never in band**, so -10% (1.8) and +10% (2.2) change no page
 * (erase side, stub net); off (the outlined trace never wins) changes 1 unit, comic-fuz p1 [1037,463,1181,1053]. Looked at: without it the plain trace takes only scraps of the fence and the stick (30,478 px of the render differ) and the big outlined lettering "これが圧倒的なカリスマ性…!!" stays on the page: clearly worse. Kept. NO behaviour test pins the value: every outlined-lettering scene built so far traces to nothing on the plain trace (`glyphMask` null), where any ratio lets the outlined trace win, so the existing clean.test.ts "white letters in a thick black outline ..." passes at ratio 100000 too; the evidence is the real unit above. Inherited, tuned on none. */
const OUTLINED_RATIO = 2;
/** In a detected bubble the local-contrast mask (`artMask`) is taken as the lettering only when it covers less than this share of the text box (pass = accepted; more is the outline and the art round it); free text takes it at any size. Never fired on the 50-page suite as a decision of its own: 2 decisions on 2 pages (es-120 p2 [427,25184,520,25257] passes at 0.42,
 * -7% THIN; korean-116 p1 fails at 0.70, +55%), none on ja-fix. Mutation: 0.405 (-10%) and off (always accepted) change 1 unit of 1 page (es-120 p2 [the "AH" in a rejected bubble]); 0.495 changes none. Looked at: at 0.405 the unit is rejected, its lettering "AH" stays and no English is drawn: worse. Inherited, tuned on none (no ja-fix evidence, validation only). Kept: clean.test.ts "free text with
 * no glyph trace is erased from its local contrast mask at any size, a detected bubble's only under 45% of the box" and rules-clean.test.ts "a detected bubble takes the local-contrast mask as lettering only under 45% of its text box, free text at any share" (shares 0.426 and 0.478; fails at 0.4, 0.405, 0.495 and 0.5). */
const LOCAL_SHARE = 0.45;
/**
 * The lettering of `text` (`padded`: its box grown for tracing) as a mask, traced against the surface `bg`; null if there is none.
 * `interior`: the bubble's flat interior was validated (the plain trace is exact there); `inBubble`: the unit lies in a detected
 * bubble; `flat`: the ring just outside `text` is flat (`ringStats`).
 */
export function traceLettering(data: Page["data"], W: number, H: number, text: Box, padded: Box, bg: Rgb, ignore: Box[], flat: number, interior: boolean, inBubble: boolean): Traced | null {
  // Lettering is traced against the surface colour. In a rejected bubble, ink attached to its outline/panel is dropped
  // by that trace (connected to the outside), so local-contrast pixels right beside the traced glyphs are added; local
  // contrast alone would take the outline and the art around it for lettering.
  let g = glyphMask(data, W, H, padded, bg, ignore);
  if (!interior) g = haloedGlyphs(data, W, H, padded, bg, ignore, g);
  // Faces in a thick contrasting outline over busy art trace as scraps of art against any one surface (a handful of dark
  // pixels in a column of white letters): when the faces-and-outline trace finds far more, it is the lettering.
  if (!interior && flat < FLAT_SURROUND) { // pixels/FLAT_SURROUND.outlined: see OUTLINED_RATIO
    const outlined = outlinedLetters(data, W, H, padded, ignore), pixels = (t: { mask: Mask } | null) => (t ? count(t.mask.m) : 0);
    if (outlined && pixels(outlined) > OUTLINED_RATIO * pixels(g)) g = outlined;
  }
  // Local contrast (`artMask`), where there is no validated interior: in a bubble it adds the ink attached to the outline that the
  // trace dropped (within 4 px of the traced glyphs); with no trace at all it is the mask itself. In a bubble that mask must take
  // under 45% of the text box (more is the outline and the art round it, not lettering); free text has no outline to mistake and
  // takes it at any size (artMask's own bound is 70% of its box). Never fired on the 50-page suite; kept for free text with no
  // glyph or outlined trace whose mask takes about half its box, which is erased (a bubble's own limit would reject it).
  const local = !interior && (inBubble || !g) ? artMask(data, W, H, text, bg, ignore) : null;
  if (g && local) {
    // not tuned: geometry, ink within 4 px of the traced glyphs is theirs (the comment above)
    const near = dilate(g.mask, 4), m = g.mask.m.slice();
    for (let p = 0; p < local.mask.m.length; p++) {
      if (!local.mask.m[p]) continue;
      const x = local.mask.x + (p % local.mask.w) - g.mask.x, y = local.mask.y + Math.floor(p / local.mask.w) - g.mask.y;
      if (x >= 0 && y >= 0 && x < g.mask.w && y < g.mask.h && near.m[y * g.mask.w + x]) m[y * g.mask.w + x] = 1;
    }
    g = { ...g, mask: { ...g.mask, m }, traced: g.mask };
  } else if (g) g = { ...g, traced: g.mask };
  else if (local && (!inBubble || count(local.mask.m) < LOCAL_SHARE * (text.x2 - text.x1) * (text.y2 - text.y1))) g = local;
  // Nothing traced in a bubble without a validated interior (the unit would be kept as drawn): lettering joined to the outline by a thin faint line (the ghost of a panel edge across the balloon)
  // is dropped whole with it, so trace once more with the lines up to 2 px thick cut (`glyphMask` `split`).
  if (!g && inBubble && !interior) { const cut = glyphMask(data, W, H, padded, bg, ignore, undefined, undefined, false, true); if (cut) g = { ...cut, traced: cut.mask }; }
  return g;
}
/** The surface is light above this luma (pass = light): when nothing of the lettering was traced and none of its ink was found (`inkOf`), a unit is lettered in black on a light surface and white on a dark one. A midpoint of the 0-255 luma range, so either colour is a guess at it: 272 decisions on 49 pages, 267 light, 5 dark; nearest pass luma 167 (+30.5%, ja-b1 p120 [1006,131,1141,469], validation;
 * ja-fix 255), nearest fail 99.6 (-22.2%, stop-smoking es-114 p5 [142,5418,688,5516]); none within 10%, and the value only decides a pen colour when nothing was traced and no ink was found: **never in band**, no ±10% mutant changes a unit, no off mutant. Kept, because a bubble fill whose lettering is not traced still needs a pen colour: rules-clean.test.ts "an untraced lettering is lettered in black on a surface lighter than 128 and white on a darker one" (fails at 100, 115, 141 and 160).
 * Inherited, tuned on none. */
const LIGHT_LUMA = 128;
/** Lettering ink (`rest`) past a validated bubble fill is erased only from this many pixels (pass = erased): fewer is the outline's own antialiasing, repainting it changes nothing and would send the net out for nothing; other units (no fill) erase from one pixel (an emptiness guard, not tuned). 349 decisions on 56 pages (the 3 es-121 strips not re-measured), 4 pass and 345 fail: nearest pass 15 px (+87.5%, zh-b1 p9 [578,1035,821,1629], validation), the others 62, 112 and 172;
 * nearest fail 2 px (-75%, es-120 p2 [298,16986,656,17184]), then 1 px (ja-b1 p104, es-120 p2); the ja-fix fails are 0 px (-100%). Not THIN: no decision lies between 2 and 15, so 7 and 9 change no unit (read off the decision list; the old run had korean-116 p3 [52,5362,413,5480], an "O" of "HIZO" cut by the edge of the fill, at exactly 8 px, on the cut-off: a thin stroke now goes whole, `unfleck`, so that unit has 62 px).
 * Off (0) changed 13 units on 3 pages in the earlier run (zh-soshiki-2 p6 and p39, kuaikan-853722 p3: every fill sends an empty or one-pixel mask to the net and is marked `stroke`, `pending`; no pixel differs). Not re-run. Looked at: +1 is neutral (the same faint speck either way), off is invisible in pixels but marks every unit as repainted by the net. Test: rules-clean.test.ts "outline ink just past a validated bubble fill is erased from 8 px, fewer are left" (an "O" whose solid 4 px ring straddles the edge of the fill: 9, 8 px of it within 3 px of the fill erased, 7 left; fails at 6, 7, 9, 10). */
const REST_MIN = 8;
/** The erase mask is grown by `DILATE_SHARE` of the lettering's line height, rounded, between `DILATE_MIN` and `DILATE_MAX` px (about half to one stroke width), to take the antialiasing and halo round the glyphs. Sizes, not pass/fail (28 decisions on 15 pages, all clamped or rounded). Inherited, tuned on none; `DILATE_SHARE` 0.1.
 * Mutation (erase side, stub net, then looked at): `DILATE_SHARE` -10% / +10% change 1 / 2 units (ja-b1 p104 [the vertical "なんで俺がこんなこと…!"], kuaikan-853722 p3), off (radius = `DILATE_MIN`) changes 1 unit (547 px) and the unit count there: a one-pixel smaller or larger mask, 893 px of the render differ at -10% (a one-pixel ring at the mask edge), 914 at +10%: neutral to slightly worse.
 * `DILATE_MIN` 1: -1 (radius 0 allowed) and off change 1 unit (ja-b1 p120 [the vertical "これマジでいい…!"], 1,746 px): the mask stops at the glyph edge and leaves a one-pixel ring of the glyph's halo round every glyph: worse; +1 (2) changes 2 units (kuaikan-853722 p3, 321 px): neutral. `DILATE_MAX` 4: 3 / 5 / off (no cap) change 1 unit (zh-b1 p9 [the "采到咯!" in the face art]): 3 and 5 differ by 227 and 238 px, no cap by 2,043 px
 * and sends blocks of the face beside the lettering (eye, ear) to the net: worse. Test: rules-clean.test.ts "the erase mask grows by a tenth of the lettering's height, rounded, at least 1 and at most 4 px" (fails at 0, 2, 3, 5, 0.09 and 0.11). */
const DILATE_MIN = 1, DILATE_MAX = 4, DILATE_SHARE = 0.1;
/** After a net repaints a flat surround it returns that surface a little off (252-254 for 255): pixels of the repainted mask within this many levels of the surface, in every channel, go back to it (pass = snapped). Per-pixel, so a continuum: a net repaints about 200,000 mask pixels a page (es-120 p2, es-121 p1-p3, korean-116 p1 and p3), the nearest passes lie at exactly 3 levels (0%, thousands per page)
 * and the nearest fails at 4 (+33%, 6 to 18,000 per page, THIN per pixel). Inherited, tuned on none. Mutation (erase side): off (no snapping) changes 1 unit (es-121 p1; the stub net returns a mean colour, so the 252-254 ghosts are not in this run and no pixel differs there). Test: rules-clean.test.ts "pixels a net returns within 3 levels of a flat surround go back to it, others stay" (calls `snapToSurface`, the one loop of `finish`; fails at 0, 2, 4 and 6). */
const SNAP_TOL = 3;
/** Pixels of `art` (the mask a net repainted in `data`, width `W`) within `SNAP_TOL` levels of the flat surface `c` in every channel go back to `c` exactly. */
export function snapToSurface(data: Page["data"], W: number, art: Mask, c: Rgb) {
  const { x, y, w, m } = art;
  for (let q = 0; q < m.length; q++) {
    if (!m[q]) continue;
    const i = ((y + ((q / w) | 0)) * W + x + (q % w)) * 4;
    if (Math.abs(data[i]! - c[0]) <= SNAP_TOL && Math.abs(data[i + 1]! - c[1]) <= SNAP_TOL && Math.abs(data[i + 2]! - c[2]) <= SNAP_TOL) { data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; }
  }
}
/**
 * Erases lettering from `img` in place, a job at a time. `plan` analyses a job on the page as it is now, so plan every
 * job that may be painted before painting the first (neighbouring bubbles overlap); `paint` paints plans (fills and
 * smooth surfaces); `finish` inpaints the art of the plans given, once everything else is painted. `bubbles` are
 * the detector's balloon boxes (the neighbours a job's own balloon may flow into), `ignore` the watermark stamps.
 * Without `net`, lettering without a validated flat/smooth reconstruction is rejected before any painting.
 * `trace` receives every mask that gets painted (tests check that no pixel outside them changes).
 */
export function cleaner(img: Page, { bubbles, ignore: marks, net, log, trace }: { bubbles: Box[]; ignore: Box[]; net?: Inpainter; log(msg: string): void; trace?: Mask[] }) {
  const { data, width: W, height: H } = img;
  let spent = 0;
  const analyse = (job: Job): Plan => {
    const text = job.text, stamps = job.keep?.length ? [...marks, ...job.keep] : marks;
    // not tuned: the tracing box is the text box grown 8 px, geometry
    const padded: Box = { x1: Math.max(0, text.x1 - 8), y1: Math.max(0, text.y1 - 8), x2: Math.min(W, text.x2 + 8), y2: Math.min(H, text.y2 + 8) };
    const bubble = job.free ? undefined : job.bubble;
    const found = bubble && bubbleInterior(data, W, H, bubble, job.columns ?? [text], bubbles.filter((b) => [bubble, job.detected].every((o) => !o || b.x1 !== o.x1 || b.y1 !== o.y1 || b.x2 !== o.x2 || b.y2 !== o.y2)), undefined, job.detected);
    const interior = found && !found.shape ? found : undefined, shape = found?.shape ? found : undefined;
    // a free text in a validated caption container (a frame round it): the lettering is inside it, so everything outside, the frame included, is
    // never traced, sampled as the surface nor erased (a white frame round white lettering is told by place, not by colour). The container's paper
    // is the surface: its flood holds the interior within the paper tolerance, which is what `flat` asks of a ring (`RING_TOL` 40 over 35).
    const caption = job.free ? flatCaption(data, W, H, text) : null;
    // never painted nor traced inside a bubble: watermark stamps, and the drawings that float in the paper between its lettering (a small head)
    const ignore = interior && bubble ? [...stamps, ...drawings(data, W, interior.mask, interior.color, job.columns ?? [text], bubble)] : caption ? [...stamps, ...caption.outside] : stamps;
    if (interior) interior.mask = exclude(interior.mask, ignore);
    const surround = caption ? { bg: caption.color, flat: 1 } : ringStats(data, W, H, text, ignore);
    const bg = interior?.color ?? surround.bg;
    const g = traceLettering(data, W, H, text, padded, bg, ignore, surround.flat, !!interior, !!bubble);
    const light = luma(...bg) > LIGHT_LUMA;
    const out: Cleaned = { box: padded, erased: false, bg, fg: g?.ink ?? inkOf(data, W, H, text, bg) ?? (light ? [0, 0, 0] : [255, 255, 255]), glyphH: g?.lineH, flat: surround.flat >= FLAT_SURROUND };
    if (caption) out.area = caption.area;
    if (g) {
      out.style = measureStyle(data, W, g.mask, bg, g.ink, g.lineH);
      if (out.style) out.fg = out.style.fill;
    }
    // A job without a validated erase is rejected alone: nothing of it is painted (its fills and masks are dropped with the
    // plan) and the caller keeps its original lettering and draws no English for it (`unitsOf` logs the refusals it keeps: a plan made only to be replaced or measured is no refusal).
    const reject = (why: string): Plan => ({ out: { ...out, erased: false, rejected: why, interior: undefined, stroke: undefined }, padded, fills: [], planes: [] });
    const fills: [Mask, Rgb][] = [], planes: [Mask, Plane][] = [];
    let art: Mask | undefined, snap: Rgb | undefined, painted: Box | null = null, rest = g?.mask;
    if (shape) {
      // the paper is not flat (nothing is painted over it): its shape still says where the English goes
      // not tuned: the layout room is clipped 2 px beyond the detector box, geometry
      const clip = { x1: bubble!.x1 - 2, y1: bubble!.y1 - 2, x2: bubble!.x2 + 2, y2: bubble!.y2 + 2 };
      const spans = roomSpans(data, W, exclude(shape.mask, ignore), g?.mask, shape.color, padded, clip, centre(text)[0]);
      out.interior = spans ? { ...spans, shape: true } : undefined;
    }
    if (interior) {
      fills.push([interior.mask, interior.color]);
      painted = bounds(interior.mask);
      // not tuned: as above, 2 px beyond the detector box
      const clip = { x1: bubble!.x1 - 2, y1: bubble!.y1 - 2, x2: bubble!.x2 + 2, y2: bubble!.y2 + 2 };
      out.interior = roomSpans(data, W, interior.mask, g?.mask, interior.color, padded, clip, centre(text)[0]) ?? undefined;
      // lettering just past the fill (poking out through the outline) is erased like free text; art further out stays, unless it is a thin
      // stroke of the lettering beside it (a glyph cut by the edge of the fill goes whole, not as the half within EDGE px)
      // ...but not flecks: ink just past the fill that is at most 2 px thick and touches none of the lettering inside it (a
      // speck of the outline's antialiasing, its broken inner ring) is the bubble's own outline; repainting it changes nothing
      if (rest) {
        const inside = { ...g!.mask, m: g!.mask.m.map((v, p) => {
          const x = g!.mask.x + (p % g!.mask.w) - interior.mask.x, y = g!.mask.y + ((p / g!.mask.w) | 0) - interior.mask.y;
          return v && x >= 0 && y >= 0 && x < interior.mask.w && y < interior.mask.h && interior.mask.m[y * interior.mask.w + x] ? 1 : 0;
        }) };
        rest = unfleck(fringe(rest, interior.mask, EDGE), g!.mask, inside, EDGE);
      }
    }
    if (rest && rest.m.reduce((a, v) => a + v, 0) >= (interior ? REST_MIN : 1)) { // not tuned: 1 = a mask with a pixel (emptiness guard)
      // Scale expansion to the lettering's height (≈0.5–1 stroke width, 1–4 px), and inside a rejected bubble keep a
      // 3 px protected band around its contour so dilation cannot eat into the border. The glyph trace itself (`traced`, never the
      // local-contrast pixels added beside it, which may be the outline) is not cut by the band: a stroke that pokes out past the detector box is lettering up to its tip.
      // A chromatic pen (red lettering over black panel borders) is told from the lines and art round it by hue: the pen's own ink the trace left joins the lettering, and what the growth below takes past it
      // is only that or what is barely unlike the surface, never a line of another hue (the borders under the lettering were smeared with it).
      const own = !interior ? ownHue(data, g!.ink) : null, penInk = own ? ownInk(data, W, H, text, bg, own, ignore) : null;
      if (penInk) rest = unite(rest, penInk);
      const r = Math.max(DILATE_MIN, Math.min(DILATE_MAX, Math.round(g!.lineH * DILATE_SHARE))), raw = exclude(own ? keepOwn(data, W, dilate(rest, r), rest, bg, own, g!.ink) : dilate(rest, r), ignore);
      const band = (m: Mask): Mask => bubble && !interior
        ? { ...m, m: m.m.map((v, p) => {
          const x = m.x + p % m.w, y = m.y + Math.floor(p / m.w);
          return v && x >= bubble.x1 + EDGE && x < bubble.x2 - EDGE && y >= bubble.y1 + EDGE && y < bubble.y2 - EDGE ? 1 : 0;
        }) }
        : m;
      const exempt = bubble && !interior ? g!.traced : undefined, banded = exempt ? unite(band(raw), exclude(exempt, ignore)) : band(raw);
      // furigana beside the lettering: a ruby's halo is thinner than the trace's bridging, so the trace dropped it with
      // the surface; OCR found its column, and that column's own ink goes with the lettering (never art outside it)
      const ruby = !interior && g && job.ruby?.length ? rubyInk(data, W, H, job.ruby, bg, g.base ?? g.ink, ignore) : null;
      const mask = ruby ? unite(banded, ruby) : banded;
      // faint halo/JPEG ringing of the lettering, on a flat surface only, bounded to the text's own region (+12 px)
      // not tuned: the halo is bounded to the text's own region, the text box +- 12 px, geometry
      const widened = bubble && !interior ? haloMask(data, W, mask, bg, { x1: Math.max(text.x1 - 12, bubble.x1 + EDGE), y1: Math.max(text.y1 - 12, bubble.y1 + EDGE), x2: Math.min(text.x2 + 12, bubble.x2 - EDGE), y2: Math.min(text.y2 + 12, bubble.y2 - EDGE) }) : mask;
      const grown = widened === mask ? mask : exclude(widened, ignore);
      const ring = maskRing(data, W, grown, ignore);
      // The halo is on a flat surface by construction, so it takes a plain fill even where the lettering itself needs a
      // net or plane (a net leaves faint 1-level ghosts in what it repaints).
      const halo = grown === mask ? null : { ...grown, m: grown.m.map((v, p) => (v && !mask.m[p] ? 1 : 0)) };
      const addHalo = () => { if (halo) { fills.push([halo, bg]); painted = hull(painted, bounds(halo)); } };
      // a spatially uniform ring takes a plain fill (a net leaves ghosts there); a smooth gradient takes its plane
      if (ring) { const flat = exclude(soak(data, W, grown, ring), ignore); fills.push([flat, ring]); painted = hull(painted, bounds(flat)); }
      else {
        const surface = smoothSurface(data, W, mask, ignore);
        if (surface) { planes.push([mask, surface]); painted = hull(painted, bounds(mask)); out.stroke = true; addHalo(); }
        // a net repaints the mask: lettering with a soft glow has its hole taken to the end of the glow (`glowMask`), or the net extends the fade inward; the specks of a validated bubble fill are no lettering
        else if (net) { art = interior ? mask : exclude(unite(band(own ? keepOwn(data, W, glowMask(data, W, H, mask, g!.lineH), mask, bg, own, g!.ink) : glowMask(data, W, H, mask, g!.lineH)), mask), ignore); painted = hull(painted, bounds(art)); out.stroke = true; addHalo(); if (halo) snap = bg; }
        else return reject("no validated surface and no inpainter");
      }
    }
    if (!painted) return reject("no validated interior or glyph mask");
    if (painted) {
      const b = art ? hull(painted, padded)! : painted;
      out.erased = true;
      out.box = { x1: Math.max(0, b.x1 - SEAM), y1: Math.max(0, b.y1 - SEAM), x2: Math.min(W, b.x2 + SEAM), y2: Math.min(H, b.y2 + SEAM) };
    }
    if (art) out.pending = true;
    return { out, padded, fills, planes, art, snap, route: art ? { text, free: job.free, interior: !!interior, flat: surround.flat >= FLAT_SURROUND } : undefined, frame: caption?.frame };
  };
  const plan = (job: Job): Plan => {
    const t = performance.now();
    try { return analyse(job); } finally { spent += performance.now() - t; }
  };
  const paintAll = (plans: Plan[]) => {
    const t = performance.now();
    // a caption's frame is none of another unit's lettering, yet a neighbour's mask (its glow, its local contrast) may be planned over it: planned apart, it is cut here
    for (const p of plans) {
      const guard = plans.flatMap((q) => (q !== p && q.frame ? q.frame : []));
      if (!guard.length) continue;
      p.fills = p.fills.map(([m, c]) => [exclude(m, guard), c]);
      p.planes = p.planes.map(([m, s]) => [exclude(m, guard), s]);
      if (p.art) p.art = exclude(p.art, guard);
    }
    for (const p of plans) for (const [m, c] of p.fills) paint(data, W, m, c);
    for (const p of plans) for (const [m, surface] of p.planes) paintPlane(data, W, m, surface);
    trace?.push(...plans.flatMap((p) => [...p.fills.map((f) => f[0]), ...p.planes.map((f) => f[0]), ...(p.art ? [p.art] : [])]));
    spent += performance.now() - t;
  };
  // Inpainting is the slow part (~20 µs per crop pixel per worker), so callers return their units first and await this
  // later. It never rejects: per plan, false = the net failed on its crops (the caller must preserve the original, not
  // draw English); one plan's failure leaves the others' repaint in place.
  const finish = async (plans: Plan[]): Promise<boolean[]> => {
    const arts: Mask[] = [], routes: Route[] = [], id = new Map<Plan, number>();
    for (const p of plans) if (p.art) { id.set(p, arts.length); arts.push(p.art); routes.push(p.route!); }
    log(`clean: ${plans.length} units, ${plans.filter((p) => p.out.interior).length} bubble fills, ${plans.filter((p) => p.planes.length).length} smooth fills, ${arts.length} to inpaint, ${plans.filter((p) => p.out.rejected).length} kept original; analyse+paint ${Math.round(spent)} ms`);
    if (!arts.length || !net) return plans.map(() => true);
    const t = performance.now();
    try {
      const { crops, lama, failed, errors, fell } = await inpaint(data, W, H, arts, net, routes);
      for (const e of errors) log(`inpaint failed: ${e}`);
      for (const f of fell) log(`inpaint: ${f}`);
      const ok = (p: Plan) => !p.art || !failed.has(id.get(p)!);
      // The net returns the flat surface it repaints as 252-254 instead of 255: pixels within 3 levels of that surface go back to it
      for (const p of plans) if (p.art && p.snap && ok(p)) snapToSurface(data, W, p.art, p.snap);
      log(`inpainted ${arts.length - failed.size} of ${arts.length} masks in ${crops} crops${lama ? ` (${lama} by LaMa)` : ""}, ${Math.round(performance.now() - t)} ms`);
      return plans.map(ok);
    } catch (e) {
      log(`inpaint failed: ${e}`);
      return plans.map((p) => !p.art);
    }
  };
  return { plan, paint: paintAll, finish };
}
