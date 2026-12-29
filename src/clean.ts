// Take the translated lettering off the page. Speech bubbles get their whole flat interior painted in one colour; text on
// an otherwise flat surface is painted out with that surface's colour; text over art is rebuilt by the eraser (inpaint.ts).
// Everything is analysed on the untouched pixels first (neighbouring bubbles overlap), then painted.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import type { ShapeFn } from "./bubble-net";
import { glyphsIn, inpaint, SEG_GROW, SEG_REACH, type Inpainter } from "./inpaint";
import { cut } from "./resample";
import { artMask, bounds, bubbleInterior, components, count, dilate, drawings, exclude, FLAT_SURROUND, flatCaption, glowMask, glyphMask, haloedGlyphs, HALO, inkOf, keepOwn, lineHeight, luma, maskRing, openSurface, outlinedLetters, ownHue, ownInk, paint, paintPlane, RING_TOL, ringStats, roomSpans, rubyInk, smoothSurface, soak, unite, type Box, type Mask, type Plane, type Rgb, type Traced } from "./pixels";
import { measureStyle, type LetterStyle } from "./style";

/** Where English may be laid out in a flat-filled bubble: see `interiorSpans`. `lobes`: the room of each lobe of a peanut balloon, left to right. */
export type Interior = { y0: number; step: number; spans: [number, number][]; shape?: true; lobes?: { y0: number; step: number; spans: [number, number][] }[] };
/** `text`: the lettering's box; `free`: it isn't inside a detected bubble; `ruby`: OCR's furigana columns beside it.
 * `bubble`: the balloon the lettering is in (its detector box, or the hull of the boxes of one balloon) and `columns`: every
 * lettering box in it, which seed its flood: both are decided once by the pipeline. `keep`: text that stays as drawn, no part of this job's erase (never traced, flooded or painted). */
export type Job = { text: Box; free: boolean; keep?: Box[]; ruby?: Box[]; bubble?: Box; detected?: Box; columns?: Box[]; inside?: Mask };
/**
 * `box`: the rectangle containing the validated erase patch. `bg`: the surface colour; `fg`: the lettering's.
 * `glyphH`: source line height. `stroke`: the surface is rebuilt art, so English needs an outline in `bg`. `flat`: the ring round the lettering is one flat surface (`FLAT_SURROUND`): the paper it stands on goes on round it.
 * `area`: a pixel-validated bounded rectangular caption interior: where the English goes, and all of the unit's lettering (nothing outside it is traced or erased, the frame stays).
 * `rejected`: why no validated erase exists; nothing of the job was painted, so the caller keeps the original lettering
 * and draws no English for it (`erased` is false).
 */
export type Cleaned = { box: Box; erased: boolean; bg: Rgb; fg: Rgb; glyphH?: number; interior?: Interior; area?: Box; stroke?: boolean; pending?: boolean; /** the eraser failed and the lettering is painted over in the paper's colour: readable, not the page's last word */ rough?: true; style?: LetterStyle; rejected?: string; flat?: boolean };
type Page = { data: Uint8ClampedArray | Uint8Array; width: number; height: number };
/** A job analysed, not yet painted (see `cleaner`). */
/** `art`: the pixels a net repaints; `traced`: the lettering traced there, not grown; `seen`: the glyph net's mask of a unit no trace found (`rescue`); `glow`: of lettering that has one, a mask of it taken to the end of the glow (told here, on the grown trace: beside a tight mask a balloon's outline would pass for one); `undo`: puts back what `refine` filled in, for a unit the net fails on; `text`: the job's text box; `ignore`: what is never painted (stamps, kept text, a caption's surround and frame, drawings). */
export type Plan = { out: Cleaned; text: Box; bubble?: Box; ignore: Box[]; padded: Box; fills: [Mask, Rgb][]; planes: [Mask, Plane][]; art?: Mask; traced?: Mask; seen?: Mask; glow?: (m: Mask) => Mask; snap?: Rgb; overArt?: boolean; /** a balloon whose paper is not one flat colour (art or a tint shows through): no flat fill in it */ tinted?: boolean; frame?: Box[]; late?: true; undo?: () => void };

