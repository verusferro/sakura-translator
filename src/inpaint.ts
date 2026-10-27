// Inpainting planner: crops around the masked pixels, runs the net on each crop, pastes back only the masked pixels.
// AOT is the default net; masks flagged for it go to LaMa instead once its model is stored (see lama.ts).
import type { InpaintFn } from "./aot";
import type { ModelFile } from "./models";
import { bounds, dilate, type Box, type Mask } from "./pixels";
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
/** The comic-text-detector export whose `seg` head gives glyph masks (trimmed in memory, see seg.ts; Apache-2.0, never packaged). */
export const SEG_MODEL: ModelFile = {
  name: "ctd",
  url: "https://huggingface.co/mayocream/comic-text-detector-onnx/resolve/a5d67ec772adef819ef5b0e7aa701fcf4c8bf74a/comic-text-detector.onnx",
  sha256: "1a86ace74961413cbd650002e7bb4dcec4980ffa21b2f19b86933372071d718f",
  size: 94669756,
};

/** How a net wants its crops: real pixels kept around the masked ones (the net rebuilds the art from them), the smallest
 * side (AOT's reflection padding fails on 64 px crops: 72 works, inpainters in other tools use 128; LaMa's cost grows
 * with the window, so it stays small), the side multiple, and whether a group wider than a crop is tiled (else one window,
 * shrunk to fit by `fitted`). */
type Tune = { context: number; minSide: number; align: number; tile: boolean };
const AOT: Tune = { context: 32, minSide: 128, align: 8, tile: true };
const LAMA: Tune = { context: 48, minSide: 192, align: ALIGN, tile: false };
export type Net = { run: InpaintFn; /** longest crop side: 512 on desktop, less where memory is tight */ maxSide: number };
export type Inpainter = Net & { /** LaMa ("Better erase over art"): used for the units `inpaint` is given routes for; `seg`: glyph segmentation for see-through captions */ lama?: Net & { seg?: SegFn } };

/** What the cleaner knows of a unit's erase: its text box, whether it sits in a detected bubble (`free`: no), whether
 * the bubble's flat interior was validated (`interior`: only the outline specks beyond the fill are left to inpaint), and
 * whether the surface just outside the text box is flat (`flat`: the pixel mask was traced against a real surface colour, so it
 * holds lettering and its decoration only, never art). */
export type Route = { text: Box; free: boolean; interior: boolean; flat: boolean };
/** Mask pixels from which a mask counts as large. Measured on the 46 bake-off cases (inpaint-bakeoff.md): every AOT failure
 * is lettering over art with a mask of 3680 px or more, and every case where LaMa regrows faint ink (thin glyphs on a
 * white bubble: p4 1295 px, p17 two units of ~1700-2050, p68 1163, p36 78) is below it.
 * ponytail: a hard line tuned on the 46 bake-off cases (p13-1 at 3680 is the smallest AOT failure, p17's 2050 the largest regrowth:
 * little margin); when more cases show up, fit a rule on mask density and the ring's flatness too, or run LaMa and AOT and keep the cleaner result.
 * Phase 3 measured the 50-page suite: of the 45 masks that reached the router, the 39 without a validated interior are 4500 px or more
 * (smallest 4500, ja-b1 p104, a free unit) and the 6 under 3000 are interior specks of 0-1000 px that never go to LaMa: the nearest
 * routed mask is 1.5x the cut-off, the nearest unrouted one a third of it, and none is a bake-off failure case: the suite neither
 * supports nor challenges the cut-off, only the bake-off cases do. */
export const LAMA_MIN = 3000;
/** LaMa is for lettering over art: a unit whose bubble interior was not validated (free text, or a bubble over art) with a
 * large mask. Bubble fills (`interior`) leave only outline specks and stay with AOT, as does every small mask. */
export const wantsLama = (r: Route, n: number) => !r.interior && n >= LAMA_MIN;
/** Set pixels of a mask. */
const size = (m: Mask) => m.m.reduce((a, v) => a + v, 0);

