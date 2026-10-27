// Take the translated lettering off the page. Speech bubbles get their whole flat interior painted in one colour; text on
// an otherwise flat surface is painted out with that surface's colour; text over art is rebuilt by AOT inpainting.
// Everything is analysed on the untouched pixels first (neighbouring bubbles overlap), then painted.
import { inpaint, type Inpainter, type Route } from "./inpaint";
import { artMask, bounds, bubbleInterior, dilate, exclude, flatCaption, glyphMask, haloedGlyphs, inkOf, maskRing, outlinedLetters, paint, paintPlane, ringStats, roomSpans, rubyInk, smoothSurface, soak, unite, type Box, type Mask, type Plane, type Rgb } from "./pixels";
import { measureStyle, type LetterStyle } from "./style";

/** Where English may be laid out in a flat-filled bubble: see `interiorSpans`. `lobes`: the room of each lobe of a peanut balloon, left to right. */
export type Interior = { y0: number; step: number; spans: [number, number][]; shape?: true; lobes?: { y0: number; step: number; spans: [number, number][] }[] };
/** `text`: the lettering's box; `free`: it isn't inside a detected bubble; `ruby`: OCR's furigana columns beside it. */
export type Job = { text: Box; free: boolean; ruby?: Box[] };
/**
 * `box`: the rectangle containing the validated erase patch. `bg`: the surface colour; `fg`: the lettering's.
 * `glyphH`: source line height. `stroke`: the surface is rebuilt art, so English needs an outline in `bg`.
 * `area`: a pixel-validated bounded rectangular caption interior, for layout only, never an expanded erase.
 * `rejected`: why no validated erase exists; nothing of the job was painted, so the caller keeps the original lettering
 * and draws no English for it (`erased` is false).
 */
export type Cleaned = { box: Box; erased: boolean; bg: Rgb; fg: Rgb; glyphH?: number; interior?: Interior; area?: Box; stroke?: boolean; pending?: boolean; style?: LetterStyle; rejected?: string };
type Page = { data: Uint8ClampedArray | Uint8Array; width: number; height: number };
type Plan = { out: Cleaned; padded: Box; fills: [Mask, Rgb][]; planes: [Mask, Plane][]; art?: Mask; snap?: Rgb; route?: Route };

/** Pixels a patch extends past what was painted, copied unchanged: the browser smooths the page image when it scales it,
 * which bleeds the hidden 253s under a patch edge into the visible pixels beside it as a faint outline of its rectangle. */
const SEAM = 2;
/**
 * Share of the ring just outside a text box within 40 levels of its median colour from which that surface counts as flat (`ringStats`).
 * Separates a text box on a flat surface (a bubble, a flat panel: the lettering is traced against its real surface colour, so the trace
 * holds lettering and its decoration only, a partial share of the box is just bold lettering, see `seeThrough`) from one on art, where the
 * trace may hold scraps of art (the faces-and-outline retry below) or the box between glyphs. Inherited (it was the literal 0.8 of that
 * retry), not tuned. Units sent to LaMa from a detected bubble (interior not validated, mask 3000+ px): bench pages ja-fix 22 0.08,
 * zh-b1 13 0.68, korean 116 p2 0.70 (art), and 0.81 to 1.00 for es-strip es-120/121 and korean 116 p1 (the glowing-lettering ghosts: 0.87 to 0.99);
 * held-out (es-112 p1 0.28, es-119 p1 0.78 and 0.81+, es-118, stop-smoking): nearest fail 0.78, nearest pass 0.81, both within 3% of the cut-off.
 * No see-through caption page is in the fixtures, so the art side is only the three bench units above.
 */
const FLAT_SURROUND = 0.8;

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

/**
 * `s` plus the faint halo of its lettering on a flat surface `bg`: pixels inside `box` that are slightly off the surface
 * (every channel within `tol`, at least one by 1: JPEG ringing) and chained to `s` through gaps of up to 3 px. Dark
 * strokes (the outline) are further off and never join. Unchanged unless the pixels of `box` away from the lettering are 90% flat.
 */