/** The context round the detector box the balloon net was trained with, a share of the box's side on every side (a net contract, bubble-net/HANDOFF.md). */
const NET_CONTEXT = 0.16;
/** A balloon mask under this share of its crop says the box holds no balloon (pass = a balloon). */
const NOT_BALLOON = 0.05;
/** The inside of the balloon in the detector box `box` of `img` as the balloon net sees it (`texts`: its lettering boxes), a mask of the net's crop; undefined when it sees no balloon. */
export async function balloonInside(img: Page, box: Box, texts: Box[], net: ShapeFn): Promise<Mask | undefined> {
  const px = Math.round((box.x2 - box.x1) * NET_CONTEXT), py = Math.round((box.y2 - box.y1) * NET_CONTEXT);
  const x = Math.max(0, box.x1 - px), y = Math.max(0, box.y1 - py), x2 = Math.min(img.width, box.x2 + px), y2 = Math.min(img.height, box.y2 + py);
  const local = (b: Box): Box => ({ x1: b.x1 - x, y1: b.y1 - y, x2: b.x2 - x, y2: b.y2 - y });
  const m = await net({ crop: cut({ d: img.data, w: img.width, h: img.height }, x, y, x2, y2), box: local(box), texts: texts.map(local) });
  return count(m) < NOT_BALLOON * m.length ? undefined : { x, y, w: x2 - x, h: y2 - y, m };
}

/**
 * Pixels a patch extends past what was painted, copied unchanged: the browser smooths the page image when it scales it, which bleeds the hidden 253s under a patch
 * edge into the visible pixels beside it as a faint outline of its rectangle; also the pad of a unit's `box` (`out.box`). A size, so no pass or fail: every erased
 * unit uses it.
 */
const SEAM = 2;
/**
 * How far (px) a bubble's outline reaches in from its detector box, antialiasing included. Ink within it of a bubble fill is the outline's own fringe (`fringe`,
 * `unfleck`), and nothing is erased in a rejected bubble within it of the box (`band`, the halo's region), so dilating the lettering never eats into the outline.
 * It was three separate 3s.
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

/** A pixel away from the lettering is flat when every channel is within this many levels of the surface (pass = flat, counted for `HALO_FLAT_SHARE`). THIN. */
const HALO_FLAT_LEVEL = 12;
/**
 * The halo is grown only when at least this share of the pixels of the box beyond `HALO` px of the lettering are flat (pass = flat enough, halo grown; written as
 * `flat < away * HALO_FLAT_SHARE` returning the mask unchanged). THIN.
 */
const HALO_FLAT_SHARE = 0.9;
/** A halo pixel is at least this many levels off the surface in its worst channel (an exact surface pixel is no halo: JPEG ringing is off by 1 or more). Pass = candidate. */
const HALO_MIN_OFF = 1;
/**
 * A halo pixel is at most this many levels off the surface in every channel (`haloMask`'s default `tol`; dark strokes, the outline, are further off and never
 * join). Pass = candidate. THIN.
 */
const HALO_TOL = 30;
/** Halo pixels chain to the lettering through gaps of up to this many px (the `components` reach). A reach, no pass or fail. */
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
/** `s` without the pixels outside `b`. */
const clip = (s: Mask, b: Box): Mask => ({ ...s, m: s.m.map((v, p) => { const x = s.x + (p % s.w), y = s.y + ((p / s.w) | 0); return v && x >= b.x1 && x < b.x2 && y >= b.y1 && y < b.y2 ? 1 : 0; }) });
/**
 * `s`, what the glyph net calls lettering on its rectangle, without what the edge of that rectangle cuts through and is not the lettering in `text`: the net sees no further, and a head or
 * hatching cut off there looks like letters to it. Dropped are the 8-connected pieces that reach the edge (the edge of the page, W × H, cuts nothing) and lie mostly outside `text`, art or a neighbour's
 * lettering. What lies on the traced glyphs in `text` or within 4 px of them stays, and joins no piece to them. Not tuned: 4 px is what the local contrast of `traceLettering` calls the glyphs' own, half is the midpoint.
 */
