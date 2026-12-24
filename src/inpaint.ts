// Inpainting planner: crops around the masked pixels, runs the net (eraser.ts) on each crop, pastes back only the masked pixels.
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import type { InpaintFn } from "./eraser";
import { bounds, type Box, type Mask } from "./pixels";
import type { SegFn } from "./seg";
/** The net's windows are multiples of 16 px (its strided stages fail on others), and a page under 16 px in either direction cannot be inpainted. A net contract, not a score. */
export const ALIGN = 16;

/** Real pixels (px) kept around the masked ones, from which the net rebuilds the art, and the smallest side (px) of a window (its cost grows with the window, so it stays small). Sizes, not pass/fail. */
const CONTEXT = 48, MIN_SIDE = 192;
export type Net = { run: InpaintFn; /** longest crop side: 512 on desktop, less where memory is tight */ maxSide: number };
export type Inpainter = Net & { /** which pixels are lettering, for the units over art (`cleaner`) */ seg?: SegFn };
/**
 * How far (px) past a unit's text box its lettering is looked for with the glyph net: the part of an outline or a glow the box cuts off. A size, not pass/fail.
 */
export const SEG_REACH = 12;
/** How far (px) the hole reaches past the lettering of a unit over art: the masks hold the letters with their outline, but not the last blurred pixel of the edge. A size, not pass/fail. */
export const SEG_GROW = 1;
/** The lettering inside `region` (whole px, inside the page) by the glyph net, on the rectangle of `region`; the pixels are read before the first await. */
export async function glyphsIn(px: Uint8Array | Uint8ClampedArray, w: number, region: Box, seg: SegFn): Promise<Mask> {
  const { x1: x, y1: y } = region, cw = region.x2 - x, ch = region.y2 - y, rgb = new Uint8Array(cw * ch * 3);
  for (let r = 0; r < ch; r++) for (let q = 0; q < cw; q++) for (let c = 0; c < 3; c++) rgb[(r * cw + q) * 3 + c] = px[((y + r) * w + x + q) * 4 + c]!;
  return { x, y, w: cw, h: ch, m: await seg({ rgb, width: cw, height: ch }) };
}

/**
 * How far past `maxSide` a window may be shrunk (`fitted`) before the group is tiled instead: a window up to this many times the cap is shrunk and enlarged
 * back (one pass over the whole mask; at 3× the net sees a third of the resolution); a larger one is cut into tiles of at most the cap, each run at full
 * resolution (`paint`). Pass = tiled (`k > FIT_MAX`, k = the longer window side over the cap).
 */
const FIT_MAX = 3;
/**
 * `run` on a window larger than `maxSide`: shrunk to fit (the hole is every masked pixel of a box, the colours a box
 * average), repainted, enlarged bilinearly, so a big mask costs what a `maxSide` window costs. `paint` never gives it a window
 * beyond `FIT_MAX`× the cap.
 */