/**
 * A see-through caption (a box over the art, the art visible through it, as in Choujin X's narration): the pixel mask is the
 * trace of the lettering plus the box between its glyphs, so it covers a clear share of the text box but not all of it, and it
 * would erase the art in the box. A solid lettering with a halo (SFX) covers the whole box, free text has no box. On a flat
 * surface (`flat`) the trace holds the lettering only, so a partial share is just bold lettering: the glyph segmentation would
 * trim its outline and glow off the mask, and LaMa regrows the lettering from what is left.
 * ponytail: the 0.4–0.9 band is tuned on three units of one page (senmanga p1: 0.57–0.77; SFX bubbles 1.0+); with more see-through
 * pages, replace it by a measured texture test of the box (art visible through it) or let the glyph mask decide per unit.
 * Phase 3 measured the suite: of the 39 LaMa-bound units 12 are free text, 23 sit on a flat surround (es-strip es-120/121, korean-116
 * p1/p3, shares 0.45-0.85: all would be inside the band without the `flat` gate) and 4 are neither: ja-fix p22 0.65, zh-b1 p13
 * 0.45 and korean-116 p2 0.65 are in the band, ja-b1 p104 0.9 (rounded to 0.05) sits on its upper cut-off, within 3% of it.
 */
export const seeThrough = (r: Route, n: number) => {
  const share = n / ((r.text.x2 - r.text.x1) * (r.text.y2 - r.text.y1));
  return !r.free && !r.flat && share >= 0.4 && share < 0.9;
};
/** The glyph mask must cover at least this share of the pixel mask, else the segmentation missed lettering and the pixel mask is kept.
 * Three units were segmented in the suite (ja-fix p22, zh-b1 p13, korean-116 p2): the glyph mask covered 0.80, 0.95 and 1.0 of the
 * pixel mask, so the cut-off has a pass 2.7 times above it and no fail on any fixture (nothing fell back); it guards a segmentation that
 * returns almost nothing, which would leave the lettering unerased. Tuned on none (inherited). */
const SEG_SHARE = 0.3;

/**
 * The lettering of the unit in `text` as a mask: comic-text-detector's glyph segmentation of a crop (the text box + 12 px and the
 * pixel mask `keep` + 64 px of context, in 64 px steps, 256..512, never rescaled), grown 5 px (it traces the strokes without their
 * outline), kept within the text box + 12 px and within `keep`: so it never paints a pixel the cleaner did not plan (the patch and
 * its box come from `keep`). Null where the crop cannot hold the whole text box and mask (a caption over 512 px, a small page):
 * a centre-only segmentation would leave the outer lettering.
 */
export async function segMask(px: Uint8Array | Uint8ClampedArray, w: number, h: number, text: Box, keep: Mask, seg: SegFn): Promise<Mask | null> {
  const kb = bounds(keep);
  if (!kb) return null;
  const need: Box = { x1: Math.min(text.x1 - 12, kb.x1), y1: Math.min(text.y1 - 12, kb.y1), x2: Math.max(text.x2 + 12, kb.x2 + 1), y2: Math.max(text.y2 + 12, kb.y2 + 1) };
  const side = (a: number, b: number, max: number) => Math.min(Math.floor(max / 64) * 64, Math.min(512, Math.max(256, Math.ceil((b - a + 128) / 64) * 64)));
  const cw = side(need.x1, need.x2, w), ch = side(need.y1, need.y2, h);
  if (cw < 256 || ch < 256) return null;
  const cx = Math.max(0, Math.min(w - cw, Math.round((need.x1 + need.x2) / 2 - cw / 2))), cy = Math.max(0, Math.min(h - ch, Math.round((need.y1 + need.y2) / 2 - ch / 2)));
  if (Math.max(0, need.x1) < cx || Math.max(0, need.y1) < cy || Math.min(w, need.x2) > cx + cw || Math.min(h, need.y2) > cy + ch) return null;
  const rgb = new Uint8Array(cw * ch * 3);
  for (let y = 0; y < ch; y++)
    for (let x = 0; x < cw; x++) { const i = ((cy + y) * w + cx + x) * 4, o = (y * cw + x) * 3; rgb[o] = px[i]!; rgb[o + 1] = px[i + 1]!; rgb[o + 2] = px[i + 2]!; }
  const prob = await seg({ rgb, width: cw, height: ch });
  const glyphs: Mask = { x: cx, y: cy, w: cw, h: ch, m: prob.map((v) => (v > 127 ? 1 : 0)) }, grown = dilate(glyphs, 5);
  const m = new Uint8Array(keep.m.length);
  for (let p = 0; p < m.length; p++) {
    if (!keep.m[p]) continue;
    const x = keep.x + (p % keep.w), y = keep.y + ((p / keep.w) | 0);
    if (x < text.x1 - 12 || x >= text.x2 + 12 || y < text.y1 - 12 || y >= text.y2 + 12) continue;
    if (grown.m[(y - cy) * cw + x - cx]) m[p] = 1;
  }
  return { ...keep, m };
}