const uncut = (s: Mask, text: Box, W: number, H: number, traced?: Mask): Mask => {
  const own = traced && dilate(clip(traced, text), 4), m = s.m.slice(), away = s.m.map((v, p) => {
    const x = s.x + (p % s.w) - (own?.x ?? 0), y = s.y + ((p / s.w) | 0) - (own?.y ?? 0);
    return v && !(own && x >= 0 && y >= 0 && x < own.w && y < own.h && own.m[y * own.w + x]) ? 1 : 0;
  }), held = clip(s, text).m;
  for (const piece of components(away, s.w, s.h, 1).comps) {
    const cut = piece.some((p) => { const x = p % s.w, y = (p - x) / s.w; return (x === 0 && s.x > 0) || (y === 0 && s.y > 0) || (x === s.w - 1 && s.x + s.w < W) || (y === s.h - 1 && s.y + s.h < H); });
    if (cut && 2 * piece.reduce((n, p) => n + held[p]!, 0) <= piece.length) for (const p of piece) m[p] = 0;
  }
  return { ...s, m };
};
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
/** The faces-and-outline trace (`outlinedLetters`) replaces the plain trace when it finds more than this many times its pixels. THIN. */
const OUTLINED_RATIO = 2;
/**
 * In a detected bubble the local-contrast mask (`artMask`) is taken as the lettering only when it covers less than this share of the text box (pass = accepted;
 * more is the outline and the art round it); free text takes it at any size. THIN.
 */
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
  // Local contrast (`artMask`), where there is no validated interior: in a bubble it adds the ink attached to the outline that the trace dropped (within 4 px of
  // the traced glyphs); with no trace at all it is the mask itself. In a bubble that mask must take under 45% of the text box (more is the outline and the art
  // round it, not lettering); free text has no outline to mistake and takes it at any size (artMask's own bound is 70% of its box).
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
/**
 * A row (or column) beside free text is solid art, the edge of a panel, when under this share of it is the paper the text stands on (pass = art). Lettering
 * always leaves more paper than this between its strokes. Evidence: docs/cutoffs.md.
 */
const EDGE_PAPER = 0.1;
/**
 * The art flush beside free text that stands on flat paper (a footnote right under a panel): everything past the first solid row or column on one side, or
 * undefined. Only where the ring is flat once that side is left out and most of the text's own box is that paper, so the art is a neighbour and not what the
 * text is lettered over.
 */