export function haloMask(px: Page["data"], w: number, s: Mask, bg: Rgb, box: Box, tol = 30): Mask {
  const x1 = Math.max(s.x, box.x1), y1 = Math.max(s.y, box.y1), x2 = Math.min(s.x + s.w, box.x2), y2 = Math.min(s.y + s.h, box.y2);
  const off = (x: number, y: number) => { const i = (y * w + x) * 4; return Math.max(Math.abs(px[i]! - bg[0]), Math.abs(px[i + 1]! - bg[1]), Math.abs(px[i + 2]! - bg[2])); };
  const near = dilate(s, 8).m;
  let away = 0, flat = 0;
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) if (!near[(y - s.y) * s.w + x - s.x]) { away++; if (off(x, y) <= 12) flat++; }
  if (!away || flat < away * 0.9) return s;
  const m = s.m.slice(), stack: number[] = [];
  for (let p = 0; p < m.length; p++) if (m[p]) stack.push(p);
  while (stack.length) {
    const p = stack.pop()!, px0 = p % s.w, py0 = (p - px0) / s.w;
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
      const x = s.x + px0 + dx, y = s.y + py0 + dy, q = (y - s.y) * s.w + x - s.x;
      if (x < x1 || x >= x2 || y < y1 || y >= y2 || m[q]) continue;
      const o = off(x, y);
      if (o >= 1 && o <= tol) { m[q] = 1; stack.push(q); }
    }
  }
  return { ...s, m };
}

const area = (b: Box) => (b.x2 - b.x1) * (b.y2 - b.y1);
const centre = (b: Box): [number, number] => [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2];
const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
const within = (b: Box, c: Box) => { const [x, y] = centre(b); return x > c.x1 && x < c.x2 && y > c.y1 && y < c.y2; };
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
 * (no 3×3 block of set pixels) and lie further than `r` px from every set pixel of `anchor` lose their pixels of `a`.
 */
const unfleck = (a: Mask, whole: Mask, anchor: Mask, r: number): Mask => {
  const near = dilate(anchor, r), seen = new Uint8Array(whole.m.length), m = a.m.slice();
  for (let p0 = 0; p0 < whole.m.length; p0++) {
    if (!whole.m[p0] || seen[p0]) continue;
    const piece = [p0];
    seen[p0] = 1;
    for (let i = 0; i < piece.length; i++) {
      const x = piece[i]! % whole.w, y = (piece[i]! - x) / whole.w;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const q = (y + dy) * whole.w + x + dx;
        if (x + dx >= 0 && x + dx < whole.w && y + dy >= 0 && y + dy < whole.h && whole.m[q] && !seen[q]) { seen[q] = 1; piece.push(q); }
      }
    }
    const solid = piece.some((q) => {
      const x = q % whole.w, y = (q - x) / whole.w;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (x + dx < 0 || x + dx >= whole.w || y + dy < 0 || y + dy >= whole.h || !whole.m[q + dy * whole.w + dx]) return false;
      return true;
    });
    if (!solid && !piece.some((q) => near.m[q])) for (const q of piece) m[q] = 0;
  }
  return { ...a, m };
};
/**
 * Erases lettering from `img` in place, a job at a time. `plan` analyses a job on the page as it is now, so plan every
 * job that may be painted before painting the first (neighbouring bubbles overlap); `paint` paints plans (fills and
 * smooth surfaces); `finish` inpaints the art of the plans given, once everything else is painted. `bubbles`/`texts` are
 * the detector's boxes (to find each job's bubble and the other lettering in it), `ignore` the watermark stamps.
 * Without `net`, lettering without a validated flat/smooth reconstruction is rejected before any painting.
 * `trace` receives every mask that gets painted (tests check that no pixel outside them changes).
 */