export function fitted(run: InpaintFn, maxSide: number): InpaintFn {
  return async (job) => {
    const { width: w, height: h } = job, k = Math.max(w, h) / maxSide;
    if (k <= 1) return run(job);
    const mw = Math.max(ALIGN, Math.floor(w / k / ALIGN) * ALIGN), mh = Math.max(ALIGN, Math.floor(h / k / ALIGN) * ALIGN), kx = w / mw, ky = h / mh;
    const rgb = new Uint8Array(mw * mh * 3), mask = new Uint8Array(mw * mh);
    for (let y = 0; y < mh; y++)
      for (let x = 0; x < mw; x++) {
        const x1 = Math.floor(x * kx), x2 = Math.max(x1 + 1, Math.ceil((x + 1) * kx)), y1 = Math.floor(y * ky), y2 = Math.max(y1 + 1, Math.ceil((y + 1) * ky));
        let r = 0, g = 0, b = 0, c = 0, m = 0;
        for (let yy = y1; yy < Math.min(y2, h); yy++)
          for (let xx = x1; xx < Math.min(x2, w); xx++) { const i = yy * w + xx; r += job.rgb[i * 3]!; g += job.rgb[i * 3 + 1]!; b += job.rgb[i * 3 + 2]!; c++; m |= job.mask[i]!; }
        const o = y * mw + x;
        rgb[o * 3] = r / c; rgb[o * 3 + 1] = g / c; rgb[o * 3 + 2] = b / c; mask[o] = m;
      }
    const small = await run({ rgb, mask, width: mw, height: mh });
    const out = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      const fy = Math.max(0, Math.min(mh - 1, (y + 0.5) / ky - 0.5)), y0 = Math.floor(fy), y1 = Math.min(mh - 1, y0 + 1), ay = fy - y0;
      for (let x = 0; x < w; x++) {
        if (!job.mask[y * w + x]) continue; // only masked pixels are pasted back
        const fx = Math.max(0, Math.min(mw - 1, (x + 0.5) / kx - 0.5)), x0 = Math.floor(fx), x1 = Math.min(mw - 1, x0 + 1), ax = fx - x0;
        // not tuned: RGB channels
        for (let c = 0; c < 3; c++)
          out[(y * w + x) * 3 + c] = Math.round((small[(y0 * mw + x0) * 3 + c]! * (1 - ax) + small[(y0 * mw + x1) * 3 + c]! * ax) * (1 - ay) + (small[(y1 * mw + x0) * 3 + c]! * (1 - ax) + small[(y1 * mw + x1) * 3 + c]! * ax) * ay);
      }
    }
    return out;
  };
}

type Group = Box & { ids: number[] };
/** Masks within `CONTEXT` of each other share their crops: merge their boxes until none are near. */
function merge(groups: Group[]): Group[] {
  // not tuned: masks whose crops would overlap (their boxes are `CONTEXT` apart at most) share one group
  const near = (a: Box, b: Box) => a.x1 - CONTEXT < b.x2 && a.x2 + CONTEXT > b.x1 && a.y1 - CONTEXT < b.y2 && a.y2 + CONTEXT > b.y1;
  for (let merged = true; merged; ) {
    merged = false;
    for (let i = 0; i < groups.length && !merged; i++)
      for (let j = i + 1; j < groups.length && !merged; j++) {
        const a = groups[i]!, b = groups[j]!;
        if (!near(a, b)) continue;
        groups[i] = { x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2), ids: [...a.ids, ...b.ids] };
        groups.splice(j, 1);
        merged = true;
      }
  }
  return groups;
}

/**
 * Repaint every set pixel of `masks` in `px` (RGBA, w × h, changed in place). Masks within `CONTEXT` of each other share a
 * group, and a group is one window, shrunk to fit up to `FIT_MAX` times the cap (see `fitted`); beyond that it is tiled, each tile
 * repainting only its own core (the next tile then sees the finished one as context). Windows stay inside the page, so context is
 * always real pixels. Groups run concurrently: a worker pool takes them in turn. Every group runs to completion before the result is
 * returned, and a failed group (a net error on any of its crops) restores the pixels it had pasted and fails only its own
 * masks: `failed` holds their indices in `masks`, `errors` the messages. `crops`: the number of crops run.
 */