function edgeBeside(data: Page["data"], W: number, H: number, text: Box, ignore: Box[]): Box | undefined {
  // not tuned: geometry, the line is looked for from 2 px inside the text box (a detector box can overlap the panel by that much; further in it would cut the letters) to past the ring
  const inset = 2, reach = 8;
  const beyond = (side: number, at: number): Box => side === 0 ? { x1: 0, y1: 0, x2: W, y2: at } : side === 1 ? { x1: 0, y1: at, x2: W, y2: H } : side === 2 ? { x1: 0, y1: 0, x2: at, y2: H } : { x1: at, y1: 0, x2: W, y2: H };
  for (let side = 0; side < 4; side++) {
    const rows = side < 2, before = side % 2 === 0, edge = [text.y1, text.y2, text.x1, text.x2][side]!;
    const { bg, flat } = ringStats(data, W, H, text, [...ignore, beyond(side, edge)]);
    if (flat < FLAT_SURROUND) continue;
    const from = rows ? text.x1 : text.y1, to = rows ? text.x2 : text.y2, end = rows ? H : W, across = rows ? W : H, short = Math.min(text.x2 - text.x1, text.y2 - text.y1);
    const isPaper = (x: number, y: number) => { const i = (y * W + x) * 4; return Math.abs(data[i]! - bg[0]) + Math.abs(data[i + 1]! - bg[1]) + Math.abs(data[i + 2]! - bg[2]) <= RING_TOL; };
    let own = 0;
    for (let y = text.y1; y < text.y2; y++) for (let x = text.x1; x < text.x2; x++) own += +isPaper(x, y);
    if (own * 2 < (text.x2 - text.x1) * (text.y2 - text.y1)) continue; // not tuned: the majority
    for (let k = -inset; k < reach; k++) {
      const line = before ? edge - 1 - k : edge + k;
      if (line < 0 || line >= end) break;
      let paper = 0;
      for (let q = from; q < to; q++) paper += +(rows ? isPaper(q, line) : isPaper(line, q));
      if (paper >= EDGE_PAPER * (to - from)) continue;
      // a panel goes on past the text, by a line of it at least on one side; the bar of a big glyph ends with the lettering
      const on = (a: number, b: number) => { if (a < 0 || b > across) return false; for (let q = a; q < b; q++) if (rows ? isPaper(q, line) : isPaper(line, q)) return false; return true; };
      if (!on(to, to + short) && !on(from - short, from)) continue;
      // ink of the text's own colour straight across the line is lettering that stands over both: its half over there would stay
      const pen = inkOf(data, W, H, text, bg), step = before ? 1 : -1, inked = (q: number, l: number) => { const i = (rows ? l * W + q : q * W + l) * 4; return !!pen && Math.abs(data[i]! - pen[0]) + Math.abs(data[i + 1]! - pen[1]) + Math.abs(data[i + 2]! - pen[2]) <= RING_TOL; };
      for (let q = from; q < to; q++) if (inked(q, line + step) && inked(q, line)) return undefined;
      return beyond(side, before ? line + 1 : line);
    }
  }
}
/**
 * The surface is light above this luma (pass = light): when nothing of the lettering was traced and none of its ink was found (`inkOf`), a unit is lettered in
 * black on a light surface and white on a dark one.
 */
const LIGHT_LUMA = 128;
/**
 * Lettering ink (`rest`) past a balloon's flat fill is erased only from this many pixels (pass = erased): fewer is the outline's own antialiasing. Repainting it changes nothing anyone sees, and the
 * balloon would wait for the net with the art.
 */
const REST_MIN = 8;
/**
 * The erase mask is grown by `DILATE_SHARE` of the lettering's line height, rounded, between `DILATE_MIN` and `DILATE_MAX` px (about half to one stroke width), to
 * take the antialiasing and halo round the glyphs. Sizes, not pass/fail.
 */
const DILATE_MIN = 1, DILATE_MAX = 4, DILATE_SHARE = 0.1;
/**
 * The lettering in `box` of a see-through balloon (paper `bg`), or undefined. The art that shows through is ink against the paper too, and joins the letters it touches to the outside, so no trace against
 * the paper tells them apart: the lettering is what lies over `faint` levels from the paper, and the pixels touching that (the edge of a stroke), in pieces that lie mostly in the balloon (`room`):
 * the others are its outline. Not tuned: 1 px of edge, the erase grows the mask by `DILATE_SHARE` as it does any; half is the midpoint.
 */
const darkInk = (data: Page["data"], W: number, box: Box, bg: Rgb, faint: number, room: Mask): Mask | undefined => {
  const w = box.x2 - box.x1, core = new Uint8Array(w * (box.y2 - box.y1));
  const inRoom = (x: number, y: number) => x >= room.x && y >= room.y && x < room.x + room.w && y < room.y + room.h && room.m[(y - room.y) * room.w + x - room.x];
  for (let p = 0; p < core.length; p++) { const i = ((box.y1 + ((p / w) | 0)) * W + box.x1 + (p % w)) * 4; core[p] = +(Math.max(Math.abs(data[i]! - bg[0]), Math.abs(data[i + 1]! - bg[1]), Math.abs(data[i + 2]! - bg[2])) > faint); }
  for (const piece of components(core, w, box.y2 - box.y1, 1).comps) if (piece.filter((p) => inRoom(box.x1 + (p % w), box.y1 + ((p / w) | 0))).length * 2 < piece.length) for (const p of piece) core[p] = 0;
  return core.includes(1) ? dilate({ x: box.x1, y: box.y1, w, h: box.y2 - box.y1, m: core }, 1) : undefined;
};
/**
 * After a net repaints a flat surround it returns that surface a little off (252-254 for 255): pixels of the repainted mask within this many levels of the
 * surface, in every channel, go back to it (pass = snapped). THIN.
 */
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
 * How long (ms) a page's reply waits for the glyph net to look at a unit no trace found, before the unit stays as drawn: on Android the net may be queued behind another
 * page's inpainting. A guess, unmeasured on a phone.
 */
