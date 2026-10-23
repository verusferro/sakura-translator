// Take the translated lettering off the page. Speech bubbles get their whole flat interior painted in one colour; text on
// an otherwise flat surface is painted out with that surface's colour; text over art is rebuilt by AOT inpainting.
// Everything is analysed on the untouched pixels first (neighbouring bubbles overlap), then painted.
import { inpaint, type Inpainter } from "./inpaint";
import { artMask, bounds, bubbleInterior, dilate, glyphMask, inkOf, interiorSpans, maskRing, paint, paintPlane, ringStats, smoothSurface, soak, type Box, type Mask, type Plane, type Rgb } from "./pixels";
import { measureStyle, type LetterStyle } from "./style";

/** Where English may be laid out in a flat-filled bubble: see `interiorSpans`. */
export type Interior = { y0: number; step: number; spans: [number, number][] };
/** `text`: the lettering's box; `free`: it isn't inside a detected bubble. */
export type Job = { text: Box; free: boolean };
/**
 * `box`: the rectangle to draw as the patch: everything painted, or the padded text box when nothing was
 * (`erased` false: the caller draws a solid `bg` box). `bg`: the surface colour; `fg`: the lettering's.
 * `glyphH`: source line height. `stroke`: the surface is rebuilt art, so English needs an outline in `bg`.
 */
export type Cleaned = { box: Box; erased: boolean; bg: Rgb; fg: Rgb; glyphH?: number; interior?: Interior; stroke?: boolean; pending?: boolean; style?: LetterStyle };
type Page = { data: Uint8ClampedArray | Uint8Array; width: number; height: number };
export type Plan = { out: Cleaned; padded: Box; fills: [Mask, Rgb][]; planes: [Mask, Plane][]; art?: Mask };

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
 * Erases lettering from `img` in place, a job at a time. `plan` analyses a job on the page as it is now, so plan every
 * job that may be painted before painting the first (neighbouring bubbles overlap); `paint` paints plans (fills and
 * smooth surfaces); `finish` inpaints the art of the plans given, once everything else is painted. `bubbles`/`texts` are
 * the detector's boxes (to find each job's bubble and the other lettering in it), `ignore` the watermark stamps.
 * Without `net`, text over art is left for a solid box. `trace` receives every mask that gets painted (tests check that
 * no pixel outside them changes).
 */
export function cleaner(img: Page, { bubbles, texts, ignore, net, log, trace, source }: { bubbles: Box[]; texts: Box[]; ignore: Box[]; net?: Inpainter; log(msg: string): void; trace?: Mask[]; source?: Page["data"] }) {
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
    const data = source ?? img.data;
    const text = job.text;
    const padded: Box = { x1: Math.max(0, text.x1 - 8), y1: Math.max(0, text.y1 - 8), x2: Math.min(W, text.x2 + 8), y2: Math.min(H, text.y2 + 8) };
    const bubble = job.free ? undefined : matchBubble(text);
    const interior = bubble && bubbleInterior(data, W, H, bubble, [text, ...texts.filter((t) => matchBubble(t) === bubble)], bubbles.filter((b) => b !== bubble));
    const surround = ringStats(data, W, H, text, ignore);
    const bg = interior?.color ?? surround.bg;
    // Lettering is traced against the surface colour. In a rejected bubble, ink attached to its outline/panel is dropped
    // by that trace (connected to the outside), so local-contrast pixels right beside the traced glyphs are added; local
    // contrast alone would take the outline and the art around it for lettering.
    let g = glyphMask(data, W, H, padded, bg, ignore);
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
    if (g) {
      out.style = measureStyle(data, W, g.mask, bg, g.ink, g.lineH);
      if (out.style) out.fg = out.style.fill;
    }
    const fills: [Mask, Rgb][] = [], planes: [Mask, Plane][] = [];
    let art: Mask | undefined, painted: Box | null = null, rest = g?.mask;
    if (interior) {
      fills.push([interior.mask, interior.color]);
      painted = bounds(interior.mask);
      const clip = { x1: bubble!.x1 - 2, y1: bubble!.y1 - 2, x2: bubble!.x2 + 2, y2: bubble!.y2 + 2 };
      out.interior = interiorSpans(interior.mask, clip, centre(text)[0]) ?? undefined;
      // lettering just past the fill (poking out through the outline) is erased like free text; art further out stays
      if (rest) rest = fringe(rest, interior.mask, 3);
    }
    if (rest && rest.m.reduce((a, v) => a + v, 0) >= (interior ? 8 : 1)) {
      // Scale expansion to the lettering's height (≈0.5–1 stroke width, 1–4 px), and inside a rejected bubble keep a
      // 3 px protected band around its contour so dilation cannot eat into the border.
      const r = Math.max(1, Math.min(4, Math.round((g?.lineH ?? 20) * 0.1))), raw = dilate(rest, r);
      const mask = bubble && !interior
        ? { ...raw, m: raw.m.map((v, p) => {
          const x = raw.x + p % raw.w, y = raw.y + Math.floor(p / raw.w);
          return v && x >= bubble.x1 + 3 && x < bubble.x2 - 3 && y >= bubble.y1 + 3 && y < bubble.y2 - 3 ? 1 : 0;
        }) }
        : raw;
      const ring = maskRing(data, W, mask, ignore);
      // a spatially uniform ring takes a plain fill (a net leaves ghosts there); a smooth gradient takes its plane
      if (ring) { const flat = soak(data, W, mask, ring); fills.push([flat, ring]); painted = hull(painted, bounds(flat)); }
      else {
        const surface = smoothSurface(data, W, mask, ignore);
        if (surface) { planes.push([mask, surface]); painted = hull(painted, bounds(mask)); out.stroke = true; }
        else if (net) { art = mask; painted = hull(painted, bounds(mask)); out.stroke = true; }
      }
    }
    if (painted) { out.erased = true; out.box = art ? hull(painted, padded)! : painted; }
    if (art) out.pending = true;
    return { out, padded, fills, planes, art };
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
  // later. It never rejects: per plan, false = the net failed (the unit then gets a solid box instead of a patch).
  const finish = async (plans: Plan[]): Promise<boolean[]> => {
    const arts = plans.flatMap((p) => p.art ?? []);
    log(`clean: ${plans.length} units, ${plans.filter((p) => p.out.interior).length} bubble fills, ${plans.filter((p) => p.planes.length).length} smooth fills, ${arts.length} to inpaint, ${plans.filter((p) => !p.out.erased).length} solid; analyse+paint ${Math.round(spent)} ms`);
    if (!arts.length || !net) return plans.map(() => true);
    const t = performance.now();
    try {
      const crops = await inpaint(data, W, H, arts, net);
      log(`inpainted ${arts.length} masks in ${crops} crops, ${Math.round(performance.now() - t)} ms`);
      return plans.map(() => true);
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