export function cleaner(img: Page, { bubbles, texts, ignore, net, log, trace }: { bubbles: Box[]; texts: Box[]; ignore: Box[]; net?: Inpainter; log(msg: string): void; trace?: Mask[] }) {
  const { data, width: W, height: H } = img;
  let spent = 0;
  // detector duplicates of one balloon must describe one flood boundary, including its joined lobes
  bubbles = bubbles.slice();
  for (let i = 0; i < bubbles.length; i++)
    for (let j = i + 1; j < bubbles.length; j++) {
      const a = bubbles[i]!, b = bubbles[j]!;
      const intersection = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
      if (intersection / (area(a) + area(b) - intersection || 1) <= 0.5) continue;
      bubbles[i] = hull(a, b)!;
      bubbles.splice(j, 1);
      i = -1;
      break;
    }
  // Match each text box to the bubble covering the largest share of it (ties: smaller bubble), so a joined lobe's text
  // whose centre barely enters the smaller neighbour lobe still belongs to its own lobe.
  const matchBubble = (t: Box) => bubbles.filter((b) => within(t, b)).sort((a, b) => overlap(t, b) - overlap(t, a) || area(a) - area(b))[0];
  const analyse = (job: Job): Plan => {
    const text = job.text;
    const padded: Box = { x1: Math.max(0, text.x1 - 8), y1: Math.max(0, text.y1 - 8), x2: Math.min(W, text.x2 + 8), y2: Math.min(H, text.y2 + 8) };
    const bubble = job.free ? undefined : matchBubble(text);
    // A unit that joined several columns (the lobes of one balloon) has the union of their boxes as `text`: its rectangle can
    // hold paper outside the balloon, and seeding the flood there lets it out into the panel (no validated interior). The columns seed it instead
    // (a column may match the neighbouring lobe's box, so they are found by position, not by bubble).
    const mine = bubble ? texts.filter((t) => matchBubble(t) === bubble) : [], columns = texts.filter((t) => overlap(t, text) >= 0.9 * area(t));
    const found = bubble && bubbleInterior(data, W, H, bubble, columns.length > 1 ? [...columns, ...mine] : [text, ...mine], bubbles.filter((b) => b !== bubble));
    const interior = found && !found.shape ? found : undefined, shape = found?.shape ? found : undefined;
    if (interior) interior.mask = exclude(interior.mask, ignore); // watermark stamps inside a bubble are never painted
    const surround = ringStats(data, W, H, text, ignore);
    const bg = interior?.color ?? surround.bg;
    // Lettering is traced against the surface colour. In a rejected bubble, ink attached to its outline/panel is dropped
    // by that trace (connected to the outside), so local-contrast pixels right beside the traced glyphs are added; local
    // contrast alone would take the outline and the art around it for lettering.
    let g = glyphMask(data, W, H, padded, bg, ignore);
    if (!interior) g = haloedGlyphs(data, W, H, padded, bg, ignore, g);
    // Faces in a thick contrasting outline over busy art trace as scraps of art against any one surface (a handful of dark
    // pixels in a column of white letters): when the faces-and-outline trace finds far more, it is the lettering.
    if (!interior && surround.flat < FLAT_SURROUND) {
      const outlined = outlinedLetters(data, W, H, padded, ignore), pixels = (t: { mask: Mask } | null) => t?.mask.m.reduce((a, v) => a + v, 0) ?? 0;
      if (outlined && pixels(outlined) > 2 * pixels(g)) g = outlined;
    }
    if (bubble && !interior) {
      const local = artMask(data, W, H, text, bg, ignore);
      if (g && local) {
        const near = dilate(g.mask, 4), m = g.mask.m.slice();
        for (let p = 0; p < local.mask.m.length; p++) {
          if (!local.mask.m[p]) continue;
          const x = local.mask.x + (p % local.mask.w) - g.mask.x, y = local.mask.y + Math.floor(p / local.mask.w) - g.mask.y;
          if (x >= 0 && y >= 0 && x < g.mask.w && y < g.mask.h && near.m[y * g.mask.w + x]) m[y * g.mask.w + x] = 1;
        }
        g = { ...g, mask: { ...g.mask, m } };
      } else if (!g && local && local.mask.m.reduce((a, v) => a + v, 0) < 0.45 * (text.x2 - text.x1) * (text.y2 - text.y1)) g = local;
    } else if (!g && !interior) g = artMask(data, W, H, text, bg, ignore);
    const light = bg[0] * 0.3 + bg[1] * 0.59 + bg[2] * 0.11 > 128;
    const out: Cleaned = { box: padded, erased: false, bg, fg: g?.ink ?? inkOf(data, W, H, text, bg) ?? (light ? [0, 0, 0] : [255, 255, 255]), glyphH: g?.lineH };
    if (job.free) out.area = flatCaption(data, W, H, text) ?? undefined;
    if (g) {
      out.style = measureStyle(data, W, g.mask, bg, g.ink, g.lineH);
      if (out.style) out.fg = out.style.fill;
    }
    // A job without a validated erase is rejected alone: nothing of it is painted (its fills and masks are dropped with the
    // plan) and the caller keeps its original lettering and draws no English for it.
    const reject = (why: string): Plan => {
      log(`clean: kept original lettering at ${text.x1},${text.y1}-${text.x2},${text.y2} (${job.free ? "free" : "bubble"}): ${why}`);
      return { out: { ...out, erased: false, rejected: why, interior: undefined, stroke: undefined }, padded, fills: [], planes: [] };
    };
    const fills: [Mask, Rgb][] = [], planes: [Mask, Plane][] = [];
    let art: Mask | undefined, snap: Rgb | undefined, painted: Box | null = null, rest = g?.mask;
    if (shape) {
      // the paper is not flat (nothing is painted over it): its shape still says where the English goes
      const clip = { x1: bubble!.x1 - 2, y1: bubble!.y1 - 2, x2: bubble!.x2 + 2, y2: bubble!.y2 + 2 };
      const spans = roomSpans(data, W, exclude(shape.mask, ignore), g?.mask, shape.color, padded, clip, centre(text)[0]);
      out.interior = spans ? { ...spans, shape: true } : undefined;
    }
    if (interior) {
      fills.push([interior.mask, interior.color]);
      painted = bounds(interior.mask);
      const clip = { x1: bubble!.x1 - 2, y1: bubble!.y1 - 2, x2: bubble!.x2 + 2, y2: bubble!.y2 + 2 };
      out.interior = roomSpans(data, W, interior.mask, g?.mask, interior.color, padded, clip, centre(text)[0]) ?? undefined;
      // lettering just past the fill (poking out through the outline) is erased like free text; art further out stays
      // ...but not flecks: ink just past the fill that is at most 2 px thick and touches none of the lettering inside it (a
      // speck of the outline's antialiasing, its broken inner ring) is the bubble's own outline; repainting it changes nothing
      if (rest) {
        const inside = { ...g!.mask, m: g!.mask.m.map((v, p) => {
          const x = g!.mask.x + (p % g!.mask.w) - interior.mask.x, y = g!.mask.y + ((p / g!.mask.w) | 0) - interior.mask.y;
          return v && x >= 0 && y >= 0 && x < interior.mask.w && y < interior.mask.h && interior.mask.m[y * interior.mask.w + x] ? 1 : 0;
        }) };
        rest = unfleck(fringe(rest, interior.mask, 3), g!.mask, inside, 3);
      }
    }
    if (rest && rest.m.reduce((a, v) => a + v, 0) >= (interior ? 8 : 1)) {
      // Scale expansion to the lettering's height (≈0.5–1 stroke width, 1–4 px), and inside a rejected bubble keep a
      // 3 px protected band around its contour so dilation cannot eat into the border.
      const r = Math.max(1, Math.min(4, Math.round((g?.lineH ?? 20) * 0.1))), raw = exclude(dilate(rest, r), ignore);
      const banded = bubble && !interior
        ? { ...raw, m: raw.m.map((v, p) => {
          const x = raw.x + p % raw.w, y = raw.y + Math.floor(p / raw.w);
          return v && x >= bubble.x1 + 3 && x < bubble.x2 - 3 && y >= bubble.y1 + 3 && y < bubble.y2 - 3 ? 1 : 0;
        }) }
        : raw;
      // furigana beside the lettering: a ruby's halo is thinner than the trace's bridging, so the trace dropped it with
      // the surface; OCR found its column, and that column's own ink goes with the lettering (never art outside it)
      const ruby = !interior && g && job.ruby?.length ? rubyInk(data, W, H, job.ruby, bg, g.base ?? g.ink, ignore) : null;
      const mask = ruby ? unite(banded, ruby) : banded;
      // faint halo/JPEG ringing of the lettering, on a flat surface only, bounded to the text's own region (+12 px)
      const widened = bubble && !interior ? haloMask(data, W, mask, bg, { x1: Math.max(text.x1 - 12, bubble.x1 + 3), y1: Math.max(text.y1 - 12, bubble.y1 + 3), x2: Math.min(text.x2 + 12, bubble.x2 - 3), y2: Math.min(text.y2 + 12, bubble.y2 - 3) }) : mask;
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
        else if (net) { art = mask; painted = hull(painted, bounds(mask)); out.stroke = true; addHalo(); if (halo) snap = bg; }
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
    return { out, padded, fills, planes, art, snap, route: art ? { text, free: job.free, interior: !!interior, flat: surround.flat >= FLAT_SURROUND } : undefined };
  };
  const plan = (job: Job): Plan => {
    const t = performance.now();
    try { return analyse(job); } finally { spent += performance.now() - t; }
  };
  const paintAll = (plans: Plan[]) => {
    const t = performance.now();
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
      for (const p of plans) if (p.art && p.snap && ok(p)) {
        const { x, y, w, m } = p.art, c = p.snap;
        for (let q = 0; q < m.length; q++) {
          if (!m[q]) continue;
          const i = ((y + ((q / w) | 0)) * W + x + (q % w)) * 4;
          if (Math.abs(data[i]! - c[0]) <= 3 && Math.abs(data[i + 1]! - c[1]) <= 3 && Math.abs(data[i + 2]! - c[2]) <= 3) { data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; }
        }
      }
      log(`inpainted ${arts.length - failed.size} of ${arts.length} masks in ${crops} crops${lama ? ` (${lama} by LaMa)` : ""}, ${Math.round(performance.now() - t)} ms`);
      return plans.map(ok);
    } catch (e) {
      log(`inpaint failed: ${e}`);
      return plans.map((p) => !p.art);
    }
  };
  return { plan, paint: paintAll, finish };
}

/** Erase `jobs` from `img` in place, all at once (see `cleaner`). */
export async function clean(img: Page, jobs: Job[], opts: Parameters<typeof cleaner>[1]): Promise<{ cleaned: Cleaned[]; finished: Promise<boolean[]> }> {
  const c = cleaner(img, opts), plans = jobs.map(c.plan);
  c.paint(plans);
  return { cleaned: plans.map((p) => p.out), finished: c.finish(plans) };
}