const RESCUE_WAIT = 20_000;
/**
 * Erases lettering from `img` in place, a job at a time. `plan` analyses a job on the page as it is now, so plan every
 * job that may be painted before painting the first (neighbouring bubbles overlap); `paint` paints plans (fills and
 * smooth surfaces); `finish` inpaints the art of the plans given, once everything else is painted. `rescue` tries a job `plan` rejected again with the glyph net. `ignore`: the
 * watermark stamps.
 * Without `net`, lettering without a validated flat/smooth reconstruction is rejected before any painting.
 * `trace` receives every mask that gets painted (tests check that no pixel outside them changes).
 */
export function cleaner(img: Page, { ignore: marks, net, log, trace }: { ignore: Box[]; net?: Inpainter; log(msg: string): void; trace?: Mask[] }) {
  const { data, width: W, height: H } = img;
  let spent = 0;
  /** `seen`: the glyph net's mask of a job the tracing found no lettering in. */
  const analyse = (job: Job, seen?: Mask): Plan => {
    const text = job.text, stamps = job.keep?.length ? [...marks, ...job.keep] : marks;
    // not tuned: the tracing box is the text box grown 8 px, geometry
    const padded: Box = { x1: Math.max(0, text.x1 - 8), y1: Math.max(0, text.y1 - 8), x2: Math.min(W, text.x2 + 8), y2: Math.min(H, text.y2 + 8) };
    const bubble = job.free ? undefined : job.bubble;
    const found = bubble && bubbleInterior(data, W, H, bubble, job.columns ?? [text], job.inside, job.detected);
    const interior = found && !found.shape ? found : undefined, shape = found?.shape ? found : undefined;
    // a free text in a validated caption container (a frame round it): the lettering is inside it, so everything outside, the frame included, is
    // never traced, sampled as the surface nor erased (a white frame round white lettering is told by place, not by colour). The container's paper
    // is the surface: its flood holds the interior within the paper tolerance, which is what `flat` asks of a ring (`RING_TOL` 40 over 35).
    const caption = job.free ? flatCaption(data, W, H, text) : null;
    // never painted nor traced inside a bubble: watermark stamps, and the drawings that float in the paper between its lettering (a small head)
    let ignore = interior && bubble ? [...stamps, ...drawings(data, W, interior.mask, interior.color, job.columns ?? [text], bubble)] : caption ? [...stamps, ...caption.outside] : stamps;
    if (interior) interior.mask = exclude(interior.mask, ignore);
    let surround = caption ? { bg: caption.color, flat: 1 } : ringStats(data, W, H, text, ignore);
    // a panel edge right beside free text is a neighbour of its paper: never traced, sampled nor erased, like what lies outside a caption's frame
    const edge = job.free && surround.flat < FLAT_SURROUND ? edgeBeside(data, W, H, text, ignore) : undefined;
    if (edge) { ignore = [...ignore, edge]; surround = ringStats(data, W, H, text, ignore); }
    const bg = interior?.color ?? surround.bg;
    const light = luma(...bg) > LIGHT_LUMA, pen = (): Rgb => inkOf(data, W, H, text, bg) ?? (light ? [0, 0, 0] : [255, 255, 255]);
    const ink = shape?.faint ? darkInk(data, W, padded, shape.color, shape.faint, shape.mask) : undefined;
    const traced: Traced | null = ink ? { ink: pen(), lineH: lineHeight(ink.m, ink.w, ink.h, text.y2 - text.y1), mask: ink, traced: ink } : traceLettering(data, W, H, text, padded, bg, ignore, surround.flat, !!interior, !!bubble);
    const g = traced ?? (seen && { ink: pen(), lineH: lineHeight(seen.m, seen.w, seen.h, text.y2 - text.y1), mask: seen, traced: seen });
    const out: Cleaned = { box: padded, erased: false, bg, fg: g?.ink ?? pen(), glyphH: g?.lineH, flat: surround.flat >= FLAT_SURROUND };
    if (caption) out.area = caption.area;
    if (g) {
      out.style = measureStyle(data, W, g.mask, bg, g.ink, g.lineH);
      if (out.style) out.fg = out.style.fill;
    }
    // A job without a validated erase is rejected alone: nothing of it is painted (its fills and masks are dropped with the
    // plan) and the caller keeps its original lettering and draws no English for it (`unitsOf` logs the refusals it keeps: a plan made only to be replaced or measured is no refusal).
    const reject = (why: string): Plan => ({ out: { ...out, erased: false, rejected: why, interior: undefined, stroke: undefined }, text, ignore, padded, fills: [], planes: [] });
    const fills: [Mask, Rgb][] = [], planes: [Mask, Plane][] = [];
    let art: Mask | undefined, glow: Plan["glow"], core: Mask | undefined, snap: Rgb | undefined, painted: Box | null = null, rest = g?.mask;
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
      // The closed paper reaches the frame itself. Any trace beyond it is the border, not more lettering.
      if (interior.framed) rest = undefined;
      out.interior = roomSpans(data, W, interior.mask, rest, interior.color, padded, clip, centre(text)[0]) ?? undefined;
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
    if (rest && count(rest.m) >= (interior ? REST_MIN : 1)) { // 1: a mask with a pixel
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
      if (traced) core = exempt ? unite(band(traced.mask), exempt) : traced.mask; // what is lettering for sure, before any growth: the band cuts what local contrast added, never the trace
      // furigana beside the lettering: a ruby's halo is thinner than the trace's bridging, so the trace dropped it with
      // the surface; OCR found its column, and that column's own ink goes with the lettering (never art outside it)
      const ruby = !interior && g && job.ruby?.length ? rubyInk(data, W, H, job.ruby, bg, g.base ?? g.ink, ignore) : null;
      const mask = ruby ? unite(banded, ruby) : banded;
      if (ruby) core = core ? unite(core, ruby) : ruby;
      // faint halo/JPEG ringing of the lettering, on a flat surface only, bounded to the text's own region (+12 px)
      // not tuned: the halo is bounded to the text's own region, the text box +- 12 px, geometry
      const widened = bubble && !interior && !shape ? haloMask(data, W, mask, bg, { x1: Math.max(text.x1 - 12, bubble.x1 + EDGE), y1: Math.max(text.y1 - 12, bubble.y1 + EDGE), x2: Math.min(text.x2 + 12, bubble.x2 - EDGE), y2: Math.min(text.y2 + 12, bubble.y2 - EDGE) }) : mask;
      const grown = widened === mask ? mask : exclude(widened, ignore);
      const ring = shape ? null : maskRing(data, W, grown, ignore);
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
        else if (net) {
          const lit = (m: Mask): Mask => {
            const g1 = glowMask(data, W, H, m, g!.lineH);
            return g1 === m ? m : exclude(unite(band(own ? keepOwn(data, W, g1, m, bg, own, g!.ink) : g1), m), ignore);
          };
          art = interior ? mask : lit(mask);
          if (art !== mask) glow = lit;
          painted = hull(painted, bounds(art));
          out.stroke = true;
          addHalo();
          if (halo) snap = bg;
        } else return reject("no validated surface and no inpainter");
      }
    }
    if (!painted) return reject("no validated interior or glyph mask");
    if (painted) {
      const b = art ? hull(painted, padded)! : painted;
      out.erased = true;
      out.box = { x1: Math.max(0, b.x1 - SEAM), y1: Math.max(0, b.y1 - SEAM), x2: Math.min(W, b.x2 + SEAM), y2: Math.min(H, b.y2 + SEAM) };
    }
    if (art) out.pending = true;
    return { out, text, bubble, ignore, padded, fills, planes, art, traced: art && core, seen, glow, snap, overArt: !!art && !interior, tinted: !!shape, frame: caption?.frame };
  };
  const plan = (job: Job): Plan => {
    const t = performance.now();
    try { return analyse(job); } finally { spent += performance.now() - t; }
  };
  /** `m` grown by `SEG_GROW` px, but not into the outline of the unit's `bubble` (`EDGE` px in from its box) nor into what is never painted. */
  const grow = (m: Mask, ignore: Box[], bubble?: Box): Mask => {
    const g = dilate(m, SEG_GROW);
    return exclude(bubble ? unite(clip(g, { x1: bubble.x1 + EDGE, y1: bubble.y1 + EDGE, x2: bubble.x2 - EDGE, y2: bubble.y2 - EDGE }), m) : g, ignore);
  };
  /** The lettering of `p` within `region` as the glyph net sees it, grown by `SEG_GROW`; null (and the traced mask stays) without the net, when it fails, or when it sees none. */
  const glyphs = async (p: Plan, region: Box, bubble?: Box): Promise<Mask | null> => {
    const seg = net?.seg;
    if (!seg) return null;
    try {
      const m = uncut(exclude(await glyphsIn(data, W, region, seg), p.ignore), p.text, W, H, p.traced); // before it grows: a stamp's ink must not leave a rim round the stamp's box
      if (bounds(m)) return grow(m, p.ignore, bubble);
      log("inpaint: no glyphs seen, traced mask kept");
    } catch (e) { log(`inpaint: seg failed, traced mask kept: ${e instanceof Error ? e.message : e}`); }
    return null;
  };
  const reach = (b: Box): Box => ({ x1: Math.max(0, b.x1 - SEG_REACH), y1: Math.max(0, b.y1 - SEG_REACH), x2: Math.min(W, b.x2 + SEG_REACH), y2: Math.min(H, b.y2 + SEG_REACH) });
  /**
   * A job `plan` refused, planned again with the lettering the glyph net finds in it; the refusal stands when it finds none or takes longer than `RESCUE_WAIT` (`late`: another try may erase it). Before
   * anything is painted, like `plan`.
   */
  const rescue = async (job: Job, refused: Plan): Promise<Plan> => {
    const late = Promise.withResolvers<"late">(), timer = setTimeout(() => { log("inpaint: the glyph net is busy, unit kept as drawn"); late.resolve("late"); }, RESCUE_WAIT);
    const seen = await Promise.race([glyphs(refused, reach(refused.text), job.free ? undefined : job.bubble), late.promise]);
    clearTimeout(timer);
    return seen === "late" ? { ...refused, late: true } : seen ? analyse(job, seen) : refused;
  };
  /**
   * Over art the traces miss lettering, and the glyph net misses some of what they find (soft, glowing letters), so there the hole is what either of them calls lettering,
   * one pixel round it and its glow, in place of the trace grown by a stroke (docs/cutoffs.md, "The glyph net"). It stays inside the unit's box, which the caller cuts the
   * patch and the layout to. Without that growth it may stand on a plain surface after all: then it is painted, not inpainted.
   */
  const refine = async (plans: Plan[]) => {
    const arts = plans.filter((p) => p.art && p.overArt);
    const masks = await Promise.all(arts.map((p) => {
      const r = reach(p.text), b = p.out.box;
      return p.seen ?? glyphs(p, { x1: Math.max(r.x1, b.x1), y1: Math.max(r.y1, b.y1), x2: Math.min(r.x2, b.x2), y2: Math.min(r.y2, b.y2) }, p.bubble);
    }));
    // every surface is fitted to the page as it is now, before one of them is painted: no unit depends on a neighbour's turn
    const fits = arts.flatMap((p, i) => {
      const seen = masks[i] && exclude(masks[i], p.ignore); // `rescue` saw it before `paintAll` kept the neighbours' frames from this unit
      if (!seen) return [];
      const m = clip(p.traced ? unite(seen, grow(p.traced, p.ignore, p.bubble)) : seen, p.out.box), inside = (g: Mask) => clip(exclude(g, p.ignore), p.out.box);
      const ring = p.tinted ? null : maskRing(data, W, m, p.ignore), plane = ring ? null : smoothSurface(data, W, m, p.ignore), hole = ring ? inside(soak(data, W, m, ring)) : plane || !p.glow ? m : inside(p.glow(m));
      return [{ p, hole, ring, plane, clear: ring || plane ? null : openSurface(data, W, H, hole, p.ignore) }];
    });
    for (const { p, hole, ring, plane, clear } of fits) {
      const mask = Object.assign(p.art!, hole); // in place: `trace` holds this mask
      if (ring) paint(data, W, mask, ring); else if (plane) paintPlane(data, W, mask, plane);
      if (!clear) { p.art = undefined; continue; }
      const { open, rgb } = clear;
      const fill = (from: Uint8Array) => open.m.forEach((v, q) => { if (v) data.set(from.subarray(q * 3, q * 3 + 3), at(q)); }), at = (q: number) => ((open.y + ((q / open.w) | 0)) * W + open.x + (q % open.w)) * 4, drawn = new Uint8Array(rgb.length);
      open.m.forEach((v, q) => { if (v) drawn.set(data.subarray(at(q), at(q) + 3), q * 3); });
      fill(rgb);
      p.undo = () => fill(drawn);
      const rest = { ...hole, m: hole.m.map((v, q) => v && !open.m[q] ? 1 : 0) };
      p.art = bounds(rest) ? rest : undefined; // the net gets what is left
    }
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
      p.ignore = [...p.ignore, ...guard];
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
    const t = performance.now();
    if (net) await refine(plans);
    const arts: Mask[] = [], id = new Map<Plan, number>();
    for (const p of plans) if (p.art) { id.set(p, arts.length); arts.push(p.art); }
    log(`clean: ${plans.length} units, ${plans.filter((p) => p.out.interior).length} bubble fills, ${plans.filter((p) => p.planes.length).length} smooth fills, ${arts.length} to inpaint, ${plans.filter((p) => p.out.rejected).length} kept original; analyse+paint ${Math.round(spent)} ms`);
    if (!arts.length || !net) return plans.map(() => true);
    // The net failed on a balloon: its lettering is painted over in the paper's colour, so the English is there; `rough` has the page read again on a later visit.
    const fillArt = (p: Plan) => {
      if (!p.art || !p.out.interior) return false;
      paint(data, W, p.art, p.out.bg);
      p.art = undefined;
      return p.out.rough = true;
    };
    try {
      const { crops, failed, errors } = await inpaint(data, W, H, arts, net);
      for (const e of errors) log(`inpaint failed: ${e}`);
      const ok = (p: Plan) => !p.art || !failed.has(id.get(p)!);
      for (const p of plans) if (!ok(p) && !fillArt(p)) p.undo?.(); // it stays as drawn, all of it: a neighbour's patch may be cut over it
      // The net returns the flat surface it repaints as 252-254 instead of 255: pixels within 3 levels of that surface go back to it
      for (const p of plans) if (p.art && p.snap && ok(p)) snapToSurface(data, W, p.art, p.snap);
      log(`inpainted ${arts.length - failed.size} of ${arts.length} masks in ${crops} crops, ${Math.round(performance.now() - t)} ms`);
      return plans.map(ok);
    } catch (e) {
      log(`inpaint failed: ${e}`);
      for (const p of plans) if (p.art && !fillArt(p)) p.undo?.();
      return plans.map((p) => !p.art);
    }
  };
  return { plan, rescue, paint: paintAll, finish };
}
