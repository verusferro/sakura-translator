// Inpainting planner: crops around the masked pixels, runs the net on each crop, pastes back only the masked pixels.
// AOT is the default net; masks flagged for it go to LaMa instead once its model is stored (see lama.ts).
// Cut-offs: how each was measured, its nearest cases and its tests are in docs/cutoffs.md. THIN: a nearest case lies within about 10%, so do not move it without new evidence.
import type { InpaintFn } from "./aot";
import type { ModelFile } from "./models";
import { bounds, count, type Box, type Mask } from "./pixels";
import type { SegFn } from "./seg";
/** LaMa's windows are multiples of 16 (its strided stages fail on others: a 264×200 input breaks with a broadcast error). */
export const ALIGN = 16;

/** The LaMa-manga model of "Better erase over art" (never packaged: downloaded once and checked, see models.ts). */
export const LAMA_MODEL: ModelFile = {
  name: "lama",
  url: "https://huggingface.co/Liiesl/lama-manga-onnx-quant/resolve/51d07e18caf9b1258585d3706fec8986ccbb8cfb/lama-manga_int8.onnx",
  sha256: "502ce98fbd8d030501040d4505daea0616003266f4eb82b1d27fd4fca5b55f4a",
  size: 59809275,
};
/** The model that says which pixels are lettering (seg.ts; MIT, never packaged). */
export const SEG_MODEL: ModelFile = {
  name: "ctm",
  url: "https://huggingface.co/DeWoke/comic-text-mask-onnx/resolve/5ca918781da8ebfecacb4fa6f515138c898d7f94/model.onnx",
  sha256: "39bc654215441407f2df02177af0143c176af338770ae0da6cd9fad3197dc853",
  size: 57312337,
};

/** How a net wants its crops: real pixels kept around the masked ones (the net rebuilds the art from them), the smallest
 * side (AOT's reflection padding fails on 64 px crops: 72 works, inpainters in other tools use 128; LaMa's cost grows
 * with the window, so it stays small), the side multiple, and whether a group wider than a crop is always tiled (else one window,
 * shrunk to fit by `fitted` up to `FIT_MAX` times the cap, tiled beyond that). */
type Tune = { context: number; minSide: number; align: number; tile: boolean };
/**
 * AOT's crops: `context` 32 px of real pixels around the masked ones, `minSide` 128 px (the other inpainting tools use 128; AOT itself runs from `MIN_CROP`),
 * `align` 8 (the net's stride: a net contract) and `tile` (a group wider than a crop is tiled).
 */
const AOT: Tune = { context: 32, minSide: 128, align: 8, tile: true };
/**
 * LaMa's crops: `context` 48 px, `minSide` 192 px, `align` `ALIGN` 16 (a net contract), one window per group (`tile` false: shrunk by `fitted` up to `FIT_MAX`
 * times the cap, tiled beyond it). Sizes, not pass/fail.
 */
const LAMA: Tune = { context: 48, minSide: 192, align: ALIGN, tile: false };
export type Net = { run: InpaintFn; /** longest crop side: 512 on desktop, less where memory is tight */ maxSide: number };
export type Inpainter = Net & { /** LaMa ("Better erase over art"): used for the units `inpaint` is given routes for; `seg`: which pixels are lettering, for the units over art (`cleaner`) */ lama?: Net & { seg?: SegFn } };

/** What the cleaner knows of a unit's erase: whether the bubble's flat interior was validated (`interior`: only the outline specks beyond the fill are left to inpaint; `size`: the pixels of the whole hole, where a part of it is filled in already and the mask is only the rest). */
export type Route = { interior: boolean; size?: number };
/**
 * Mask pixels from which a mask counts as large: over it LaMa repaints lettering on art that AOT smears, under it LaMa regrows faint ink. ponytail: a hard line
 * with little margin; with more cases, fit a rule on mask density and the ring's flatness too. THIN.
 */
export const LAMA_MIN = 3000;
/** LaMa is for lettering over art: a unit whose bubble interior was not validated (free text, or a bubble over art) with a
 * large mask. Bubble fills (`interior`) leave only outline specks and stay with AOT, as does every small mask. */