export async function inpaint(px: Uint8Array | Uint8ClampedArray, w: number, h: number, masks: Mask[], net: Net): Promise<{ crops: number; failed: Set<number>; errors: string[] }> {
  const groups = merge(masks.flatMap((m, id) => { const b = bounds(m); return b ? [{ ...b, ids: [id] }] : []; }));
  const run = fitted(net.run, net.maxSide);
  // paint group `g` crop by crop; a failure restores the pixels pasted so far and throws
  const paint = async (g: Group): Promise<number> => {
    let crops = 0;
    const before = new Map<number, [number, number, number]>(); // original RGB of every pasted pixel, to undo a failed group
    // a side of `len` around the span [a, b), at least MIN_SIDE, a multiple of ALIGN, inside the page of size `max`
    const side = (a: number, b: number, max: number) => {
      const len = Math.min(Math.floor(max / ALIGN) * ALIGN, Math.max(MIN_SIDE, Math.ceil((b - a + 2 * CONTEXT) / ALIGN) * ALIGN));
      return [Math.max(0, Math.min(max - len, Math.round((a + b) / 2 - len / 2))), len] as const;
    };
    try {
      const cap = net.maxSide - 2 * CONTEXT;
      // a group whose window would be past FIT_MAX caps is cut into tiles instead of shrunk
      const tile = Math.max(side(g.x1, g.x2, w)[1], side(g.y1, g.y2, h)[1]) > FIT_MAX * net.maxSide;
      // at least two along a side the window cannot span: a page's largest window is a multiple of ALIGN, so up to 15 px short of the page
      const tiles = (a: number, b: number, max: number) => Math.max(tile ? Math.ceil((b - a) / cap) : 1, b - a > side(a, b, max)[1] ? 2 : 1);
      const nx = tiles(g.x1, g.x2, w), ny = tiles(g.y1, g.y2, h);
      for (let ty = 0; ty < ny; ty++)
        for (let tx = 0; tx < nx; tx++) {
          const core: Box = {
            x1: g.x1 + Math.round(((g.x2 - g.x1) * tx) / nx), x2: g.x1 + Math.round(((g.x2 - g.x1) * (tx + 1)) / nx),
            y1: g.y1 + Math.round(((g.y2 - g.y1) * ty) / ny), y2: g.y1 + Math.round(((g.y2 - g.y1) * (ty + 1)) / ny),
          };
          const [cx, cw] = side(core.x1, core.x2, w), [cy, ch] = side(core.y1, core.y2, h);
          if (!cw || !ch) throw new Error(`page too small to inpaint (${w}×${h})`);
          // every masked pixel of the crop is a hole for the net (a neighbour's too), but only this core's pixels of this group's own masks get pasted
          const mask = new Uint8Array(cw * ch), pasted = new Uint8Array(cw * ch), paste: number[] = [];
          masks.forEach((m, id) => {
            const own = g.ids.includes(id);
            for (let p = 0; p < m.m.length; p++) {
              if (!m.m[p]) continue;
              const x = m.x + (p % m.w) - cx, y = m.y + ((p / m.w) | 0) - cy;
              if (x < 0 || y < 0 || x >= cw || y >= ch) continue;
              mask[y * cw + x] = 1;
              if (own && !pasted[y * cw + x] && x + cx >= core.x1 && x + cx < core.x2 && y + cy >= core.y1 && y + cy < core.y2) { pasted[y * cw + x] = 1; paste.push(y * cw + x); }
            }
          });
          if (!paste.length) continue;
          const rgb = new Uint8Array(cw * ch * 3);
          for (let y = 0; y < ch; y++)
            for (let x = 0; x < cw; x++) { const i = ((cy + y) * w + cx + x) * 4, o = (y * cw + x) * 3; rgb[o] = px[i]!; rgb[o + 1] = px[i + 1]!; rgb[o + 2] = px[i + 2]!; }
          const out = await run({ rgb, mask, width: cw, height: ch });
          crops++;
          for (const q of paste) {
            const i = ((cy + ((q / cw) | 0)) * w + cx + (q % cw)) * 4;
            if (!before.has(i)) before.set(i, [px[i]!, px[i + 1]!, px[i + 2]!]);
            px[i] = out[q * 3]!; px[i + 1] = out[q * 3 + 1]!; px[i + 2] = out[q * 3 + 2]!;
          }
        }
    } catch (e) {
      for (const [i, c] of before) { px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; }
      throw e;
    }
    return crops;
  };
  const settled = await Promise.allSettled(groups.map(paint));
  const failed = new Set<number>(), errors: string[] = [];
  let crops = 0;
  settled.forEach((r, k) => {
    if (r.status === "fulfilled") crops += r.value;
    else { for (const id of groups[k]!.ids) failed.add(id); errors.push(String(r.reason)); }
  });
  return { crops, failed, errors };
}