/**
 * `run` on a window larger than `maxSide`: shrunk to fit (the hole is every masked pixel of a box, the colours a box
 * average), repainted, enlarged bilinearly, so a big mask costs what a `maxSide` window costs. Windows beyond 3× the cap
 * are refused (the caller falls back to AOT's tiling).
 */
export function fitted(run: InpaintFn, maxSide: number): InpaintFn {
  return async (job) => {
    const { width: w, height: h } = job, k = Math.max(w, h) / maxSide;
    if (k <= 1) return run(job);
    if (k > 3) throw new Error(`${w}×${h} window is more than 3× the ${maxSide} px cap`);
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
 * Repaint every set pixel of `masks` in `px` (RGBA, w × h, changed in place). Masks within `context` / 2 of each other
 * share their crops; with AOT a group wider than a crop is tiled, each tile repainting only its own core (the next tile
 * then sees the finished one as context). Crops stay inside the page, so context is always real pixels. Sides are
 * multiples of the net's `align`, at least its `minSide` and at most `maxSide` (LaMa: its windows are shrunk to fit, see
 * `fitted`). Groups run concurrently: a worker pool takes them in turn. Every group runs to completion before the result is
 * returned, and a failed group (a net error on any of its crops) restores the pixels it had pasted and fails only its own
 * masks: `failed` holds their indices in `masks`, `errors` the messages. `crops`: the number of crops run, `lama` how many of them LaMa ran.
 * `routes[i]` is what the cleaner knows of `masks[i]`'s unit: with `net.lama`, a unit `wantsLama` goes to LaMa (and a see-through
 * one gets its mask refined by `net.lama.seg` first, see `seeThrough`); if LaMa fails on a group (not downloaded yet, out of
 * memory, a window far over its cap) the group is repainted by AOT instead and the reason is in `fell`.
 */
export async function inpaint(px: Uint8Array | Uint8ClampedArray, w: number, h: number, masks: Mask[], net: Inpainter, routes: (Route | undefined)[] = []): Promise<{ crops: number; lama: number; failed: Set<number>; errors: string[]; fell: string[] }> {
  const fell: string[] = [];
  masks = masks.slice();
  const toLama = masks.map((m, i) => !!net.lama && !!routes[i] && wantsLama(routes[i]!, size(m)));
  const seg = net.lama?.seg;
  if (seg) await Promise.all(masks.map(async (m, i) => {
    if (!toLama[i] || !seeThrough(routes[i]!, size(m))) return;
    try {
      const s = await segMask(px, w, h, routes[i]!.text, m, seg);
      if (s && size(s) >= SEG_SHARE * size(m)) masks[i] = s; else fell.push("seg mask weak or unavailable: pixel mask kept");
    } catch (e) { fell.push(`seg failed, pixel mask kept: ${e instanceof Error ? e.message : e}`); }
  }));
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
      const nx = t.tile ? Math.ceil((g.x2 - g.x1) / cap) : 1, ny = t.tile ? Math.ceil((g.y2 - g.y1) / cap) : 1;
      for (let ty = 0; ty < ny; ty++)
        for (let tx = 0; tx < nx; tx++) {
          const core: Box = {
            x1: g.x1 + Math.round(((g.x2 - g.x1) * tx) / nx), x2: g.x1 + Math.round(((g.x2 - g.x1) * (tx + 1)) / nx),
            y1: g.y1 + Math.round(((g.y2 - g.y1) * ty) / ny), y2: g.y1 + Math.round(((g.y2 - g.y1) * (ty + 1)) / ny),
          };
          const [cx, cw] = side(core.x1, core.x2, w), [cy, ch] = side(core.y1, core.y2, h);
          if (cw < 72 || ch < 72) throw new Error(`page too small to inpaint (${w}×${h})`);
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