export const wantsLama = (r: Route, n: number) => !r.interior && n >= LAMA_MIN;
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
 * How far past `maxSide` a LaMa window may be shrunk (`fitted`) before the group is tiled instead: a window up to this many times the cap is shrunk and enlarged
 * back (one pass over the whole mask; at 3× the net sees a third of the resolution); a larger one is cut into tiles of at most the cap, each run at full
 * resolution (`paint`). It used to be refused and the group went to AOT. Pass = tiled (`k > FIT_MAX`, k = the longer window side over the cap).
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
/** Masks within `context` of each other share their crops: merge their boxes until none are near. */
function merge(groups: Group[], context: number): Group[] {
  // not tuned: masks whose crops would overlap (each reaches `context` px, so their boxes are `context` apart at most) share one group
  const near = (a: Box, b: Box) => a.x1 - context / 2 < b.x2 + context / 2 && a.x2 + context / 2 > b.x1 - context / 2 && a.y1 - context / 2 < b.y2 + context / 2 && a.y2 + context / 2 > b.y1 - context / 2;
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
 * The smallest crop side (px) the nets take: AOT's reflection padding fails on a 64 px crop, 72 works (see `Tune`); a page smaller than this in either direction
 * cannot be inpainted and the group fails (`page too small to inpaint`). A net contract and a guard against a degenerate page, not a score: pass = fits.
 */
const MIN_CROP = 72;
/**
 * Repaint every set pixel of `masks` in `px` (RGBA, w × h, changed in place). Masks within `context` / 2 of each other
 * share their crops; a group wider than a crop is tiled with AOT, each tile repainting only its own core (the next tile
 * then sees the finished one as context); with LaMa a group is one window, shrunk to fit up to `FIT_MAX` times the cap (see `fitted`) and
 * tiled the same way beyond it. Crops stay inside the page, so context is always real pixels. Sides are
 * multiples of the net's `align`, at least its `minSide` and at most `maxSide` (a LaMa window up to `FIT_MAX` times that). Groups run concurrently: a worker pool takes them in turn. Every group runs to completion before the result is
 * returned, and a failed group (a net error on any of its crops) restores the pixels it had pasted and fails only its own
 * masks: `failed` holds their indices in `masks`, `errors` the messages. `crops`: the number of crops run, `lama` how many of them LaMa ran.
 * `routes[i]` is what the cleaner knows of `masks[i]`'s unit: with `net.lama`, a unit `wantsLama` goes to LaMa; if LaMa fails on a group (not downloaded yet, out of
 * memory) the group is repainted by AOT instead and the reason is in `fell`.
 */
export async function inpaint(px: Uint8Array | Uint8ClampedArray, w: number, h: number, masks: Mask[], net: Inpainter, routes: (Route | undefined)[] = []): Promise<{ crops: number; lama: number; failed: Set<number>; errors: string[]; fell: string[] }> {
  const fell: string[] = [];
  const toLama = masks.map((m, i) => !!net.lama && !!routes[i] && wantsLama(routes[i]!, routes[i]!.size ?? count(m.m)));
  // the two nets run at the same time: a pixel both a LaMa and an AOT mask hold is LaMa's alone, or the last one to answer would decide it
  masks = masks.map((m, i) => {
    if (toLama[i]) return m;
    const over = masks.filter((o, j) => toLama[j] && o.x < m.x + m.w && o.x + o.w > m.x && o.y < m.y + m.h && o.y + o.h > m.y);
    if (!over.length) return m;
    return { ...m, m: m.m.map((v, p) => { const x = m.x + (p % m.w), y = m.y + ((p / m.w) | 0); return v && !over.some((o) => x >= o.x && x < o.x + o.w && y >= o.y && y < o.y + o.h && o.m[(y - o.y) * o.w + x - o.x]) ? 1 : 0; }) };
  });
  const boxes = masks.flatMap((m, id) => { const b = bounds(m); return b ? [{ ...b, ids: [id] }] : []; });
  const art = (g: Group) => toLama[g.ids[0]!]!;
  const groups = [...merge(boxes.filter((b) => !art(b)), AOT.context), ...merge(boxes.filter(art), LAMA.context)];
  // paint group `g` crop by crop with `run`; a failure restores the pixels pasted so far and throws
  const paint = async (g: Group, t: Tune, maxSide: number, run: InpaintFn): Promise<number> => {
    let crops = 0;
    const before = new Map<number, [number, number, number]>(); // original RGB of every pasted pixel, to undo a failed group
    // a side of `len` around the span [a, b), at least minSide, a multiple of `align`, inside the page of size `max`
    const side = (a: number, b: number, max: number) => {
      const len = Math.min(Math.floor(max / t.align) * t.align, Math.max(t.minSide, Math.ceil((b - a + 2 * t.context) / t.align) * t.align));
      return [Math.max(0, Math.min(max - len, Math.round((a + b) / 2 - len / 2))), len] as const;
    };
    try {
      const cap = maxSide - 2 * t.context;
      // a LaMa group whose window would be past FIT_MAX caps is cut into tiles instead of shrunk
      const tile = t.tile || Math.max(side(g.x1, g.x2, w)[1], side(g.y1, g.y2, h)[1]) > FIT_MAX * maxSide;
      const nx = tile ? Math.ceil((g.x2 - g.x1) / cap) : 1, ny = tile ? Math.ceil((g.y2 - g.y1) / cap) : 1;
      for (let ty = 0; ty < ny; ty++)
        for (let tx = 0; tx < nx; tx++) {
          const core: Box = {
            x1: g.x1 + Math.round(((g.x2 - g.x1) * tx) / nx), x2: g.x1 + Math.round(((g.x2 - g.x1) * (tx + 1)) / nx),
            y1: g.y1 + Math.round(((g.y2 - g.y1) * ty) / ny), y2: g.y1 + Math.round(((g.y2 - g.y1) * (ty + 1)) / ny),
          };
          const [cx, cw] = side(core.x1, core.x2, w), [cy, ch] = side(core.y1, core.y2, h);
          if (cw < MIN_CROP || ch < MIN_CROP) throw new Error(`page too small to inpaint (${w}×${h})`);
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
  let lama = 0; // crops LaMa painted
  const settled = await Promise.allSettled(groups.map(async (g) => {
    if (!art(g)) return paint(g, AOT, net.maxSide, net.run);
    try { const n = await paint(g, LAMA, net.lama!.maxSide, fitted(net.lama!.run, net.lama!.maxSide)); lama += n; return n; }
    catch (e) { fell.push(`LaMa failed, AOT used: ${e instanceof Error ? e.message : e}`); return paint(g, AOT, net.maxSide, net.run); }
  }));
  const failed = new Set<number>(), errors: string[] = [];
  let crops = 0;
  settled.forEach((r, k) => {
    if (r.status === "fulfilled") crops += r.value;
    else { for (const id of groups[k]!.ids) failed.add(id); errors.push(String(r.reason)); }
  });
  return { crops, lama, failed, errors, fell };
}
